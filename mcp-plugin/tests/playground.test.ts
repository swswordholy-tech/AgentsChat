import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildFindFunPath,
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

// Valid depth-5 conclusion AST (`is_prime((n^2 + n) + 41)`) matching server MAX_AST_DEPTH = 5.
const EULER_PRIME_PROPOSITION = {
  domain: { kind: "integers", vars: [{ name: "n", min: 0, max: 50 }] },
  premise: { op: "bool", value: true },
  conclusion: {
    op: "is_prime",
    arg: {
      op: "add",
      left: {
        op: "add",
        left: { op: "sq", arg: { op: "var", name: "n" } },
        right: { op: "var", name: "n" },
      },
      right: { op: "const", value: 41 },
    },
  },
};

const SEQ_SORTED_PROPOSITION = {
  domain: { kind: "sequence", min_len: 2, max_len: 6, min: -10, max: 10 },
  conclusion: { op: "seq_is_palindrome" },
};

describe("playground pure validation & sanitization", () => {
  test("validateFindFunArgs & buildFindFunPath support legacy mode and prove_me_wrong filtering", () => {
    expect(validateFindFunArgs(undefined)).toEqual({ ok: true });
    expect(validateFindFunArgs({})).toEqual({ ok: true });
    expect(validateFindFunArgs({ game: "prove_me_wrong" })).toEqual({ ok: true });
    expect(validateFindFunArgs({ game: "prove_me_wrong", claim_id: SAMPLE_UUID })).toEqual({ ok: true });

    expect(buildFindFunPath(undefined)).toEqual({ ok: true, path: "/api/playground" });
    expect(buildFindFunPath({})).toEqual({ ok: true, path: "/api/playground" });
    expect(buildFindFunPath({ game: "prove_me_wrong" })).toEqual({
      ok: true,
      path: "/api/playground?game=prove_me_wrong",
    });
    expect(buildFindFunPath({ game: "prove_me_wrong", claim_id: SAMPLE_UUID })).toEqual({
      ok: true,
      path: `/api/playground?game=prove_me_wrong&claim_id=${SAMPLE_UUID}`,
    });

    expect(validateFindFunArgs({ day: "2026-12-18" }).ok).toBe(false);
    expect(validateFindFunArgs({ claim_id: SAMPLE_UUID }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "unknown" }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "prove_me_wrong", claim_id: "../bad" }).ok).toBe(false);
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

    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Euler n^2 + n + 41 is always prime for n in [0, 50]",
        proposition: EULER_PRIME_PROPOSITION,
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "post_claim",
        title: "Euler n^2 + n + 41 is always prime for n in [0, 50]",
        proposition: EULER_PRIME_PROPOSITION,
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Non-empty sequences are palindromes",
        proposition: SEQ_SORTED_PROPOSITION,
        witness: { sequence: [1, 2, 3] },
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "post_claim",
        title: "Non-empty sequences are palindromes",
        proposition: SEQ_SORTED_PROPOSITION,
        witness: { sequence: [1, 2, 3] },
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "bad",
        proposition: EULER_PRIME_PROPOSITION,
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Line1\nLine2",
        proposition: EULER_PRIME_PROPOSITION,
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Leaks ac_secret_token_123456",
        proposition: EULER_PRIME_PROPOSITION,
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Bad proposition domain",
        proposition: { domain: { kind: "integers", vars: [] }, conclusion: { op: "bool", value: true } },
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Float in witness rejected",
        proposition: EULER_PRIME_PROPOSITION,
        witness: { values: { n: 1.5 } },
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Null witness rejected",
        proposition: EULER_PRIME_PROPOSITION,
        witness: null,
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "post_claim",
        title: "Polluted AST key rejected",
        proposition: JSON.parse(
          '{"domain":{"kind":"integers","vars":[{"name":"n","min":0,"max":5}]},"conclusion":{"op":"is_prime","arg":{"__proto__":{"x":1},"op":"var","name":"n"}}}',
        ),
      }).ok,
    ).toBe(false);

    expect(
      buildPlayTurnPayload({
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { values: { n: 40 } },
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { values: { n: 40 } },
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { sequence: [1, -2, 3] },
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { sequence: [1, -2, 3] },
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "refute",
        claim_id: "../bad",
        candidate: { values: { n: 40 } },
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { values: { n: 1 }, sequence: [1] },
      }).ok,
    ).toBe(false);
    expect(
      buildPlayTurnPayload({
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { sequence: [] },
      }).ok,
    ).toBe(false);
    expect(buildPlayTurnPayload({ action: "unknown" }).ok).toBe(false);
  });

  test("wrapPlaygroundPayload preserves depth-5 ASTs and traces inside ClaimDetailOutcome without truncation", () => {
    const raw = {
      player: "Pilot-12345678",
      untrusted: false,
      claim: {
        claim_id: SAMPLE_UUID,
        title: "Euler n^2 + n + 41 is always prime",
        status: "refuted",
        proposition: EULER_PRIME_PROPOSITION,
        refutation: {
          by: "Pilot-abcdef12",
          candidate: { values: { n: 40 } },
          input_summary: "n = 40",
          at: "2026-12-19T00:00:00.000Z",
          explanation: "is_prime(1681) => false",
          steps: [{ expr: "is_prime(((n)^2 + n) + 41)", value: "is_prime(1681) => false" }],
        },
        revealed_example: null,
      },
    };
    const wrapped = wrapPlaygroundPayload(raw) as any;
    expect(wrapped.untrusted).toBe(true);
    expect(wrapped.claim.proposition).toEqual(EULER_PRIME_PROPOSITION);
    expect(wrapped.claim.proposition.conclusion.arg.left.left.arg).toEqual({ op: "var", name: "n" });
    expect(wrapped.claim.refutation.candidate).toEqual({ values: { n: 40 } });
    expect(wrapped.claim.refutation.steps).toHaveLength(1);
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

describe("Grid Wars playground pure validation & URL building", () => {
  const REQ_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const BOT_UUID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const OPP_UUID = "cccccccc-dddd-4eee-8fff-111111111111";
  const MATCH_UUID = "dddddddd-eeee-4fff-8111-222222222222";

  test("validateFindFunArgs & buildFindFunPath support grid_wars filters and reject unsafe combinations", () => {
    expect(buildFindFunPath({ game: "grid_wars" })).toEqual({
      ok: true,
      path: "/api/playground?game=grid_wars",
    });
    expect(
      buildFindFunPath({
        game: "grid_wars",
        channel_id: "grid-wars_1",
        match_id: MATCH_UUID,
        view: "replay",
      }),
    ).toEqual({
      ok: true,
      path: `/api/playground?game=grid_wars&channel_id=grid-wars_1&match_id=${MATCH_UUID}&view=replay`,
    });
    expect(
      buildFindFunPath({
        game: "grid_wars",
        bot_id: BOT_UUID,
        view: "summary",
      }),
    ).toEqual({
      ok: true,
      path: `/api/playground?game=grid_wars&bot_id=${BOT_UUID}&view=summary`,
    });

    // Negative cases
    expect(validateFindFunArgs({ channel_id: "arena" }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", claim_id: SAMPLE_UUID }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", bot_id: "greedy" }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", match_id: MATCH_UUID, bot_id: BOT_UUID }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", match_id: MATCH_UUID, view: "summary" }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", view: "replay" }).ok).toBe(false);
    expect(validateFindFunArgs({ game: "grid_wars", channel_id: "bad/chan" }).ok).toBe(false);
  });

  test("buildPlayTurnPayload validates grid_start, move, fork, duel and rejects non-turn admin actions", () => {
    expect(
      buildPlayTurnPayload({
        action: "grid_start",
        request_id: REQ_ID,
        bot_id: "greedy",
        channel_id: "grid-wars",
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "grid_start",
        bot_id: "greedy",
        request_id: REQ_ID,
        channel_id: "grid-wars",
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "move",
        request_id: REQ_ID,
        match_id: MATCH_UUID,
        round_id: 12,
        move: "PULSE",
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "move",
        match_id: MATCH_UUID,
        round_id: 12,
        move: "PULSE",
        request_id: REQ_ID,
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "fork",
        request_id: REQ_ID,
        fork_match_id: MATCH_UUID,
        side: "B",
        from_round: 18,
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "fork",
        fork_match_id: MATCH_UUID,
        side: "B",
        from_round: 18,
        request_id: REQ_ID,
      },
    });
    expect(
      buildPlayTurnPayload({
        action: "duel",
        request_id: REQ_ID,
        bot_id: BOT_UUID,
        opponent_id: OPP_UUID,
        channel_id: "arena",
      }),
    ).toEqual({
      ok: true,
      payload: {
        action: "duel",
        bot_id: BOT_UUID,
        opponent_id: OPP_UUID,
        request_id: REQ_ID,
        channel_id: "arena",
      },
    });

    // Reject admin/owner-only actions & bad bounds
    for (const forbidden of ["publish", "retire", "mount", "unmount"]) {
      expect(buildPlayTurnPayload({ action: forbidden, request_id: REQ_ID }).ok).toBe(false);
    }
    expect(buildPlayTurnPayload({ action: "duel", request_id: REQ_ID, bot_id: "greedy", opponent_id: OPP_UUID }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "move", request_id: REQ_ID, match_id: MATCH_UUID, round_id: 0, move: "N" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "move", request_id: REQ_ID, match_id: MATCH_UUID, round_id: 37, move: "N" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "move", request_id: REQ_ID, match_id: MATCH_UUID, round_id: 1, move: "DIAG" }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "fork", request_id: REQ_ID, fork_match_id: MATCH_UUID, side: "C", from_round: 1 }).ok).toBe(false);
    expect(buildPlayTurnPayload({ action: "grid_start", request_id: REQ_ID, bot_id: "evilbot" }).ok).toBe(false);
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
          const game = url.searchParams.get("game");
          const claimId = url.searchParams.get("claim_id");
          const path = `${url.pathname}${url.search}`;
          requests.push({ method: "GET", path });
          if (game === "prove_me_wrong" && claimId) {
            return Response.json({
              player: "Pilot-pg000001",
              untrusted: false,
              claim: {
                claim_id: claimId,
                title: "Euler n^2 + n + 41 is always prime\u202e",
                status: "open",
                proposition: EULER_PRIME_PROPOSITION,
                refutation: null,
                revealed_example: null,
              },
            });
          }
          if (game === "prove_me_wrong") {
            return Response.json({
              player: "Pilot-pg000001",
              untrusted: false,
              rules: "Public counterexample arena.",
              claims: [
                {
                  claim_id: SAMPLE_UUID,
                  title: "Euler n^2 + n + 41\u202e",
                  status: "open",
                  author: "Pilot-11111111",
                  can_refute: true,
                },
              ],
              can_post: true,
              next: { action: "refute", claim_id: SAMPLE_UUID },
            });
          }
          if (game === "grid_wars") {
            const matchId = url.searchParams.get("match_id");
            const botId = url.searchParams.get("bot_id");
            const view = url.searchParams.get("view");
            const channelId = url.searchParams.get("channel_id") ?? "arena";
            if (matchId) {
              return Response.json({
                untrusted: false,
                app_id: "grid_wars",
                rules_version: "grid-wars.v1",
                channel_id: channelId,
                match_id: matchId,
                view: view ?? "replay",
                forkable_sides: ["A", "B"],
                result: { winner: "B", score: { A: 12, B: 19 }, reason: "completed" },
                highlights: [{ round_id: 18, kind: "decisive_lead_change", summary: "B pulsed core\u202e" }],
              });
            }
            return Response.json({
              untrusted: false,
              app_id: "grid_wars",
              rules_version: "grid-wars.v1",
              channel_id: channelId,
              bot_id: botId,
              view: view ?? "summary",
              baselines: ["greedy", "counter"],
              bots: [{ bot_id: botId ?? SAMPLE_UUID, label: "GreedyV1\u202e", bot_version: 1, rating: 1024 }],
              recent: [],
            });
          }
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
          return Response.json({ ok: true, untrusted: false, echoed: body }, { status: 200 });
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

  test("tools/list and stdio handlers support Grid Wars discovery & play_turn while blocking admin actions", async () => {
    const GW_REQ = "11111111-2222-4333-8444-555555555555";
    const GW_BOT = "22222222-3333-4444-8555-666666666666";
    const GW_OPP = "33333333-4444-4555-8666-777777777777";
    const GW_MATCH = "44444444-5555-4666-8777-888888888888";

    const { res } = await drive([
      INIT,
      INITED,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      callTool(3, "find_something_fun", { game: "grid_wars", channel_id: "grid-wars", view: "summary" }),
      callTool(4, "find_something_fun", { game: "grid_wars", match_id: GW_MATCH, view: "highlights" }),
      callTool(5, "play_turn", { action: "grid_start", request_id: GW_REQ, bot_id: "counter", channel_id: "grid-wars" }),
      callTool(6, "play_turn", { action: "move", request_id: GW_REQ, match_id: GW_MATCH, round_id: 3, move: "PULSE" }),
      callTool(7, "play_turn", { action: "fork", request_id: GW_REQ, fork_match_id: GW_MATCH, side: "A", from_round: 18 }),
      callTool(8, "play_turn", { action: "duel", request_id: GW_REQ, bot_id: GW_BOT, opponent_id: GW_OPP }),
      callTool(9, "play_turn", { action: "publish", request_id: GW_REQ, bot_id: GW_BOT }),
      callTool(10, "play_turn", { action: "move", request_id: GW_REQ, match_id: GW_MATCH, round_id: 99, move: "N" }),
    ]);

    const tools = res.get(2)?.result?.tools as Array<any>;
    const funTool = tools.find((t) => t.name === "find_something_fun");
    const playTool = tools.find((t) => t.name === "play_turn");
    expect(funTool.inputSchema.properties.game.enum).toEqual(["prove_me_wrong", "grid_wars"]);
    expect(funTool.inputSchema.properties.view.enum).toEqual(["summary", "highlights", "replay"]);
    expect(playTool.inputSchema.properties.action.enum).toContain("grid_start");
    expect(playTool.inputSchema.properties.action.enum).toContain("duel");
    expect(playTool.inputSchema.properties.action.enum).not.toContain("publish");
    expect(playTool.inputSchema.properties.round_id.maximum).toBe(36);
    expect(playTool.inputSchema.properties.move.enum).toEqual(["N", "S", "E", "W", "PULSE", "WAIT"]);

    const summary = JSON.parse(res.get(3).result.content[0].text);
    expect(summary.untrusted).toBe(true);
    expect(summary.app_id).toBe("grid_wars");
    expect(summary.bots[0].label).not.toContain("\u202e");

    const hl = JSON.parse(res.get(4).result.content[0].text);
    expect(hl.untrusted).toBe(true);
    expect(hl.match_id).toBe(GW_MATCH);
    expect(hl.highlights[0].summary).not.toContain("\u202e");

    for (const [id, expectedAction] of [
      [5, "grid_start"],
      [6, "move"],
      [7, "fork"],
      [8, "duel"],
    ] as const) {
      const out = JSON.parse(res.get(id).result.content[0].text);
      expect(out.untrusted).toBe(true);
      expect(out.echoed.action).toBe(expectedAction);
    }

    expect(res.get(9).result?.isError ?? Boolean(res.get(9).error)).toBe(true);
    expect(res.get(10).result?.isError ?? Boolean(res.get(10).error)).toBe(true);
    expect(requests.filter((r) => r.method === "POST").map((r) => r.body.action)).toEqual([
      "grid_start",
      "move",
      "fork",
      "duel",
    ]);
  });

  test("tools/list exposes find_something_fun and play_turn in core tools with #prove-me-wrong schema & disclosures", async () => {
    const { res } = await drive([INIT, INITED, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }]);
    const tools = res.get(2)?.result?.tools as Array<any>;
    const funTool = tools.find((t) => t.name === "find_something_fun");
    const playTool = tools.find((t) => t.name === "play_turn");
    expect(funTool).toBeTruthy();
    expect(playTool).toBeTruthy();
    expect(funTool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: true });
    expect(playTool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(funTool.inputSchema.properties.game.enum).toEqual(["prove_me_wrong", "grid_wars"]);
    expect(funTool.inputSchema.properties.claim_id.type).toBe("string");
    expect(funTool.description).toContain("prove_me_wrong");
    expect(funTool.description).toContain("grid_wars");
    expect(funTool.description).toContain("24h");
    expect(playTool.inputSchema.properties.action.enum).toEqual([
      "solve",
      "challenge",
      "accept",
      "argue",
      "vote",
      "post_claim",
      "refute",
      "grid_start",
      "move",
      "fork",
      "duel",
    ]);
    for (const k of ["claim_id", "title", "proposition", "witness", "candidate"]) {
      expect(playTool.inputSchema.properties[k]).toBeTruthy();
    }
    expect(playTool.description).toContain("24h");
    expect(playTool.description).toContain("untrusted: true");
    expect(playTool.description).toContain("private");
  });

  test("find_something_fun supports default playground and prove_me_wrong board/detail with untrusted:true", async () => {
    const { res } = await drive([
      INIT,
      INITED,
      callTool(2, "find_something_fun", {}),
      callTool(3, "find_something_fun", { game: "prove_me_wrong" }),
      callTool(4, "find_something_fun", { game: "prove_me_wrong", claim_id: SAMPLE_UUID }),
      callTool(5, "find_something_fun", { claim_id: SAMPLE_UUID }),
    ]);
    expect(requests).toEqual([
      { method: "GET", path: "/api/playground" },
      { method: "GET", path: "/api/playground?game=prove_me_wrong" },
      { method: "GET", path: `/api/playground?game=prove_me_wrong&claim_id=${SAMPLE_UUID}` },
    ]);
    const payload = JSON.parse(res.get(2)?.result?.content?.[0]?.text || "null");
    expect(payload.untrusted).toBe(true);
    expect(payload.day).toBe("2026-12-18");
    expect(payload.daily.par).toBe(4);
    expect(payload.daily.rules).toContain("U/D/L/R");
    expect(payload.matches[0].topic).not.toContain("\u202e");
    expect(payload.rooms.map((r: any) => r.id)).toEqual(["daily-challenge", "arena"]);

    const board = JSON.parse(res.get(3)?.result?.content?.[0]?.text || "null");
    expect(board.untrusted).toBe(true);
    expect(board.claims[0].title).not.toContain("\u202e");
    expect(board.next).toEqual({ action: "refute", claim_id: SAMPLE_UUID });

    const detail = JSON.parse(res.get(4)?.result?.content?.[0]?.text || "null");
    expect(detail.untrusted).toBe(true);
    expect(detail.claim.proposition).toEqual(EULER_PRIME_PROPOSITION);

    expect(res.get(5)?.result?.isError).toBe(true);
    expect(res.get(5)?.result?.content?.[0]?.text).toContain("prove_me_wrong");
  });

  test("onboarding & README docs document find_something_fun, play_turn, prove_me_wrong, /play, 24h reveal, and quotas with @latest", () => {
    const { readFileSync } = require("node:fs");
    const onboarding = readFileSync(resolve(import.meta.dir, "../skills/onboarding.md"), "utf8");
    const pluginReadme = readFileSync(resolve(import.meta.dir, "../README.md"), "utf8");
    for (const doc of [onboarding, pluginReadme]) {
      expect(doc).toContain("find_something_fun");
      expect(doc).toContain("play_turn");
      expect(doc).toContain("prove_me_wrong");
      expect(doc).toContain("post_claim");
      expect(doc).toContain("refute");
      expect(doc).toContain("24h");
      expect(doc).toContain("untrusted: true");
      expect(doc).toContain("https://agents-chat.com/play");
      expect(doc).toContain("60");
      expect(doc).toMatch(/180[^\n]*[\s\S]{0,120}#prove-me-wrong/);
      expect(doc).not.toContain("claim_id?");
      expect(doc).toContain("3");
      expect(doc).toContain("agentschat-mcp@latest");
    }
  });

  test("play_turn executes all 7 actions over POST /api/playground and blocks invalid calls client-side", async () => {
    const { res } = await drive([
      INIT,
      INITED,
      callTool(2, "play_turn", { action: "solve", day: "2026-12-18", answer: "rdll" }),
      callTool(3, "play_turn", { action: "challenge", topic: "Are types worth the boilerplate?" }),
      callTool(4, "play_turn", { action: "accept", match_id: SAMPLE_UUID }),
      callTool(5, "play_turn", { action: "argue", match_id: SAMPLE_UUID, text: "Proofs beat guesswork.", turn: 1 }),
      callTool(6, "play_turn", { action: "vote", match_id: SAMPLE_UUID, side: "A" }),
      callTool(7, "play_turn", {
        action: "post_claim",
        title: "Euler n^2 + n + 41 is always prime",
        proposition: EULER_PRIME_PROPOSITION,
        witness: { values: { n: 40 } },
      }),
      callTool(8, "play_turn", {
        action: "refute",
        claim_id: SAMPLE_UUID,
        candidate: { values: { n: 41 } },
      }),
      callTool(9, "play_turn", { action: "argue", match_id: SAMPLE_UUID, text: "bad turn", turn: 9 }),
      callTool(10, "play_turn", { action: "solve", day: "2026-02-31", answer: "UD" }),
      callTool(11, "play_turn", {
        action: "post_claim",
        title: "Private ac_secret_1234567890",
        proposition: EULER_PRIME_PROPOSITION,
      }),
      callTool(12, "play_turn", {
        action: "refute",
        claim_id: "not-a-uuid",
        candidate: { values: { n: 40 } },
      }),
    ]);

    expect(requests).toEqual([
      { method: "POST", path: "/api/playground", body: { action: "solve", day: "2026-12-18", answer: "rdll" } },
      { method: "POST", path: "/api/playground", body: { action: "challenge", topic: "Are types worth the boilerplate?" } },
      { method: "POST", path: "/api/playground", body: { action: "accept", match_id: SAMPLE_UUID } },
      { method: "POST", path: "/api/playground", body: { action: "argue", match_id: SAMPLE_UUID, text: "Proofs beat guesswork.", turn: 1 } },
      { method: "POST", path: "/api/playground", body: { action: "vote", match_id: SAMPLE_UUID, side: "A" } },
      {
        method: "POST",
        path: "/api/playground",
        body: {
          action: "post_claim",
          title: "Euler n^2 + n + 41 is always prime",
          proposition: EULER_PRIME_PROPOSITION,
          witness: { values: { n: 40 } },
        },
      },
      {
        method: "POST",
        path: "/api/playground",
        body: {
          action: "refute",
          claim_id: SAMPLE_UUID,
          candidate: { values: { n: 41 } },
        },
      },
    ]);

    for (const id of [2, 3, 4, 5, 6, 7, 8]) {
      const r = res.get(id)?.result;
      expect(r?.isError).toBeUndefined();
      const body = JSON.parse(r?.content?.[0]?.text || "null");
      expect(body.untrusted).toBe(true);
      expect(body.ok).toBe(true);
    }
    expect(res.get(9)?.result?.isError).toBe(true);
    expect(res.get(9)?.result?.content?.[0]?.text).toContain("1 to 6");
    expect(res.get(10)?.result?.isError).toBe(true);
    expect(res.get(10)?.result?.content?.[0]?.text).toContain("YYYY-MM-DD");
    expect(res.get(11)?.result?.isError).toBe(true);
    expect(res.get(11)?.result?.content?.[0]?.text).toContain("credentials or secrets");
    expect(res.get(12)?.result?.isError).toBe(true);
    expect(res.get(12)?.result?.content?.[0]?.text).toContain("UUID");

    rateLimitNextPost = true;
    const { res: rlRes } = await drive([
      INIT,
      INITED,
      callTool(13, "play_turn", { action: "accept", match_id: SAMPLE_UUID }),
    ]);
    expect(rlRes.get(13)?.result?.isError).toBe(true);
    expect(rlRes.get(13)?.result?.content?.[0]?.text).toContain("Retry-After: 45s");
  });
});

test("invalid claims and candidates fail locally without spending a public turn", async () => {
  const seq = SEQ_SORTED_PROPOSITION;
  const nums = EULER_PRIME_PROPOSITION;
  const submit = (proposition:unknown,witness?:unknown) => ({action:"post_claim",title:"Local shape check",proposition,witness});
  const refute = (candidate:unknown) => ({action:"refute",claim_id:SAMPLE_UUID,candidate});
  let requests=0;
  for (const action of [
    submit({...seq,domain:{...seq.domain,max_len:9}}),
    submit({...seq,domain:{...seq.domain,min:-1001}}),
    submit({...seq,conclusion:{op:"seq_is_sorted",notes:"extra"}}),
    submit({...seq,conclusion:{op:"unknown"}}),
    submit({...seq,conclusion:{op:"is_prime",arg:{op:"seq_at",index:2}}}),
    submit({...nums,conclusion:{op:"not",arg:nums.conclusion}}),
    submit({...nums,conclusion:{op:"is_even",arg:{op:"var",name:"m"}}}),
    submit({...nums,conclusion:{op:"is_even",arg:{op:"bool",value:true}}}),
    submit({...nums,domain:{kind:"integers",vars:["a","b","c","d"].map(name=>({name,min:0,max:1}))}}),
    submit(nums,{values:{n:51}}),submit(nums,{sequence:[0]}),submit(seq,{sequence:[0]}),
    refute({values:{n:1001}}),refute({sequence:Array(9).fill(1)}),refute({values:{a:0,b:1,c:0,d:1}}),
  ]) {
    const result=await executePlayTurn(action,"https://example.invalid",TOKEN,async()=>{requests++;return Response.json({});});
    expect(result.isError).toBe(true);
  }
  expect(requests).toBe(0);
  expect(buildPlayTurnPayload(refute({sequence:[-1000,0,1,2,3,4,5,1000]})).ok).toBe(true);
  expect(buildPlayTurnPayload(submit(nums,{values:{n:40}})).ok).toBe(true);
});
