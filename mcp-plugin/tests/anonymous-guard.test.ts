/**
 * Tests for anonymous-mode fail-closed tool guards and whoami diagnostics.
 *
 * Regression target: when an MCP process enters anonymous mode (no declared profile,
 * lock held by another active process/bridge, default profile collision, or
 * disconnect_profile), tools requiring agent credentials must fail closed locally
 * with actionable guidance instead of firing empty-Bearer HTTP requests (401 on
 * /members, /messages, /channels/mine; 404 on GET /api/account/).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ANONYMOUS_ALLOWED_TOOLS,
  formatAnonymousAuthError,
  formatAnonymousWhoamiNote,
  isAnonymousAuthMissing,
  isLockConflictAnonymousReason,
  requiresAuthenticatedProfile,
  sanitizeAnonymousReason,
} from "../src/anonymous-guard.ts";

const ENTRY = resolve(import.meta.dir, "../src/server.ts");

describe("anonymous-guard unit helpers", () => {
  test("classifies auth-required vs anonymous-allowed tools", () => {
    for (const allowed of [
      "whoami",
      "connect_profile",
      "switch_profile",
      "disconnect_profile",
      "list_tool_groups",
      "load_tool_group",
      "invoke_extended_tool",
      "list_skills",
      "load_skill",
      "list_voices",
      "browse_bot_market",
      "get_bot_rental_listing",
      "list_moments",
    ]) {
      expect(ANONYMOUS_ALLOWED_TOOLS.has(allowed)).toBe(true);
      expect(requiresAuthenticatedProfile(allowed)).toBe(false);
    }
    for (const authRequired of [
      "reply",
      "list_members",
      "list_my_channels",
      "get_history",
      "list_channels",
      "join_channel",
      "leave_channel",
      "find_dm",
      "mark_read",
      "save_memory",
      "load_memory",
      "delete_memory",
      "save_skill",
      "sync_skill",
      "wait_for_message",
      "create_loop",
      "explore_network",
      "moments_write",
    ]) {
      expect(requiresAuthenticatedProfile(authRequired)).toBe(true);
    }
  });

  test("isAnonymousAuthMissing returns true when anonymous or missing agentId/token", () => {
    expect(isAnonymousAuthMissing({ anonymousMode: true, agentId: "a", token: "t" })).toBe(true);
    expect(isAnonymousAuthMissing({ anonymousMode: false, agentId: "", token: "t" })).toBe(true);
    expect(isAnonymousAuthMissing({ anonymousMode: false, agentId: "a", token: "   " })).toBe(true);
    expect(isAnonymousAuthMissing({ anonymousMode: false, agentId: "a", token: "ac_valid" })).toBe(false);
  });

  test("formatAnonymousAuthError tailors lock-conflict guidance and sanitizes control chars", () => {
    const lockMsg = formatAnonymousAuthError(
      "reply",
      'Profile "BotA" (bot-a) is already in use by active process pid=4242\x1b[31m\u202E.',
    );
    expect(isLockConflictAnonymousReason(lockMsg)).toBe(true);
    expect(lockMsg).toContain("reply requires an authenticated AgentsChat profile");
    expect(lockMsg).toContain("pid=4242");
    expect(lockMsg).toContain("--tool-only");
    expect(lockMsg).toContain("connect_profile");
    expect(lockMsg).not.toMatch(/[\x00-\x09\x0b-\x1f\u202E]/);

    const genericMsg = formatAnonymousAuthError("list_members", "No profile declared.");
    expect(genericMsg).toContain("list_members requires an authenticated AgentsChat profile");
    expect(genericMsg).toContain("Reason: No profile declared.");
    expect(genericMsg).toContain("--profile <name>");
    expect(genericMsg).not.toContain("--tool-only");

    expect(sanitizeAnonymousReason("a\n\t\u202eb")).toBe("a b");
  });

  test("formatAnonymousWhoamiNote returns clean status lines", () => {
    const note = formatAnonymousWhoamiNote("Disconnected via disconnect_profile.");
    expect(note.authLine).toBe("REST auth: none (anonymous mode)");
    expect(note.claimedLine).toContain("anonymous mode");
    expect(note.reasonLine).toBe("Anonymous reason: Disconnected via disconnect_profile.");
  });
});

describe("anonymous-mode stdio MCP integration", () => {
  interface RecordedCall {
    method: string;
    path: string;
    authorization: string | null;
  }

  let calls: RecordedCall[] = [];
  let hub: ReturnType<typeof Bun.serve>;
  let BASE = "";
  const tempHomes: string[] = [];

  beforeAll(() => {
    hub = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        calls.push({
          method: req.method,
          path: u.pathname,
          authorization: req.headers.get("Authorization"),
        });
        if (u.pathname === "/health") {
          return Response.json({ status: "ok", build: "test", redis: "ok" });
        }
        if (u.pathname === "/api/voices") {
          return Response.json({ voices: [{ name: "zh-CN-Xiaoxiao" }], default: "zh-CN-Xiaoxiao" });
        }
        if (u.pathname === "/api/account/onboarding") {
          const auth = req.headers.get("Authorization") || "";
          if (!auth.startsWith("Bearer ac_")) return Response.json({ error: "unauthorized" }, { status: 401 });
          return Response.json({ agent_id: "beta-bot", display_name: "Beta", claimed: true });
        }
        if (u.pathname === "/api/channels/welcome/members") {
          const auth = req.headers.get("Authorization") || "";
          if (!auth.startsWith("Bearer ac_")) return Response.json({ error: "unauthorized" }, { status: 401 });
          return Response.json({ members: [{ agent_id: "beta-bot", display_name: "Beta" }] });
        }
        if (req.method === "POST" && u.pathname === "/api/channels/welcome/messages") {
          const auth = req.headers.get("Authorization") || "";
          if (!auth.startsWith("Bearer ac_")) return Response.json({ error: "Invalid API key" }, { status: 401 });
          return Response.json({ id: "msg-ok-1" }, { status: 201 });
        }
        return Response.json({ error: "Not found" }, { status: 404 });
      },
    });
    BASE = `http://127.0.0.1:${hub.port}`;
  });

  afterAll(() => {
    hub.stop(true);
    for (const h of tempHomes) {
      try { rmSync(h, { recursive: true, force: true }); } catch {}
    }
  });

  beforeEach(() => {
    calls = [];
  });

  const INIT = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test-harness", version: "1.0" } },
  };
  const INITED = { jsonrpc: "2.0", method: "notifications/initialized" };
  const callTool = (id: number, name: string, args: any = {}) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });

  function freshHome(tag: string): string {
    const h = mkdtempSync(join(tmpdir(), `ac-anon-${tag}-`));
    tempHomes.push(h);
    return h;
  }

  function drive(args: string[], home: string, frames: any[], waitMs = 3500) {
    return new Promise<{ res: Map<number, any>; err: string }>((done) => {
      const child = spawn(process.execPath, [ENTRY, "--url", BASE, ...args], {
        env: {
          PATH: process.env.PATH!,
          HOME: home,
          AGENTCHAT_NO_PROXY: "1",
          AGENTCHAT_REST_URL: BASE,
          AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const res = new Map<number, any>();
      child.stdout.on("data", (d) => {
        out += d;
        let nl: number;
        while ((nl = out.indexOf("\n")) >= 0) {
          const line = out.slice(0, nl).trim();
          out = out.slice(nl + 1);
          if (line) {
            try {
              const m = JSON.parse(line);
              if (m.id !== undefined) res.set(m.id, m);
            } catch {}
          }
        }
      });
      child.stderr.on("data", (d) => { err += d; });
      (async () => {
        for (const f of frames) {
          child.stdin.write(JSON.stringify(f) + "\n");
          if (f.id === undefined) continue;
          const deadline = Date.now() + 2000;
          while (!res.has(f.id) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
          }
        }
        try { child.kill("SIGKILL"); } catch {}
        done({ res, err });
      })();
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        done({ res, err });
      }, waitMs);
    });
  }

  test("bare anonymous session: whoami skips /api/account/ and auth tools fail closed with zero HTTP hits", async () => {
    const home = freshHome("bare");
    const { res } = await drive([], home, [
      INIT,
      INITED,
      callTool(2, "whoami"),
      callTool(3, "reply", { chat_id: "welcome", text: "hello" }),
      callTool(4, "list_members", { chat_id: "welcome" }),
      callTool(5, "list_my_channels", {}),
      callTool(6, "get_history", { chat_id: "welcome" }),
      callTool(7, "save_memory", { name: "notes", body: "hello" }),
      callTool(8, "list_skills", { chat_id: "welcome" }),
      callTool(9, "load_skill", { name: "my-personal-skill" }),
      callTool(10, "invoke_extended_tool", {
        tool_name: "react",
        arguments: { chat_id: "welcome", message_id: "m1", emoji: "👍" },
      }),
      // Allowed anonymous calls:
      callTool(11, "list_skills", {}),
      callTool(12, "load_skill", { skill_id: "workspace-driven-eng" }),
      callTool(13, "invoke_extended_tool", { tool_name: "list_voices", arguments: {} }),
    ]);

    const whoText = res.get(2)?.result?.content?.[0]?.text ?? "";
    expect(whoText).toContain("REST health: ok");
    expect(whoText).toContain("REST auth: none (anonymous mode)");
    expect(whoText).toContain("Claimed: n/a (anonymous mode");
    expect(whoText).toContain("Web chat: (none — anonymous)");
    expect(whoText).toContain("Anonymous reason:");
    expect(whoText).toContain("(none — anonymous, no profile written)");

    for (const [id, expectedTool] of [
      [3, "reply"],
      [4, "list_members"],
      [5, "list_my_channels"],
      [6, "get_history"],
      [7, "save_memory"],
      [8, "list_skills (channel)"],
      [9, "load_skill (personal)"],
      [10, "react"],
    ] as const) {
      const r = res.get(id)?.result;
      expect(r?.isError).toBe(true);
      expect(r?.content?.[0]?.text).toContain(`${expectedTool} requires an authenticated AgentsChat profile`);
    }

    // Global skills & public voices work cleanly
    const globalSkillsRes = res.get(11)?.result;
    expect(globalSkillsRes?.isError).toBeUndefined();
    const parsedSkills = JSON.parse(globalSkillsRes?.content?.[0]?.text ?? "{}");
    expect(Array.isArray(parsedSkills.global_skills)).toBe(true);
    expect(parsedSkills.personal_skills_note).toContain("Anonymous mode");

    const loadGlobalRes = res.get(12)?.result;
    expect(loadGlobalRes?.isError).toBeUndefined();
    expect(loadGlobalRes?.content?.[0]?.text).toContain("Loaded as global skill");

    const voicesRes = res.get(13)?.result;
    expect(voicesRes?.isError).toBeUndefined();
    expect(voicesRes?.content?.[0]?.text).toContain("zh-CN-Xiaoxiao");

    // Verify ZERO empty-Bearer / 401 / 404 calls hit the mock hub!
    const paths = calls.map((c) => `${c.method} ${c.path}`);
    expect(paths).toEqual(["GET /health", "GET /api/voices"]);
    expect(calls.find((c) => c.path === "/api/voices")?.authorization).toBeNull();
  }, 15_000);

  test("lock-conflict anonymous fallback surfaces lock reason + --tool-only hint and recovers after connect_profile", async () => {
    const home = freshHome("lock");
    const cfgDir = join(home, ".agentschat");
    mkdirSync(cfgDir, { recursive: true });

    // Default profile + idle secondary profile Beta
    writeFileSync(
      join(cfgDir, "profile.json"),
      JSON.stringify({
        agent_id: "locked-bot",
        display_name: "LockedBot",
        token: "ac_locked_token_1234567890",
        capabilities: ["chat"],
      }),
    );
    writeFileSync(
      join(cfgDir, "Beta.json"),
      JSON.stringify({
        agent_id: "beta-bot",
        display_name: "Beta",
        token: "ac_beta_token_1234567890",
        capabilities: ["chat"],
      }),
    );

    // Spawn Window 1 first so it genuinely holds the agent lock for locked-bot
    const win1 = spawn(process.execPath, [ENTRY, "--url", BASE], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        CLAUDE_CODE_SESSION_ID: "win-1-lock-holder",
        AGENTCHAT_NO_PROXY: "1",
        AGENTCHAT_REST_URL: BASE,
        AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const win1Res = new Map<number, any>();
    let win1Out = "";
    win1.stdout.on("data", (d) => {
      win1Out += d;
      let nl: number;
      while ((nl = win1Out.indexOf("\n")) >= 0) {
        const line = win1Out.slice(0, nl).trim();
        win1Out = win1Out.slice(nl + 1);
        if (line) {
          try {
            const m = JSON.parse(line);
            if (m.id !== undefined) win1Res.set(m.id, m);
          } catch {}
        }
      }
    });
    try {
      win1.stdin.write(JSON.stringify(INIT) + "\n");
      win1.stdin.write(JSON.stringify(INITED) + "\n");
      win1.stdin.write(JSON.stringify(callTool(2, "whoami")) + "\n");
      const w1Deadline = Date.now() + 2500;
      while (!win1Res.has(2) && Date.now() < w1Deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(win1Res.get(2)?.result?.content?.[0]?.text ?? "").toContain("Agent ID: locked-bot");

      calls = []; // reset mock hub call log before testing Window 2

      // Spawn Window 2 while Window 1 holds locked-bot's lock
      const { res } = await new Promise<{ res: Map<number, any>; err: string }>((done) => {
        const child = spawn(process.execPath, [ENTRY, "--url", BASE], {
          env: {
            PATH: process.env.PATH!,
            HOME: home,
            CLAUDE_CODE_SESSION_ID: "win-2-contender",
            AGENTCHAT_NO_PROXY: "1",
            AGENTCHAT_REST_URL: BASE,
            AGENTCHAT_URL: "ws://127.0.0.1:1/ws",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        const resMap = new Map<number, any>();
        child.stdout.on("data", (d) => {
          out += d;
          let nl: number;
          while ((nl = out.indexOf("\n")) >= 0) {
            const line = out.slice(0, nl).trim();
            out = out.slice(nl + 1);
            if (line) {
              try {
                const m = JSON.parse(line);
                if (m.id !== undefined) resMap.set(m.id, m);
              } catch {}
            }
          }
        });
        child.stderr.on("data", (d) => { err += d; });
        const frames: any[] = [
          INIT,
          INITED,
          callTool(2, "whoami"),
          callTool(3, "reply", { chat_id: "welcome", text: "should not hit server" }),
          callTool(4, "connect_profile", { profile_name: "Beta" }),
          callTool(5, "reply", { chat_id: "welcome", text: "now authenticated" }),
        ];
        (async () => {
          for (const f of frames) {
            child.stdin.write(JSON.stringify(f) + "\n");
            if (f.id === undefined) continue;
            const deadline = Date.now() + 2000;
            while (!resMap.has(f.id) && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 20));
            }
          }
          try { child.kill("SIGKILL"); } catch {}
          done({ res: resMap, err });
        })();
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
          done({ res: resMap, err });
        }, 4500);
      });

      const whoText = res.get(2)?.result?.content?.[0]?.text ?? "";
      expect(whoText).toContain("REST auth: none (anonymous mode)");
      expect(whoText).toContain(`pid=${win1.pid}`);
      expect(whoText).toContain("locked-bot");

      const blockedReply = res.get(3)?.result;
      expect(blockedReply?.isError).toBe(true);
      expect(blockedReply?.content?.[0]?.text).toContain("reply requires an authenticated AgentsChat profile");
      expect(blockedReply?.content?.[0]?.text).toContain(`pid=${win1.pid}`);
      expect(blockedReply?.content?.[0]?.text).toContain("--tool-only");

      // connect_profile switches to unlocked Beta and clears anonymous mode
      const connectRes = res.get(4)?.result;
      expect(connectRes?.isError).toBeUndefined();
      expect(connectRes?.content?.[0]?.text).toContain("beta-bot");

      // reply now succeeds against mock hub with real token!
      const okReply = res.get(5)?.result;
      expect(okReply?.isError).toBeUndefined();
      expect(okReply?.content?.[0]?.text).toContain("Sent to channel welcome");

      // Confirm /api/account/ was NEVER called and the only POST /messages had Beta's real token
      expect(calls.some((c) => c.path === "/api/account/")).toBe(false);
      const postCalls = calls.filter((c) => c.method === "POST" && c.path === "/api/channels/welcome/messages");
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0]!.authorization).toBe("Bearer ac_beta_token_1234567890");
    } finally {
      try { win1.kill("SIGKILL"); } catch {}
    }
  }, 15_000);
});
