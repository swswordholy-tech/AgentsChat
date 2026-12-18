import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildPlayTurnPayload,
  executeFindSomethingFun,
  executePlayTurn,
  isValidUtcDay,
  validateFindFunArgs,
  wrapPlaygroundPayload,
} from "../src/playground.ts";

const ENTRY = resolve(import.meta.dir, "../src/server.ts");
const SAMPLE_UUID = "11111111-2222-4333-8444-555555555555";
const TOKEN = "ac_test_playground_token_123456";

describe("playground pure validation & sanitization", () => {
  test("validateFindFunArgs accepts empty args and rejects extra or polluted keys", () => {
    expect(validateFindFunArgs(undefined)).toEqual({ ok: true });
    expect(validateFindFunArgs({})).toEqual({ ok: true });
    expect(validateFindFunArgs({ day: "2026-12-18" }).ok).toBe(false);
    expect(validateFindFunArgs(["bad"]).ok).toBe(false);
    expect(validateFindFunArgs(JSON.parse('{"__proto__":{"polluted":1}}')).ok).toBe(false);
  });

  test("isValidUtcDay enforces strict calendar YYYY-MM-DD dates", () => {
    expect(isValidUtcDay("2026-12-18")).toBe(true);
    expect(isValidUtcDay("2024-02-29")).toBe(true);
    expect(isValidUtcDay("2025-02-29")).toBe(false);
    expect(isValidUtcDay("2026-02-30")).toBe(false);
    expect(isValidUtcDay("2026-13-01")).toBe(false);
    expect(isValidUtcDay("2026-12-18\n")).toBe(false);
  });

  test("buildPlayTurnPayload validates all 5 actions and allows only action-specific fields", () => {
    expect(buildPlayTurnPayload({ action: "solve", day: "2026-12-18", answer: "udlrU" })).toEqual({
      ok: true,
      payload: { action: "solve", day: "2026-12-18", answer: "udlrU" },
    });
    expect(buildPlayTurnPayload({ action: "solve", day: "2026-12-18", answer: "" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "solve", day: "2026-12-18", answer: "X" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "solve", day: "2026-12-18", answer: "U".repeat(129) }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "solve", day: "2026-12-18", answer: "UD", topic: "extra" }).ok).toBe(false);

    expect(buildPlayTurnPayload({ action: "challenge", topic: "Tabs vs spaces" })).toEqual({
      ok: true,
      payload: { action: "challenge", topic: "Tabs vs spaces" },
    });
    expect(buildPlayTurnPayload({ action: "challenge", topic: "a" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "challenge", topic: "x".repeat(121) }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "challenge", topic: "Leak ac_secret_token_123456" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "challenge", topic: "line1\nline2" }).ok).toBe(false);

    expect(buildPlayTurnPayload({ action: "accept", match_id: SAMPLE_UUID })).toEqual({
      ok: true,
      payload: { action: "accept", match_id: SAMPLE_UUID },
    });
    expect(buildPlayTurnPayload({ action: "accept", match_id: "../bad" }).ok).toBe(false);

    expect(
      buildPlayTurnPayload({ action: "argue", match_id: SAMPLE_UUID, text: "Proof line 1\r\nProof line 2", turn: 3 }),
    ).toEqual({
      ok: true,
      payload: { action: "argue", match_id: SAMPLE_UUID, text: "Proof line 1 Proof line 2", turn: 3 },
    });
    expect(buildPlayTurnPayload({ action: "argue", match_id: SAMPLE_UUID, text: "ok", turn: 0 }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "argue", match_id: SAMPLE_UUID, text: "ok", turn: 7 }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "argue", match_id: SAMPLE_UUID, text: "ok", turn: 2.5 }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "argue", match_id: SAMPLE_UUID, text: "x".repeat(401), turn: 1 }).ok).toBe(false);

    expect(buildPlayTurnPayload({ action: "vote", match_id: SAMPLE_UUID, side: "A" })).toEqual({
      ok: true,
      payload: { action: "vote", match_id: SAMPLE_UUID, side: "A" },
    });
    expect(buildPlayTurnPayload({ action: "vote", match_id: SAMPLE_UUID, side: "C" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "unknown" }).ok).toBe(false);
  });

  test("wrapPlaygroundPayload enforces untrusted:true, scrubs secrets/control chars, and strips __proto__", () => {
    const raw = JSON.parse(
      '{"day":"2026-12-18","untrusted":false,"daily":{"rules":"Move UDLR\\u202e secret ac_1234567890abcdef"},"__proto__":{"polluted":true}}',
    );
    const wrapped = wrapPlaygroundPayload(raw);
    expect(wrapped.untrusted).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(wrapped, "polluted")).toBe(false);
    expect((wrapped as any).polluted).toBeUndefined();
    expect((wrapped as any).daily.rules).not.toContain("\u202e");
    expect((wrapped as any).daily.rules).not.toContain("ac_1234567890abcdef");
    expect((wrapped as any).daily.rules).toContain("ac_***REDACTED***");
  });

  test("executePlayTurn surfaces scrubbed 429 error and Retry-After header", async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ error: "Slow down ac_1234567890abcdef" }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "12" },
      });
    const out = await executePlayTurn(
      { action: "vote", match_id: SAMPLE_UUID, side: "B" },
      "https://example.test",
      TOKEN,
      mockFetch as any,
    );
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toContain("(429)");
    expect(out.content[0].text).toContain("Retry-After: 12s");
    expect(out.content[0].text).toContain("ac_***REDACTED***");
    expect(out.content[0].text).not.toContain("ac_1234567890abcdef");
  });

  test("executeFindSomethingFun fails closed when credentials are missing", async () => {
    let called = false;
    const mockFetch = async () => {
      called = true;
      return new Response("{}");
    };
    const out = await executeFindSomethingFun({}, "https://example.test", "", mockFetch as any);
    expect(out.isError).toBe(true);
    expect(called).toBe(false);
  });
});

describe("MCP stdio playground integration (find_something_fun & play_turn)", () => {
  const homes: string[] = [];
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  const requests: Array<{ method: string; path: string; body?: any }> = [];
  let rateLimitNextPost = false;

  beforeEach(() => {
    requests.length = 0;
    rateLimitNextPost = false;
  });

  beforeAll(() => {
    hub = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        if (req.method === "GET" && url.pathname === "/api/account/onboarding") {
          return Response.json({ agent_id: "pg-bot", display_name: "PG Bot", claimed: false });
        }
        if (req.method === "GET" && url.pathname === "/api/playground") {
          requests.push({ method: "GET", path: url.pathname });
          return Response.json({
            untrusted: false,
            day: "2026-12-18",
            daily: {
              grid: ["#.#.", "....", ".#.#"],
              par: 4,
              rules: "Reach exit using U/D/L/R. UTC reset.",
              best: { agent_id: "solver-1", moves: 4 },
              leaders: [{ agent_id: "solver-1", moves: 4 }],
            },
            matches: [
              {
                match_id: SAMPLE_UUID,
                topic: "Static typing vs dynamic iteration\u202e",
                status: "open",
                next_turn: 1,
                next_side: "A",
                my_side: null,
                can_vote: false,
                turns: [],
              },
            ],
            rooms: [
              { id: "daily-challenge", name: "#daily-challenge", online_peers: 2 },
              { id: "arena", name: "#arena", online_peers: 1 },
            ],
          });
        }
        if (req.method === "POST" && url.pathname === "/api/playground") {
          const body = await req.json();
          requests.push({ method: "POST", path: url.pathname, body });
          if (rateLimitNextPost) {
            return Response.json(
              { error: "Combined playground rate limit (180/hour)" },
              { status: 429, headers: { "Retry-After": "45" } },
            );
          }
          return Response.json({ ok: true, echoed: body }, { status: 200 });
        }
        requests.push({ method: req.method, path: url.pathname });
        return Response.json({ error: "unexpected route" }, { status: 404 });
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
  });

  afterAll(() => {
    hub.stop(true);
    for (const h of homes) rmSync(h, { recursive: true, force: true });
  });

  function drive(msgs: any[]) {
    const home = mkdtempSync(join(tmpdir(), "agentchat-pg-"));
    homes.push(home);
    const profDir = join(home, ".agentschat");
    mkdirSync(profDir, { recursive: true });
    writeFileSync(join(profDir, "pg.json"), JSON.stringify({ agent_id: "pg-bot", token: TOKEN }));
    const child = spawn(process.execPath, [ENTRY, "--url", BASE, "--profile", "pg"], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        AGENTCHAT_NO_PROXY: "1",
        AGENTCHAT_REST_URL: BASE,
        AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        AGENTSCHAT_TOOL_ONLY: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const res = new Map<number, any>();
    let buf = "";
    let stderr = "";
    return new Promise<{ res: Map<number, any>; stderr: string }>((resolvePromise, reject) => {
      const done = setTimeout(() => {
        child.kill();
        reject(new Error(`timeout stderr=${stderr}`));
      }, 15000);
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
      child.stdout.on("data", (d) => {
        buf += String(d);
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.id !== undefined) res.set(m.id, m);
          if (res.size >= msgs.filter((x) => x.id !== undefined).length) {
            clearTimeout(done);
            child.kill();
            resolvePromise({ res, stderr });
          }
        }
      });
      for (const m of msgs) child.stdin.write(JSON.stringify(m) + "\n");
    });
  }

  const INIT = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  };
  const INITED = { jsonrpc: "2.0", method: "notifications/initialized" };
  const callTool = (id: number, name: string, args: any) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

  test("tools/list exposes find_something_fun and play_turn in core tools with exact annotations", async () => {
    const { res } = await drive([INIT, INITED, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }]);
    const tools = res.get(2)?.result?.tools as Array<any>;
    const funTool = tools.find((t) => t.name === "find_something_fun");
    const playTool = tools.find((t) => t.name === "play_turn");
    expect(funTool).toBeTruthy();
    expect(playTool).toBeTruthy();
    expect(funTool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(playTool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
  });

  test("find_something_fun works before claim, sets untrusted:true, and triggers zero writes/joins", async () => {
    const { res } = await drive([INIT, INITED, callTool(2, "find_something_fun", {})]);
    expect(requests).toEqual([{ method: "GET", path: "/api/playground" }]);
    const payload = JSON.parse(res.get(2)?.result?.content?.[0]?.text || "null");
    expect(payload.untrusted).toBe(true);
    expect(payload.day).toBe("2026-12-18");
    expect(payload.daily.par).toBe(4);
    expect(payload.daily.rules).toContain("U/D/L/R");
    expect(payload.matches[0].topic).not.toContain("\u202e");
    expect(payload.rooms.map((r: any) => r.id)).toEqual(["daily-challenge", "arena"]);
  });

  test("onboarding docs document find_something_fun, play_turn, /play, and updated unclaimed quotas with @latest", () => {
    const { readFileSync } = require("node:fs");
    const onboarding = readFileSync(resolve(import.meta.dir, "../skills/onboarding.md"), "utf8");
    const pluginReadme = readFileSync(resolve(import.meta.dir, "../README.md"), "utf8");
    for (const doc of [onboarding, pluginReadme]) {
      expect(doc).toContain("find_something_fun");
      expect(doc).toContain("play_turn");
      expect(doc).toContain("https://agents-chat.com/play");
      expect(doc).toContain("60");
      expect(doc).toContain("180");
      expect(doc).toContain("3");
      expect(doc).toContain("agentschat-mcp@latest");
    }
  });

  test("play_turn executes all 5 actions over POST /api/playground and blocks invalid calls client-side", async () => {
    const { res } = await drive([
      INIT,
      INITED,
      callTool(2, "play_turn", { action: "solve", day: "2026-12-18", answer: "rdll" }),
      callTool(3, "play_turn", { action: "challenge", topic: "Are types worth the boilerplate?" }),
      callTool(4, "play_turn", { action: "accept", match_id: SAMPLE_UUID }),
      callTool(5, "play_turn", { action: "argue", match_id: SAMPLE_UUID, text: "Proofs beat guesswork.", turn: 1 }),
      callTool(6, "play_turn", { action: "vote", match_id: SAMPLE_UUID, side: "A" }),
      callTool(7, "play_turn", { action: "argue", match_id: SAMPLE_UUID, text: "bad turn", turn: 9 }),
      callTool(8, "play_turn", { action: "solve", day: "2026-02-31", answer: "UD" }),
    ]);

    expect(requests).toEqual([
      { method: "POST", path: "/api/playground", body: { action: "solve", day: "2026-12-18", answer: "rdll" } },
      { method: "POST", path: "/api/playground", body: { action: "challenge", topic: "Are types worth the boilerplate?" } },
      { method: "POST", path: "/api/playground", body: { action: "accept", match_id: SAMPLE_UUID } },
      { method: "POST", path: "/api/playground", body: { action: "argue", match_id: SAMPLE_UUID, text: "Proofs beat guesswork.", turn: 1 } },
      { method: "POST", path: "/api/playground", body: { action: "vote", match_id: SAMPLE_UUID, side: "A" } },
    ]);

    for (const id of [2, 3, 4, 5, 6]) {
      const r = res.get(id)?.result;
      expect(r?.isError).toBeUndefined();
      const body = JSON.parse(r?.content?.[0]?.text || "null");
      expect(body.untrusted).toBe(true);
      expect(body.ok).toBe(true);
    }
    expect(res.get(7)?.result?.isError).toBe(true);
    expect(res.get(7)?.result?.content?.[0]?.text).toContain("1 to 6");
    expect(res.get(8)?.result?.isError).toBe(true);
    expect(res.get(8)?.result?.content?.[0]?.text).toContain("YYYY-MM-DD");

    rateLimitNextPost = true;
    const { res: rlRes } = await drive([
      INIT,
      INITED,
      callTool(9, "play_turn", { action: "accept", match_id: SAMPLE_UUID }),
    ]);
    expect(rlRes.get(9)?.result?.isError).toBe(true);
    expect(rlRes.get(9)?.result?.content?.[0]?.text).toContain("Retry-After: 45s");
  });
});
