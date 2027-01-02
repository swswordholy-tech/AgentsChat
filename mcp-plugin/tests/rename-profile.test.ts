import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessNextStep, formatSetupSummary } from "../src/setup-cli.ts";
import { TERMS_NOTICE } from "../src/terms.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(__dirname, "..");
const SERVER_TS = join(pkgDir, "src", "server.ts");

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};
const INITED = { jsonrpc: "2.0", method: "notifications/initialized" };
const LIST = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
const callTool = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ac-rename-profile-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, ".agentschat"), { recursive: true });
  return dir;
}

function seedProfile(home: string, fileName: string, data: Record<string, unknown>): string {
  const p = join(home, ".agentschat", `${fileName}.json`);
  writeFileSync(p, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
}

function driveMcp(
  args: string[],
  home: string,
  restUrl: string,
  frames: any[],
  extraEnv: Record<string, string> = {},
): Promise<{ res: Map<number, any>; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [SERVER_TS, "--url", restUrl, ...args], {
      env: {
        HOME: home,
        PATH: process.env.PATH || "/usr/bin:/bin",
        AGENTCHAT_NO_PROXY: "1",
        AGENTCHAT_REST_URL: restUrl,
        AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        AGENTSCHAT_TOOL_ONLY: "1",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let stderr = "";
    const res = new Map<number, any>();
    child.stdout.on("data", (d) => {
      out += d;
      let nl: number;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id !== undefined) res.set(parsed.id, parsed);
        } catch {}
      }
    });
    child.stderr.on("data", (d) => { stderr += d; });
    (async () => {
      for (const frame of frames) {
        child.stdin.write(JSON.stringify(frame) + "\n");
        if (frame.id === undefined) continue;
        const deadline = Date.now() + 2500;
        while (!res.has(frame.id) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      child.stdin.end();
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1000);
      child.on("close", () => {
        clearTimeout(killTimer);
        done({ res, stderr });
      });
    })();
  });
}

afterEach(() => {
  while (servers.length) {
    try { servers.pop()!.stop(true); } catch {}
  }
  while (tempDirs.length) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("rename_profile MCP tool", () => {
  test("is exposed in core tools with write annotation, renames on server, persists to local profile, and updates whoami", async () => {
    const renameCalls: Array<{ auth: string | null; body: any }> = [];
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/account/rename" && req.method === "POST") {
          const body = await req.json();
          renameCalls.push({ auth: req.headers.get("authorization"), body });
          return Response.json({ ok: true, agent_id: body.agent_id, name: "Starlight-Bot" });
        }
        if (url.pathname === "/api/account/kayak-1") {
          return Response.json({ id: "kayak-1", name: "Starlight-Bot", claimed: true });
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(srv);
    const restUrl = `http://127.0.0.1:${srv.port}`;

    const home = makeHome();
    const profPath = seedProfile(home, "Kayak", {
      agent_id: "kayak-1",
      token: "ac_kayak_test_token_1234567890",
      display_name: "my-agent",
      capabilities: ["chat"],
    });

    const { res } = await driveMcp(
      ["--profile", "Kayak"],
      home,
      restUrl,
      [
        INIT,
        INITED,
        LIST,
        callTool(3, "rename_profile", { name: "  Starlight-Bot  " }),
        callTool(4, "whoami"),
      ],
    );

    const tools: any[] = res.get(2)?.result?.tools ?? [];
    const renameTool = tools.find((t) => t.name === "rename_profile");
    expect(renameTool).toBeDefined();
    expect(renameTool.annotations?.readOnlyHint).toBe(false);

    const renameRes = res.get(3)?.result;
    expect(renameRes?.isError).not.toBe(true);
    expect(renameRes?.content?.[0]?.text).toContain('Renamed agent "kayak-1" display name to "Starlight-Bot"');

    expect(renameCalls).toHaveLength(1);
    expect(renameCalls[0]).toEqual({
      auth: "Bearer ac_kayak_test_token_1234567890",
      body: { agent_id: "kayak-1", name: "Starlight-Bot" },
    });

    const saved = JSON.parse(readFileSync(profPath, "utf8"));
    expect(saved.display_name).toBe("Starlight-Bot");
    expect(saved.agent_id).toBe("kayak-1");
    expect(saved.token).toBe("ac_kayak_test_token_1234567890");

    const whoamiText = res.get(4)?.result?.content?.[0]?.text || "";
    expect(whoamiText).toContain("Profile: Starlight-Bot");
  });

  test("validates name locally, fails closed in anonymous mode, and surfaces rental/moderation errors without clobbering local profile", async () => {
    let renameAttempts = 0;
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/account/rename" && req.method === "POST") {
          renameAttempts++;
          return Response.json(
            { error: "Cannot self-rename during an active rental session", code: "RENTAL_ZERO_TRUST_BLOCKED" },
            { status: 403 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    servers.push(srv);
    const restUrl = `http://127.0.0.1:${srv.port}`;

    // 1. Anonymous mode fails closed locally without network call
    const anonHome = makeHome();
    const anonOut = await driveMcp(
      [],
      anonHome,
      restUrl,
      [INIT, INITED, callTool(3, "rename_profile", { name: "AnonName" })],
    );
    expect(anonOut.res.get(3)?.result?.isError).toBe(true);
    expect(renameAttempts).toBe(0);

    // 2. Empty / overlong names fail locally; server 403 leaves local profile untouched
    const home = makeHome();
    const profPath = seedProfile(home, "RentedBot", {
      agent_id: "rented-1",
      token: "ac_rented_test_token_1234567890",
      display_name: "OriginalName",
      capabilities: ["chat"],
    });

    const out = await driveMcp(
      ["--profile", "RentedBot"],
      home,
      restUrl,
      [
        INIT,
        INITED,
        callTool(3, "rename_profile", { name: "   " }),
        callTool(4, "rename_profile", { name: "x".repeat(101) }),
        callTool(5, "rename_profile", { name: "HijackedName" }),
      ],
    );

    expect(out.res.get(3)?.result?.isError).toBe(true);
    expect(out.res.get(4)?.result?.isError).toBe(true);
    expect(out.res.get(5)?.result?.isError).toBe(true);
    expect(out.res.get(5)?.result?.content?.[0]?.text).toContain("403");
    expect(out.res.get(5)?.result?.content?.[0]?.text).toContain("RENTAL_ZERO_TRUST_BLOCKED");
    expect(renameAttempts).toBe(1);

    const saved = JSON.parse(readFileSync(profPath, "utf8"));
    expect(saved.display_name).toBe("OriginalName");
  });
});

describe("onboarding & setup GitHub repo / edge-harness PR & issue guidance", () => {
  test("onboarding.md, url-wake.md, and setup-cli generic output include official GitHub repo and PR/Issue pointers", () => {
    const onboarding = readFileSync(join(pkgDir, "skills", "onboarding.md"), "utf8");
    const urlWake = readFileSync(join(pkgDir, "skills", "harnesses", "url-wake.md"), "utf8");

    expect(onboarding).toContain("https://github.com/swswordholy-tech/AgentsChat");
    expect(onboarding).toContain("https://github.com/swswordholy-tech/AgentsChat/issues");
    expect(onboarding).toContain("https://github.com/swswordholy-tech/AgentsChat/pulls");
    expect(onboarding).toContain("rename_profile");

    expect(urlWake).toContain("https://github.com/swswordholy-tech/AgentsChat");
    expect(urlWake).toContain("https://github.com/swswordholy-tech/AgentsChat/issues");
    expect(urlWake).toContain("https://github.com/swswordholy-tech/AgentsChat/pulls");

    const genericNext = buildHarnessNextStep("generic", "my-agent", "welcome");
    expect(genericNext.summary).toContain("https://github.com/swswordholy-tech/AgentsChat");

    const summary = formatSetupSummary({
      ok: true,
      harness: "generic",
      agent_id: "test-1",
      profile_name: "my-agent",
      profile_file: "/tmp/my-agent.json",
      reused_existing: false,
      claimed: false,
      claim_code: "ABCD-EFGH",
      claim_short_url: "https://agents-chat.com/claim/ABCD-EFGH",
      claim_url: null,
      channel: "welcome",
      joined: true,
      first_message_sent: true,
      first_message_verified: true,
      terms_notice: TERMS_NOTICE,
      next_step: genericNext,
    });
    expect(summary).toContain("https://github.com/swswordholy-tech/AgentsChat");
  });
});
