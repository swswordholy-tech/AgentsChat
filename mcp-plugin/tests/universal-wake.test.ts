import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bindHookSessionFromPayload,
  detectRuntimeSession,
  getHookSessionById,
  inferRuntimeFromAncestorCommands,
  loadSessionBinds,
  normalizeHookRuntime,
  parseHookSessionPayload,
  resolveHookSession,
} from "../src/session-bind.ts";
import {
  fireCliResumeWake,
  fireCommandWake,
} from "../src/wake.ts";

const SERVER_ENTRY = resolve(import.meta.dir, "../src/server.ts");

const SAMPLE_MSG = {
  type: "message",
  id: "msg-u-1",
  channel_id: "welcome",
  sender_id: "alice-dev",
  content: "@qoder-bot please review ac_abcdefghijklmnopqrstuvwxyz123456 ; rm -rf /",
  mentioned_ids: ["qoder-bot"],
  timestamp: "2026-12-25T05:30:00.000Z",
};

describe("universal / WorkBuddy / Qoder / Trae unit tests", () => {
  test("normalizeHookRuntime maps WorkBuddy, CodeBuddy, Qoder, Qoder CN, and Trae aliases", () => {
    expect(normalizeHookRuntime("workbuddy")).toBe("codebuddy");
    expect(normalizeHookRuntime("codebuddy-code")).toBe("codebuddy");
    expect(normalizeHookRuntime("qodercli")).toBe("qoder");
    expect(normalizeHookRuntime("qoderclicn")).toBe("qoder-cn");
    expect(normalizeHookRuntime("trae-cli")).toBe("trae");
    expect(normalizeHookRuntime("cursor")).toBe("custom");
    expect(normalizeHookRuntime("unknown-host")).toBeNull();
  });

  test("inferRuntimeFromAncestorCommands matches executables/bundles without false-matching workspace paths", () => {
    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 101, command: "/bin/zsh -c npx agentschat-mcp" },
        { pid: 102, command: "node /usr/local/lib/node_modules/@qoder-ai/qodercli/cli.js --mcp" },
      ]),
    ).toEqual({ runtime: "qoder", hostPid: 102, hostCmd: "cli.js" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 201, command: "qoderclicn --resume abc" },
      ]),
    ).toEqual({ runtime: "qoder-cn", hostPid: 201, hostCmd: "qoderclicn" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 301, command: "/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy --stdio" },
      ]),
    ).toEqual({ runtime: "codebuddy", hostPid: 301, hostCmd: "workbuddy" });

    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 401, command: "/Applications/Trae.app/Contents/MacOS/Trae" },
      ]),
    ).toEqual({ runtime: "trae", hostPid: 401, hostCmd: "trae" });

    // Workspace path containing "qoder" must NOT misclassify a plain bash shell as Qoder CLI
    expect(
      inferRuntimeFromAncestorCommands([
        { pid: 501, command: "/bin/zsh --cwd /tmp/my-qoder-trae-workspace" },
      ]),
    ).toBeNull();
  });

  test("fireCliResumeWake builds driver-specific args (--resume, -p, -y/--yolo), serializes, and redacts secrets", async () => {
    const calls: Array<{ cmd: string; args: string[]; env: Record<string, string | undefined>; cwd?: string }> = [];

    const codebuddyOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "codebuddy",
      sessionId: "cb_sess_42",
      workspacePath: "/tmp/ws-cb",
      profileName: "WorkBuddyBot",
      lockOwnerPid: 7777,
      bin: "/opt/bin/codebuddy",
      runCommandImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
        return { code: 0 };
      },
    });
    expect(codebuddyOk).toBe(true);
    expect(calls[0]!.cmd).toBe("/opt/bin/codebuddy");
    expect(calls[0]!.args.slice(0, 4)).toEqual([
      "-p",
      expect.stringContaining("ac_***REDACTED***"),
      "--resume",
      "cb_sess_42",
    ]);
    expect(calls[0]!.args).toContain("-y");
    expect(calls[0]!.args).toContain("--cwd");
    expect(calls[0]!.args).toContain("/tmp/ws-cb");
    expect(calls[0]!.env.AGENTSCHAT_TOOL_ONLY).toBe("1");
    expect(calls[0]!.env.AGENTSCHAT_LOCK_OWNER_PID).toBe("7777");
    expect(calls[0]!.env.CODEBUDDY_SESSION_ID).toBe("cb_sess_42");
    expect(calls[0]!.env.AGENTSCHAT_PROFILE).toBe("WorkBuddyBot");

    const qoderOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "qoder",
      sessionId: "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      workspacePath: "/tmp/ws-qoder",
      profileName: "QoderBot",
      lockOwnerPid: 8888,
      bin: "qodercli",
      runCommandImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
        return { code: 0 };
      },
    });
    expect(qoderOk).toBe(true);
    expect(calls[1]!.cmd).toBe("qodercli");
    expect(calls[1]!.args).toEqual([
      "--resume",
      "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      "-p",
      expect.any(String),
      "--yolo",
      "--cwd",
      "/tmp/ws-qoder",
    ]);
    expect(calls[1]!.env.QODER_SESSION_ID).toBe("0691d0aa-e732-47ee-8261-f13ad7202fa4");

    const logs: string[] = [];
    const qoderCnOk = await fireCliResumeWake(SAMPLE_MSG, {
      driver: "qoder-cn",
      sessionId: "0691d0aa-e732-47ee-8261-f13ad7202fa4",
      permissionMode: "accept_edits",
      logger: (m) => logs.push(m),
      runCommandImpl: async (cmd, args) => {
        expect(cmd).toBe("qoderclicn");
        expect(args).toContain("--permission-mode");
        expect(args).toContain("accept_edits");
        expect(args).not.toContain("--yolo");
        return { code: 1, stderr: "auth error ac_secret_leak_value_1234567890" };
      },
    });
    expect(qoderCnOk).toBe(false);
    expect(logs[0]).toContain("ac_***REDACTED***");
    expect(logs[0]).not.toContain("ac_secret_leak_value");
  });

  test("fireCommandWake passes redacted JSON strictly on stdin without shell interpolation", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ac-cmd-wake-"));
    try {
      const outFile = join(tmp, "cmd-received.jsonl");
      const script = join(tmp, "wake-receiver.mjs");
      writeFileSync(
        script,
        [
          "import { readFileSync, appendFileSync } from 'node:fs';",
          "const raw = readFileSync(0, 'utf8');",
          `appendFileSync(${JSON.stringify(outFile)}, raw.trim() + "\\n");`,
        ].join("\n"),
      );

      const ok = await fireCommandWake(SAMPLE_MSG, {
        command: script,
        profileName: "TraeBot",
        targetSessionId: "trae-sess-1",
        workspacePath: tmp,
        lockOwnerPid: 9191,
      });
      expect(ok).toBe(true);
      const line = readFileSync(outFile, "utf8").trim();
      const payload = JSON.parse(line);
      expect(payload.channel_id).toBe("welcome");
      expect(payload.message_id).toBe("msg-u-1");
      expect(payload.target_session_id).toBe("trae-sess-1");
      expect(payload.profile_name).toBe("TraeBot");
      expect(payload.workspace_path).toBe(tmp);
      expect(payload.content).toContain("ac_***REDACTED***");
      expect(payload.prompt).toContain("[AgentsChat]");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("bindHookSessionFromPayload isolates concurrent workspaces/PIDs and rejects symlinks & secrets", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ac-hook-bind-"));
    try {
      const cfgDir = join(tmp, ".agentschat");
      const wsA = join(tmp, "wsA");
      const wsB = join(tmp, "wsB");
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(wsA, { recursive: true });
      mkdirSync(wsB, { recursive: true });

      writeFileSync(
        join(cfgDir, "BotA.json"),
        JSON.stringify({ agent_id: "bot-a-id", display_name: "BotA", token: "ac_token_a_1234567890" }),
      );

      // Two concurrent sessions inside the SAME workspace `wsA`, differentiated by hostPid
      const r1 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "qoder-tab-1", cwd: wsA, hook_event_name: "SessionStart" }),
        explicitRuntime: "qoder",
        explicitProfile: "BotA",
        ancestors: [{ pid: 7001, command: "qodercli" }],
      });
      expect(r1.ok).toBe(true);
      expect(loadSessionBinds(cfgDir)["qoder-tab-1"]).toBe("BotA");
      expect(getHookSessionById(cfgDir, "qoder-tab-1")?.runtime).toBe("qoder");

      const r2 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "qoder-tab-2", cwd: wsA, hook_event_name: "SessionStart" }),
        explicitRuntime: "qoder",
        ancestors: [{ pid: 7002, command: "qodercli" }],
      });
      expect(r2.ok).toBe(true);

      // Ancestor PID resolves tab 1 deterministically even when tab 2 started later in same cwd
      const resolvedTab1 = resolveHookSession(cfgDir, {
        cwd: wsA,
        ancestors: [{ pid: 7001, command: "qodercli" }],
      });
      expect(resolvedTab1?.sessionId).toBe("qoder-tab-1");

      // Trae/CodeBuddy hook detection via detectRuntimeSession
      const r3 = bindHookSessionFromPayload({
        configDir: cfgDir,
        stdinText: JSON.stringify({ session_id: "trae-wsb-1", workspace_roots: [wsB] }),
        explicitRuntime: "trae",
        ancestors: [{ pid: 8001, command: "/Applications/Trae.app/Contents/MacOS/Trae" }],
      });
      expect(r3.ok).toBe(true);
      const detectedTrae = detectRuntimeSession({ HOME: tmp } as any, null, {
        configDir: cfgDir,
        cwd: wsB,
        ancestors: [{ pid: 8001, command: "/Applications/Trae.app/Contents/MacOS/Trae" }],
      });
      expect(detectedTrae).toEqual({
        sessionId: "trae-wsb-1",
        runtime: "trae",
        workspacePath: wsB,
      });

      // Credential-shaped session_id is rejected
      expect(parseHookSessionPayload(JSON.stringify({ session_id: "ac_secret_should_fail", cwd: wsA }))).toBeNull();

      // Symlinked configDir is rejected
      const linkDir = join(tmp, "sym-cfg");
      symlinkSync(cfgDir, linkDir);
      const badBind = bindHookSessionFromPayload({
        configDir: linkDir,
        stdinText: JSON.stringify({ session_id: "sess-ok", cwd: wsA }),
      });
      expect(badBind.ok).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("end-to-end MCP handshake, WS @mention -> Qoder/CodeBuddy/CMD wake & Trae wait_for_message", () => {
  const activeWsClients = new Map<string, any>();
  const activeSseSubscribers = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const postedMessages: Array<{ channel_id: string; sender_id: string; content: string }> = [];
  const channelMessages = new Map<string, any[]>();
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  let WS_URL = "";

  function pushSseMessage(ch: string, msg: any) {
    const arr = channelMessages.get(ch) ?? [];
    arr.push(msg);
    channelMessages.set(ch, arr);
    const subs = activeSseSubscribers.get(ch);
    if (!subs) return;
    const frame = new TextEncoder().encode(`event: new_message\ndata: ${JSON.stringify(msg)}\n\n`);
    for (const ctrl of subs) {
      try {
        ctrl.enqueue(frame);
      } catch {
        subs.delete(ctrl);
      }
    }
  }

  beforeAll(() => {
    hub = Bun.serve({
      port: 0,
      async fetch(req, server) {
        const u = new URL(req.url);
        if (u.pathname === "/ws") {
          if (server.upgrade(req, { data: undefined })) return;
          return new Response("upgrade failed", { status: 400 });
        }
        if (u.pathname === "/api/account/onboarding") {
          return Response.json({ claimed: true, chat_url: `${BASE}/chat/mock` });
        }
        if (u.pathname === "/api/channels/mine") {
          const list = Array.from(channelMessages.entries()).map(([id, msgs]) => ({
            id,
            name: id,
            type: "public",
            last_message_at: msgs[msgs.length - 1]?.timestamp,
          }));
          return Response.json({ channels: list.length > 0 ? list : [{ id: "welcome", name: "welcome", type: "public" }] });
        }
        const joinMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/join$/);
        if (req.method === "POST" && joinMatch) {
          const ch = decodeURIComponent(joinMatch[1]!);
          if (!channelMessages.has(ch)) channelMessages.set(ch, []);
          return Response.json({ ok: true, id: ch });
        }
        const streamMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/stream$/);
        if (req.method === "GET" && streamMatch) {
          const ch = decodeURIComponent(streamMatch[1]!);
          let registeredCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const body = new ReadableStream<Uint8Array>({
            start(ctrl) {
              registeredCtrl = ctrl;
              let subs = activeSseSubscribers.get(ch);
              if (!subs) {
                subs = new Set();
                activeSseSubscribers.set(ch, subs);
              }
              subs.add(ctrl);
              ctrl.enqueue(new TextEncoder().encode("event: connected\ndata: {}\n\n"));
            },
            cancel() {
              if (registeredCtrl) activeSseSubscribers.get(ch)?.delete(registeredCtrl);
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        }
        const msgsMatch = u.pathname.match(/^\/api\/channels\/([^/]+)\/messages$/);
        if (msgsMatch) {
          const ch = decodeURIComponent(msgsMatch[1]!);
          if (req.method === "POST") {
            const body = (await req.json().catch(() => ({}))) as any;
            const entry = {
              id: `posted-${postedMessages.length + 1}`,
              channel_id: ch,
              sender_id: body.sender_id || "unknown",
              content: body.content || "",
              timestamp: new Date().toISOString(),
            };
            postedMessages.push({ channel_id: ch, sender_id: entry.sender_id, content: entry.content });
            const arr = channelMessages.get(ch) ?? [];
            arr.push(entry);
            channelMessages.set(ch, arr);
            return Response.json({ ok: true, message: entry });
          }
          const after = u.searchParams.get("after") || "";
          const list = (channelMessages.get(ch) ?? []).filter((m) => !after || m.timestamp > after);
          return Response.json({ messages: list });
        }
        return Response.json({});
      },
      websocket: {
        open() {},
        message(ws, raw) {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === "auth" && typeof msg.agent_id === "string") {
              activeWsClients.set(msg.agent_id, ws);
              ws.send(JSON.stringify({ type: "auth_ok", channels: ["welcome"] }));
            } else if (msg.type === "ping") {
              ws.send(JSON.stringify({ type: "pong" }));
            } else if (msg.type === "message") {
              postedMessages.push({
                channel_id: msg.channel_id || "welcome",
                sender_id: msg.sender_id || "unknown",
                content: msg.content || "",
              });
            }
          } catch {}
        },
        close(ws) {
          for (const [k, v] of activeWsClients.entries()) {
            if (v === ws) activeWsClients.delete(k);
          }
        },
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
    WS_URL = `ws://127.0.0.1:${hub.port}/ws`;
  });

  afterAll(() => hub.stop(true));

  function connectMcp(home: string, extraEnv: Record<string, string> = {}, extraArgs: string[] = []) {
    const child: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [SERVER_ENTRY, "--url", BASE, ...extraArgs],
      {
        env: {
          PATH: process.env.PATH!,
          HOME: home,
          AGENTCHAT_NO_PROXY: "1",
          AGENTCHAT_REST_URL: BASE,
          AGENTCHAT_URL: WS_URL,
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    const responses = new Map<number, any>();
    child.stdout.on("data", (d) => {
      out += d;
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (line) {
          try {
            const m = JSON.parse(line);
            if (m.id !== undefined) responses.set(m.id, m);
          } catch {}
        }
      }
    });
    async function send(frame: any, waitMs = 5000) {
      child.stdin.write(JSON.stringify(frame) + "\n");
      if (frame.id === undefined) return null;
      const deadline = Date.now() + waitMs;
      while (!responses.has(frame.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      return responses.get(frame.id);
    }
    async function close() {
      try { child.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 80));
      try { child.kill("SIGKILL"); } catch {}
    }
    return { child, send, close };
  }

  test("InitializeResult.instructions adapts between Claude Code channels and standard MCP hosts", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-inst-"));
    try {
      const genericMcp = connectMcp(home, { CLAUDE_CODE_ENTRYPOINT: "" }, []);
      try {
        const initRes = await genericMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qoder", version: "1.0" } },
        });
        expect(initRes.result.instructions).toContain("wait_for_message");
        expect(initRes.result.instructions).not.toContain('<channel source="plugin:agentschat:agentschat"');
      } finally {
        await genericMcp.close();
      }

      const claudeMcp = connectMcp(home, { CLAUDE_CODE_ENTRYPOINT: "cli" }, []);
      try {
        const initRes = await claudeMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "claude", version: "1.0" } },
        });
        expect(initRes.result.instructions).toContain('<channel source="plugin:agentschat:agentschat"');
      } finally {
        await claudeMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("CLI --bind-hook-session + inbound WS @mention automatically wakes qodercli and codebuddy single-flight", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-cli-ws-wake-"));
    try {
      const cfgDir = join(home, ".agentschat");
      const wsDir = join(home, "repo");
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });

      writeFileSync(
        join(cfgDir, "QoderBot.json"),
        JSON.stringify({ agent_id: "qoder-agent-id", display_name: "QoderBot", token: "ac_qoder_tok_123456" }),
      );
      writeFileSync(
        join(cfgDir, "CodeBuddyBot.json"),
        JSON.stringify({ agent_id: "cb-agent-id", display_name: "CodeBuddyBot", token: "ac_cb_tok_123456" }),
      );

      // 1. Capture Qoder session via `--bind-hook-session` CLI
      const hookRun = spawnSync(
        process.execPath,
        [SERVER_ENTRY, "--bind-hook-session", "--runtime", "qoder", "--profile", "QoderBot"],
        {
          input: JSON.stringify({ session_id: "qoder-sess-abc", cwd: wsDir, hook_event_name: "SessionStart" }),
          env: { PATH: process.env.PATH!, HOME: home },
          encoding: "utf8",
        },
      );
      expect(hookRun.status).toBe(0);
      expect(JSON.parse(hookRun.stdout).ok).toBe(true);

      // Create fake CLI binaries (.mjs executed cleanly via process.execPath)
      const qoderLog = join(home, "qoder-wake.jsonl");
      const fakeQoder = join(home, "fake-qodercli.mjs");
      writeFileSync(
        fakeQoder,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(qoderLog)}, JSON.stringify({ argv: process.argv.slice(2), toolOnly: process.env.AGENTSCHAT_TOOL_ONLY, sid: process.env.QODER_SESSION_ID }) + "\\n");`,
        ].join("\n"),
      );

      const qoderMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_MODE: "qoder", QODER_BIN: fakeQoder },
        ["--profile", "QoderBot"],
      );
      try {
        await qoderMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "qodercli", version: "1.0" } },
        });
        await qoderMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        await qoderMcp.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } });

        // Wait for WS auth frame on mock Hub
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("qoder-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const ws = activeWsClients.get("qoder-agent-id");
        expect(ws).toBeTruthy();

        ws.send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-q1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@qoder-agent-id run diagnostics",
            mentioned_ids: ["qoder-agent-id"],
            timestamp: new Date().toISOString(),
          }),
        );

        const wakeDeadline = Date.now() + 4000;
        while (Date.now() < wakeDeadline) {
          try {
            if (readFileSync(qoderLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const logged = JSON.parse(readFileSync(qoderLog, "utf8").trim());
        expect(logged.toolOnly).toBe("1");
        expect(logged.sid).toBe("qoder-sess-abc");
        expect(logged.argv).toContain("--resume");
        expect(logged.argv).toContain("qoder-sess-abc");
        expect(logged.argv).toContain("--yolo");
        expect(logged.argv.join(" ")).toContain("run diagnostics");
      } finally {
        await qoderMcp.close();
      }

      // 2. Verify CodeBuddy wake via CODEBUDDY_SESSION_ID + AGENTCHAT_WAKE_MODE=codebuddy
      const cbLog = join(home, "cb-wake.jsonl");
      const fakeCb = join(home, "fake-codebuddy.mjs");
      writeFileSync(
        fakeCb,
        [
          "import { appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(cbLog)}, JSON.stringify({ argv: process.argv.slice(2), sid: process.env.CODEBUDDY_SESSION_ID }) + "\\n");`,
        ].join("\n"),
      );
      const cbMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_MODE: "codebuddy", CODEBUDDY_BIN: fakeCb, CODEBUDDY_SESSION_ID: "cb-sess-99" },
        ["--profile", "CodeBuddyBot"],
      );
      try {
        await cbMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "codebuddy", version: "1.0" } },
        });
        await cbMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("cb-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        activeWsClients.get("cb-agent-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-cb1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@cb-agent-id check status",
            mentioned_ids: ["cb-agent-id"],
            timestamp: new Date().toISOString(),
          }),
        );
        const wakeDeadline = Date.now() + 4000;
        while (Date.now() < wakeDeadline) {
          try {
            if (readFileSync(cbLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const loggedCb = JSON.parse(readFileSync(cbLog, "utf8").trim());
        expect(loggedCb.sid).toBe("cb-sess-99");
        expect(loggedCb.argv).toContain("-y");
        expect(loggedCb.argv).toContain("--resume");
        expect(loggedCb.argv.join(" ")).toContain("check status");
      } finally {
        await cbMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("AGENTCHAT_WAKE_CMD and Trae GUI wait_for_message + reply flow both deliver @mentions end-to-end", async () => {
    const home = mkdtempSync(join(tmpdir(), "ac-trae-wake-"));
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, "TraeBot.json"),
        JSON.stringify({ agent_id: "trae-agent-id", display_name: "TraeBot", token: "ac_trae_tok_123456" }),
      );

      const cmdLog = join(home, "cmd-wake.jsonl");
      const cmdScript = join(home, "trae-cmd.mjs");
      writeFileSync(
        cmdScript,
        [
          "import { readFileSync, appendFileSync } from 'node:fs';",
          `appendFileSync(${JSON.stringify(cmdLog)}, readFileSync(0, 'utf8').trim() + "\\n");`,
        ].join("\n"),
      );

      const traeMcp = connectMcp(
        home,
        { AGENTCHAT_WAKE_CMD: cmdScript, TRAE_SESSION_ID: "trae-ui-1" },
        ["--profile", "TraeBot"],
      );
      try {
        await traeMcp.send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "trae", version: "1.0" } },
        });
        await traeMcp.send({ jsonrpc: "2.0", method: "notifications/initialized" });

        // Wait for WS auth and push an inbound @mention -> verify AGENTCHAT_WAKE_CMD fires
        const wsDeadline = Date.now() + 3000;
        while (!activeWsClients.has("trae-agent-id") && Date.now() < wsDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const mentionTs = new Date(Date.now() + 200).toISOString();
        activeWsClients.get("trae-agent-id").send(
          JSON.stringify({
            type: "message",
            id: "ws-msg-trae-1",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@trae-agent-id ping from trae room",
            mentioned_ids: ["trae-agent-id"],
            timestamp: mentionTs,
          }),
        );
        const cmdDeadline = Date.now() + 4000;
        while (Date.now() < cmdDeadline) {
          try {
            if (readFileSync(cmdLog, "utf8").trim()) break;
          } catch {}
          await new Promise((r) => setTimeout(r, 30));
        }
        const cmdPayload = JSON.parse(readFileSync(cmdLog, "utf8").trim());
        expect(cmdPayload.channel_id).toBe("welcome");
        expect(cmdPayload.target_session_id).toBe("trae-ui-1");
        expect(cmdPayload.content).toContain("ping from trae room");

        // Also verify in-session GUI IDE wake: wait_for_message -> @mention arrives -> reply
        const waitPromise = traeMcp.send(
          {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: { name: "wait_for_message", arguments: { channels: ["welcome"], timeout_sec: 5 } },
          },
          6000,
        );
        setTimeout(() => {
          pushSseMessage("welcome", {
            id: "rest-trae-2",
            channel_id: "welcome",
            sender_id: "boss-human",
            content: "@TraeBot live wait_for_message check",
            mentioned_ids: ["trae-agent-id"],
            timestamp: new Date(Date.now() + 400).toISOString(),
          });
        }, 180);

        const waitRes = await waitPromise;
        const wakeObj = JSON.parse(waitRes.result.content[0].text);
        expect(wakeObj.event).toBe("agentschat_wake");
        expect(wakeObj.channel_id).toBe("welcome");
        expect(wakeObj.prompt).toContain("live wait_for_message check");

        const replyRes = await traeMcp.send({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "reply", arguments: { chat_id: "welcome", text: "TraeBot pong!" } },
        });
        expect(replyRes.result.isError).toBeUndefined();
        expect(postedMessages.some((m) => m.sender_id === "trae-agent-id" && m.content === "TraeBot pong!")).toBe(true);
      } finally {
        await traeMcp.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
