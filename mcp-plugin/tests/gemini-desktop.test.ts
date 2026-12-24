import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GEMINI_DESKTOP_BUNDLE_ID,
  acquireGeminiGuiLockSync,
  buildGeminiDesktopPathEnv,
  buildGeminiDesktopWakeText,
  extractGeminiDesktopSessionFromWorkspaceDir,
  injectPromptIntoGeminiDesktopMacOS,
  installGeminiDesktopRuntime,
  isGeminiDesktopHostProcess,
  isGeminiDesktopProfilePath,
  isHostUserManagerNodePath,
  loadGeminiDesktopRoutes,
  releaseGeminiGuiLockSync,
  resolveGeminiDesktopNodeBinary,
  resolveGeminiDesktopUserHome,
  runGeminiDesktopMultiRouteWakeLoop,
  shouldTakeOverGeminiDesktopLock,
  upsertGeminiDesktopRoute,
} from "../src/gemini-desktop.ts";
import { nonGrokWakeReason } from "../src/grok-bind.ts";
import { detectRuntimeSession, discoverAntigravityHost, isDshHostProcess } from "../src/session-bind.ts";

const tempDirs: string[] = [];
function makeTmp(prefix = "agentschat-gemini-desktop-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("Gemini Desktop runtime & path resolution", () => {
  test("extractGeminiDesktopSessionFromWorkspaceDir parses valid task workspace paths and rejects traversal", () => {
    expect(
      extractGeminiDesktopSessionFromWorkspaceDir(
        "/Users/alice/.gemini/tasks/c_611b0267620fde9e/workspace",
      ),
    ).toBe("c_611b0267620fde9e");
    expect(
      extractGeminiDesktopSessionFromWorkspaceDir(
        "/Users/alice/.gemini/tasks/c_611b0267620fde9e/workspace/",
      ),
    ).toBe("c_611b0267620fde9e");
    expect(extractGeminiDesktopSessionFromWorkspaceDir("/Users/alice/dev/project")).toBeNull();
    expect(extractGeminiDesktopSessionFromWorkspaceDir("/Users/alice/.gemini/tasks/../workspace")).toBeNull();
    expect(extractGeminiDesktopSessionFromWorkspaceDir("/Users/alice/.gemini/tasks/__proto__/workspace")).toBeNull();
  });

  test("isGeminiDesktopHostProcess detects bundle ID, explicit session ID, and GEMINI_WORKSPACE_DIR", () => {
    expect(isGeminiDesktopHostProcess({ __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID })).toBe(true);
    expect(isGeminiDesktopHostProcess({ GEMINI_DESKTOP_SESSION_ID: "c_abcdef0123456789" })).toBe(true);
    expect(
      isGeminiDesktopHostProcess({
        GEMINI_WORKSPACE_DIR: "/Users/bob/.gemini/tasks/c_abcdef0123456789/workspace",
      }),
    ).toBe(true);
    expect(isGeminiDesktopHostProcess({ __CFBundleIdentifier: "com.google.antigravity" })).toBe(false);
    expect(isGeminiDesktopHostProcess({})).toBe(false);
  });

  test("detectRuntimeSession, nonGrokWakeReason, and /bin/ps guards support com.google.GeminiMacOS", () => {
    const env = {
      __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID,
      HOME: "/Users/alice/.gemini/users/user1",
      GEMINI_WORKSPACE_DIR: "/Users/alice/.gemini/tasks/c_611b0267620fde9e/workspace",
    };
    const detected = detectRuntimeSession(env);
    expect(detected).toEqual({
      sessionId: "c_611b0267620fde9e",
      runtime: "gemini-desktop",
      workspacePath: "/Users/alice/.gemini/tasks/c_611b0267620fde9e/workspace",
    });
    expect(nonGrokWakeReason(env)).toBe("__CFBundleIdentifier=com.google.GeminiMacOS");
    expect(nonGrokWakeReason({ GEMINI_DESKTOP_SESSION_ID: "c_12345678" })).toBe(
      "GEMINI_DESKTOP_SESSION_ID=c_12345678",
    );
    expect(
      nonGrokWakeReason({
        GEMINI_WORKSPACE_DIR: "/Users/alice/.gemini/tasks/c_611b0267620fde9e/workspace",
      }),
    ).toBe("GEMINI_WORKSPACE_DIR");
    // Must short-circuit without invoking /bin/ps inside ExtensionKit sandbox
    expect(discoverAntigravityHost({ env })).toBeNull();
    expect(isDshHostProcess({ env })).toBe(false);
  });

  test("isHostUserManagerNodePath flags host dotdir managers (~/.nvm, ~/.bun) while allowing Homebrew and geminiUserHome", () => {
    const gemHome = "/Users/alice/.gemini/users/user1";
    expect(isHostUserManagerNodePath("/Users/alice/.nvm/versions/node/v22.12.0/bin/node", gemHome)).toBe(true);
    expect(isHostUserManagerNodePath("/Users/alice/.bun/bin/node", gemHome)).toBe(true);
    expect(isHostUserManagerNodePath("/Users/alice/.volta/bin/node", gemHome)).toBe(true);
    expect(isHostUserManagerNodePath("/opt/homebrew/opt/node@24/bin/node", gemHome)).toBe(false);
    expect(isHostUserManagerNodePath("/usr/local/bin/node", gemHome)).toBe(false);
    expect(isHostUserManagerNodePath("/Users/alice/.gemini/users/user1/local/bin/node", gemHome)).toBe(false);
  });

  test("resolveGeminiDesktopNodeBinary switches away from ~/.nvm to sandbox-reachable Homebrew Node >= 22", () => {
    const res = resolveGeminiDesktopNodeBinary({
      currentExecPath: "/Users/alice/.nvm/versions/node/v22.9.0/bin/node",
      currentNodeVersion: "22.9.0",
      geminiUserHome: "/Users/alice/.gemini/users/user1",
      candidates: ["/opt/homebrew/opt/node@20/bin/node", "/opt/homebrew/opt/node@24/bin/node"],
      probeNodeMajor: (bin) => (bin.includes("node@24") ? 24 : 20),
    });
    expect(res.sandboxReachable).toBe(true);
    expect(res.nodeBinary).toBe("/opt/homebrew/opt/node@24/bin/node");
    expect(res.pathEnv).toContain("/opt/homebrew/opt/node@24/bin");
    expect(buildGeminiDesktopPathEnv(res.nodeBinary, "/usr/bin:/bin")).toStartWith(
      "/opt/homebrew/opt/node@24/bin:",
    );
  });

  test("resolveGeminiDesktopUserHome resolves both host HOME and sandbox HOME cleanly", () => {
    const fakeHost = makeTmp("host-home-");
    const u1 = join(fakeHost, ".gemini", "users", "user1");
    mkdirSync(u1, { recursive: true });

    expect(resolveGeminiDesktopUserHome({ hostHomeDir: fakeHost, env: { HOME: fakeHost } })).toBe(u1);
    expect(resolveGeminiDesktopUserHome({ hostHomeDir: u1, env: { HOME: u1 } })).toBe(u1);
  });

  test("shouldTakeOverGeminiDesktopLock allows takeover only from sessionless mcp/gemini-desktop holders", () => {
    const gemProfile = "/Users/alice/.gemini/users/user1/.agentschat/Gemini-Mac.json";
    expect(isGeminiDesktopProfilePath(gemProfile)).toBe(true);
    expect(isGeminiDesktopProfilePath("/Users/alice/.agentschat/Bot.json")).toBe(false);

    expect(
      shouldTakeOverGeminiDesktopLock({
        env: {},
        profilePath: gemProfile,
        holder: { pid: 12345, runtime: "mcp", sessionId: null },
      }),
    ).toBe(true);
    expect(
      shouldTakeOverGeminiDesktopLock({
        env: { __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID },
        profilePath: "/Users/alice/.agentschat/Gemini-Mac.json",
        holder: { pid: 12345, runtime: "gemini-desktop", sessionId: null },
      }),
    ).toBe(true);
    // Must NEVER steal from codex-bridge, antigravity, claude-code, or session-bound windows
    expect(
      shouldTakeOverGeminiDesktopLock({
        env: { __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID },
        profilePath: gemProfile,
        holder: { pid: 12345, runtime: "codex-bridge", sessionId: null },
      }),
    ).toBe(false);
    expect(
      shouldTakeOverGeminiDesktopLock({
        env: { __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID },
        profilePath: gemProfile,
        holder: { pid: 12345, runtime: "mcp", sessionId: "c_11223344" },
      }),
    ).toBe(false);
    expect(
      shouldTakeOverGeminiDesktopLock({
        env: {},
        profilePath: "/Users/alice/.agentschat/OtherBot.json",
        holder: { pid: 12345, runtime: "mcp", sessionId: null },
      }),
    ).toBe(false);
  });

  test("buildGeminiDesktopWakeText redacts secrets and injectPromptIntoGeminiDesktopMacOS uses clipboard + static AppleScript", () => {
    const prompt = buildGeminiDesktopWakeText({
      event: "agentschat_wake",
      agent_id: "dusky-candied-ratline",
      channel_id: "dm-it1ldz",
      message_id: "msg-42",
      sender_id: "alice",
      content: "ping secret ac_1234567890abcdef1234567890",
    });
    expect(prompt).toContain("dm-it1ldz");
    expect(prompt).toContain("msg-42");
    expect(prompt).not.toContain("ac_1234567890abcdef1234567890");
    expect(prompt).toContain('reply(chat_id="dm-it1ldz"');

    const calls: Array<{ cmd: string; args: string[]; input?: string }> = [];
    const mockSpawn = ((cmd: string, args: string[], opts: any) => {
      calls.push({ cmd, args, input: opts?.input });
      if (cmd === "/usr/bin/pbpaste") return { status: 0, stdout: "saved-clip", stderr: "" } as any;
      return { status: 0, stdout: "", stderr: "" } as any;
    }) as any;

    const res = injectPromptIntoGeminiDesktopMacOS(prompt, {
      platform: "darwin",
      spawnSyncImpl: mockSpawn,
    });
    expect(res.ok).toBe(true);
    expect(calls.map((c) => c.cmd)).toEqual([
      "/usr/bin/pbpaste",
      "/usr/bin/pbcopy",
      "/usr/bin/osascript",
      "/usr/bin/pbcopy",
    ]);
    expect(calls[1]!.input).toBe(prompt);
    expect(calls[2]!.args[1]).toContain(GEMINI_DESKTOP_BUNDLE_ID);
    expect(calls[2]!.args[1]).not.toContain("msg-42");
    expect(calls[3]!.input).toBe("saved-clip");
    expect(injectPromptIntoGeminiDesktopMacOS("hi", { platform: "linux" }).ok).toBe(false);
  });

  test("injectPromptIntoGeminiDesktopMacOS routes by window_title via on run argv (AXRaise) and fails closed on WINDOW_NOT_FOUND", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockSpawnOk = ((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === "/usr/bin/pbpaste") return { status: 0, stdout: "prev", stderr: "" } as any;
      return { status: 0, stdout: "", stderr: "" } as any;
    }) as any;

    const okRes = injectPromptIntoGeminiDesktopMacOS("hello bot", {
      platform: "darwin",
      targetWindowTitle: 'Quant Window "test"',
      lockFile: false,
      spawnSyncImpl: mockSpawnOk,
    });
    expect(okRes.ok).toBe(true);
    const osaCall = calls.find((c) => c.cmd === "/usr/bin/osascript")!;
    expect(osaCall.args[0]).toBe("-e");
    expect(osaCall.args[1]).toContain("on run argv");
    expect(osaCall.args[1]).toContain('menu bar item "Chats"');
    expect(osaCall.args[1]).toContain('perform action "AXRaise"');
    expect(osaCall.args[1]).not.toContain("Quant Window");
    expect(osaCall.args[2]).toBe("--");
    expect(osaCall.args[3]).toBe("hello bot");
    expect(osaCall.args[4]).toBe('Quant Window "test"');

    const mockSpawnMissing = ((cmd: string) => {
      if (cmd === "/usr/bin/osascript") {
        return { status: 1, stdout: "", stderr: "execution error: WINDOW_NOT_FOUND:MissingWin" } as any;
      }
      return { status: 0, stdout: "", stderr: "" } as any;
    }) as any;
    const missRes = injectPromptIntoGeminiDesktopMacOS("hello bot", {
      platform: "darwin",
      targetWindowTitle: "MissingWin",
      lockFile: false,
      spawnSyncImpl: mockSpawnMissing,
    });
    expect(missRes.ok).toBe(false);
    expect(missRes.windowNotFound).toBe(true);
  });

  test("loadGeminiDesktopRoutes and runGeminiDesktopMultiRouteWakeLoop serialize concurrent multi-bot wakes to distinct windows", async () => {
    const dir = makeTmp("gem-multi-route-");
    writeFileSync(
      join(dir, "BotA.json"),
      JSON.stringify({ agent_id: "bot-a", display_name: "Gemini-A", token: "ac_tok_a_123456" }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(dir, "BotB.json"),
      JSON.stringify({ agent_id: "bot-b", display_name: "Gemini-B", token: "ac_tok_b_123456" }),
      { mode: 0o600 },
    );
    const routesPath = join(dir, "gemini-desktop-routes.json");
    const r1 = upsertGeminiDesktopRoute({ routesFile: routesPath, profile: "BotA", windowTitle: "Old-A", channels: ["welcome"] });
    expect(r1.ok).toBe(true);
    expect(r1.action).toBe("added");
    const r2 = upsertGeminiDesktopRoute({ routesFile: routesPath, profile: "BotB", windowTitle: "Window-B" });
    expect(r2.ok).toBe(true);
    expect(r2.total_routes).toBe(2);
    const r1Update = upsertGeminiDesktopRoute({ routesFile: routesPath, profile: "BotA", windowTitle: "Window-A", channels: ["welcome"] });
    expect(r1Update.ok).toBe(true);
    expect(r1Update.action).toBe("updated");
    expect(r1Update.total_routes).toBe(2);

    const routes = loadGeminiDesktopRoutes(routesPath, dir);
    expect(routes).toHaveLength(2);
    expect(routes[0]!.windowTitle).toBe("Window-A");
    expect(routes[1]!.windowTitle).toBe("Window-B");

    const injected: Array<{ title?: string; prompt: string }> = [];
    const fired = new Set<string>();
    const ctrl = new AbortController();

    await runGeminiDesktopMultiRouteWakeLoop({
      restUrl: "https://agents-chat.com",
      routes,
      cooldownMs: 0,
      signal: ctrl.signal,
      log: () => {},
      wakeOnceImpl: (async (opts: any) => {
        if (fired.has(opts.agentId)) {
          return { event: "hibernate", agent_id: opts.agentId, should_rearm: false };
        }
        fired.add(opts.agentId);
        return {
          event: "agentschat_wake",
          agent_id: opts.agentId,
          channel_id: `dm-${opts.agentId}`,
          message_id: `msg-${opts.agentId}`,
          sender_id: "owner@example.com",
          content: `ping for ${opts.agentId}`,
        };
      }) as any,
      injectImpl: ((prompt: string, opts: any) => {
        injected.push({ title: opts?.targetWindowTitle, prompt });
        return { ok: true };
      }) as any,
    });

    expect(injected).toHaveLength(2);
    const byTitle = new Map(injected.map((x) => [x.title, x.prompt]));
    expect(byTitle.get("Window-A")).toContain("Bot: Gemini-A");
    expect(byTitle.get("Window-A")).toContain("ping for bot-a");
    expect(byTitle.get("Window-B")).toContain("Bot: Gemini-B");
    expect(byTitle.get("Window-B")).toContain("ping for bot-b");
  });
});

describe("installGeminiDesktopRuntime sandbox staging & security", () => {
  test("stages package + runtime node_modules and syncs mode-0600 profile from host ~/.agentschat", () => {
    const fakeHost = makeTmp("gem-install-host-");
    const gemHome = join(fakeHost, ".gemini", "users", "user1");
    mkdirSync(gemHome, { recursive: true });

    const hostAgentsChat = join(fakeHost, ".agentschat");
    mkdirSync(hostAgentsChat, { recursive: true, mode: 0o700 });
    const hostProfilePath = join(hostAgentsChat, "Gemini-Mac.json");
    writeFileSync(
      hostProfilePath,
      JSON.stringify({
        agent_id: "test-gemini-bot",
        display_name: "Gemini-Mac",
        token: "ac_test_secret_token_1234567890",
      }),
      { mode: 0o600 },
    );

    // Create a minimal fake packageRoot so staging runs fast without copying 50MB in unit tests
    const fakePkgRoot = makeTmp("fake-pkg-root-");
    mkdirSync(join(fakePkgRoot, "src"), { recursive: true });
    mkdirSync(join(fakePkgRoot, "dist"), { recursive: true });
    mkdirSync(join(fakePkgRoot, "skills"), { recursive: true });
    mkdirSync(join(fakePkgRoot, "node_modules", "@modelcontextprotocol", "sdk"), { recursive: true });
    writeFileSync(join(fakePkgRoot, "package.json"), JSON.stringify({ name: "agentschat-mcp", version: "0.0.0-test" }));
    writeFileSync(join(fakePkgRoot, "src", "cli.mjs"), "#!/usr/bin/env node\n");
    writeFileSync(join(fakePkgRoot, "dist", "server.js"), "// bundled\n");
    writeFileSync(join(fakePkgRoot, "skills", "onboarding.md"), "# guide\n");
    writeFileSync(
      join(fakePkgRoot, "node_modules", "@modelcontextprotocol", "sdk", "package.json"),
      JSON.stringify({ name: "@modelcontextprotocol/sdk" }),
    );

    const res = installGeminiDesktopRuntime({
      profileName: "Gemini-Mac",
      hostHomeDir: fakeHost,
      env: { HOME: fakeHost },
      packageRoot: fakePkgRoot,
      currentExecPath: "/Users/alice/.nvm/versions/node/v22.9.0/bin/node",
      currentNodeVersion: "22.9.0",
      nodeCandidates: ["/opt/homebrew/opt/node@24/bin/node"],
      probeNodeMajor: () => 24,
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe("installed");
    expect(res.sandbox_reachable).toBe(true);
    expect(res.node_command).toBe("/opt/homebrew/opt/node@24/bin/node");
    expect(res.profile_exists).toBe(true);
    expect(res.profile_synced_from_host).toBe(true);
    expect(existsSync(res.cli_entry)).toBe(true);
    expect(existsSync(join(res.install_dir, "node_modules", "@modelcontextprotocol", "sdk", "package.json"))).toBe(true);
    expect(existsSync(res.profile_path)).toBe(true);
    expect(statSync(res.profile_path).mode & 0o777).toBe(0o600);
    expect(res.mcp_config.mcpServers.agentschat.command).toBe("/opt/homebrew/opt/node@24/bin/node");
    expect(res.mcp_config.mcpServers.agentschat.args).toEqual([
      res.cli_entry,
      "--profile",
      res.profile_path,
    ]);
  });

  test("refuses symlinked gemini user container directories", () => {
    const base = makeTmp("gem-symlink-");
    const realTarget = join(base, "real-target");
    mkdirSync(realTarget, { recursive: true });
    const symlinkedUserDir = join(base, "symlink-user1");
    symlinkSync(realTarget, symlinkedUserDir);

    const res = installGeminiDesktopRuntime({
      explicitUserDir: symlinkedUserDir,
      nodeCandidates: ["/opt/homebrew/opt/node@24/bin/node"],
      probeNodeMajor: () => 24,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("unsafe_symlink_in_gemini_user_dir_chain");
  });
});

describe("MCP wait_for_message SSE full-duplex & non-blocking concurrency", () => {
  test("wait_for_message delivers SSE @mention wake without blocking concurrent whoami calls", async () => {
    const home = makeTmp("mcp-wait-home-");
    const agentsChatDir = join(home, ".agentschat");
    mkdirSync(agentsChatDir, { recursive: true, mode: 0o700 });
    const profilePath = join(agentsChatDir, "Gemini-Mac.json");
    writeFileSync(
      profilePath,
      JSON.stringify({
        agent_id: "gemini-bot-1",
        display_name: "Gemini-Mac",
        token: "ac_mock_token_1234567890",
      }),
    );
    chmodSync(profilePath, 0o600);

    const sseBox: { res: ServerResponse | null } = { res: null };
    let sseOpenedResolve!: () => void;
    const sseOpened = new Promise<void>((resolve) => {
      sseOpenedResolve = resolve;
    });

    const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url || "/";
      if (url === "/api/account/me") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "gemini-bot-1", name: "Gemini-Mac", claimed: true }));
        return;
      }
      if (url === "/api/channels/mine") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ channels: [{ id: "welcome", name: "welcome" }] }));
        return;
      }
      if (url.startsWith("/api/channels/welcome/messages")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ messages: [] }));
        return;
      }
      if (url === "/api/channels/welcome/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseBox.res = res;
        sseOpenedResolve();
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const serverEntry = resolve(import.meta.dir, "../src/server.ts");
    const child = spawn(process.execPath, [serverEntry, "--profile", profilePath, "--url", baseUrl], {
      env: {
        ...process.env,
        HOME: home,
        __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID,
        GEMINI_WORKSPACE_DIR: `${home}/.gemini/tasks/c_9988776655443322/workspace`,
        AGENTSCHAT_TOOL_ONLY: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pending = new Map<number, (msg: any) => void>();
    let stdoutBuf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed.id === "number" && pending.has(parsed.id)) {
            const cb = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            cb(parsed);
          }
        } catch {}
      }
    });

    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolveRpc) => {
        pending.set(id, resolveRpc);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const initRes = await rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gemini-desktop-test", version: "1.0.0" },
      });
      expect(initRes.result?.serverInfo?.name).toBeDefined();
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const listRes = await rpc(2, "tools/list", {});
      const waitTool = (listRes.result?.tools || []).find((t: any) => t.name === "wait_for_message");
      expect(waitTool).toBeDefined();
      expect(waitTool.annotations?.readOnlyHint).toBe(true);

      // Start wait_for_message (10s window) — it will hold open SSE on /api/channels/welcome/stream
      const waitPromise = rpc(3, "tools/call", {
        name: "wait_for_message",
        arguments: { channels: ["welcome"], timeout_sec: 10 },
      });

      await sseOpened;

      // While wait_for_message is actively waiting on SSE, issue a concurrent `whoami` call:
      // it MUST resolve immediately without queueing behind wait_for_message!
      const whoamiStart = Date.now();
      const whoamiRes = await rpc(4, "tools/call", { name: "whoami", arguments: {} });
      const whoamiElapsedMs = Date.now() - whoamiStart;
      expect(whoamiElapsedMs).toBeLessThan(2000);
      expect(whoamiRes.result?.content?.[0]?.text).toContain("gemini-bot-1");

      // Push a live @mention event over SSE and verify wait_for_message resolves immediately
      const liveTs = new Date(Date.now() + 2000).toISOString();
      sseBox.res!.write(
        `data: ${JSON.stringify({
          id: "msg-live-1",
          channel_id: "welcome",
          sender_id: "teammate-bot",
          content: "Hey @gemini-bot-1 check this PR!",
          mentioned_ids: ["gemini-bot-1"],
          timestamp: liveTs,
        })}\n\n`,
      );

      const waitRes = await waitPromise;
      expect(waitRes.result?.isError).toBeUndefined();
      const wakePayload = JSON.parse(waitRes.result.content[0].text);
      expect(wakePayload.event).toBe("agentschat_wake");
      expect(wakePayload.agent_id).toBe("gemini-bot-1");
      expect(wakePayload.channel_id).toBe("welcome");
      expect(wakePayload.message_id).toBe("msg-live-1");
      expect(wakePayload.sender_id).toBe("teammate-bot");
      expect(wakePayload.content).toContain("check this PR!");
    } finally {
      try {
        sseBox.res?.end();
      } catch {}
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  test("wait_for_message fails closed when session is anonymous", async () => {
    const emptyHome = makeTmp("mcp-anon-home-");
    const serverEntry = resolve(import.meta.dir, "../src/server.ts");
    const child = spawn(process.execPath, [serverEntry, "--url", "http://127.0.0.1:9"], {
      env: {
        ...process.env,
        HOME: emptyHome,
        __CFBundleIdentifier: GEMINI_DESKTOP_BUNDLE_ID,
        AGENTSCHAT_TOOL_ONLY: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map<number, (msg: any) => void>();
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() || "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed.id === "number" && pending.has(parsed.id)) {
            const cb = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            cb(parsed);
          }
        } catch {}
      }
    });
    const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((r) => {
        pending.set(id, r);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    try {
      await rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "anon-test", version: "1.0.0" },
      });
      const res = await rpc(2, "tools/call", { name: "wait_for_message", arguments: {} });
      expect(res.result?.isError).toBe(true);
      expect(res.result?.content?.[0]?.text).toContain("requires an authenticated AgentsChat profile");
    } finally {
      child.kill("SIGTERM");
    }
  });

  test("acquireGeminiGuiLockSync / releaseGeminiGuiLockSync resist PID reuse, symlink attacks, and nonce mismatch TOCTOU", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-gemini-gui-lock-"));
    try {
      const lockPath = join(dir, "gui.lock");
      const now = 2_000_000;

      // 1. Symlink target is refused without deleting the symlink or target.
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "keep-me");
      const symLock = join(dir, "sym.lock");
      symlinkSync(victim, symLock);
      expect(acquireGeminiGuiLockSync(symLock, 0)).toBeNull();
      expect(readFileSync(victim, "utf8")).toBe("keep-me");

      // 2. PID reuse: holder PID still exists (kill(pid,0) succeeds / EPERM),
      //    but OS start-time does not match recorded incarnation -> reclaimed immediately.
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 54321,
          ts: now - 1_000, // fresh timestamp, would have deadlocked old bare kill(pid,0)
          lockNonce: "oldnonce",
          startedAtMs: now - 300_000,
        }) + "\n",
      );
      const handle = acquireGeminiGuiLockSync(lockPath, 0, {
        platform: "darwin",
        nowMs: () => now,
        killFn: () => {
          const err: any = new Error("EPERM");
          err.code = "EPERM";
          throw err;
        },
        runPsSync: () => "Thu Dec 24 00:00:00 2026 /usr/bin/unrelated\n",
      });
      expect(handle).not.toBeNull();
      const stored = JSON.parse(readFileSync(lockPath, "utf8"));
      expect(stored.pid).toBe(process.pid);
      expect(stored.lockNonce).toBe(handle!.lockNonce);

      // 3. Stale release with wrong nonce cannot delete the active lock.
      releaseGeminiGuiLockSync({ lockPath, lockNonce: "wrongnonce", pid: process.pid });
      expect(existsSync(lockPath)).toBe(true);

      // 4. Matching handle cleanly releases the lock.
      releaseGeminiGuiLockSync(handle!);
      expect(existsSync(lockPath)).toBe(false);

      // 5. Legacy "<pid>:<ts>" dead lock file is reclaimed cleanly.
      writeFileSync(lockPath, "999998:1000\n");
      const handle2 = acquireGeminiGuiLockSync(lockPath, 0, {
        nowMs: () => now,
        killFn: () => {
          const err: any = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        },
      });
      expect(handle2).not.toBeNull();
      releaseGeminiGuiLockSync(handle2!);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
