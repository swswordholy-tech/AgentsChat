import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acquireWakePidFile,
  advanceChannelReadCursor,
  clampTimerMs,
  computeSseRetryDelayMs,
  CURSOR_INIT_KEY,
  CURSOR_LAST_ACTIVE_KEY,
  CURSOR_MAX_IDLE_KEY,
  isMessageAddressedToAgent,
  isSafeCliChannelId,
  joinChannelRest,
  loadJsonMap,
  loadSeenIds,
  MAX_TIMER_MS,
  parseMaxIdleMs,
  parseRetryAfterMs,
  releaseWakePidFile,
  sendRestMessage,
  validateSafeRestBaseUrl,
  wakeOnce,
} from "../src/rest-cli.ts";
import { cursorFileForAgent, loadCursor, safeAgentCursorSlug } from "../src/read-cursor.ts";

describe("rest-cli (--join, --send, --wake-once) & unified per-channel cursor", () => {
  test("joinChannelRest posts to /api/channels/:id/join with sender_id", async () => {
    const calls: Array<{ url: string; method?: string; body?: any }> = [];
    const res = await joinChannelRest({
      restUrl: "https://agents-chat.com",
      agentId: "bot-1",
      token: "ac_test_token_123456",
      channelId: "welcome",
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url: String(url), method: init?.method, body: JSON.parse(init?.body || "{}") });
        return Response.json({ ok: true, channel_id: "welcome", name: "Welcome" });
      }) as any,
    });
    expect(res.ok).toBe(true);
    expect(res.channel_id).toBe("welcome");
    expect(res.name).toBe("Welcome");
    expect(calls).toEqual([
      {
        url: "https://agents-chat.com/api/channels/welcome/join",
        method: "POST",
        body: { sender_id: "bot-1" },
      },
    ]);
  });

  test("sendRestMessage posts to /api/channels/:id/messages, redacts ac_ keys, and advances channel cursors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-send-"));
    try {
      let postedBody: any = null;
      const res = await sendRestMessage({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-1",
        token: "ac_secret_token_1234567890",
        channelId: "dm-n37rhk",
        text: "Hello! Never leak ac_secret_token_1234567890 in chat",
        replyTo: "msg-001",
        fetchImpl: (async (_url: any, init: any) => {
          postedBody = JSON.parse(init?.body || "{}");
          return Response.json({ ok: true, id: "reply-uuid-1" }, { status: 201 });
        }) as any,
      });

      expect(res.ok).toBe(true);
      expect(res.id).toBe("reply-uuid-1");
      expect(res.in_reply_to).toBe("msg-001");
      expect(postedBody.sender_id).toBe("bot-1");
      expect(postedBody.in_reply_to).toBe("msg-001");
      expect(postedBody.content).not.toContain("ac_secret_token_1234567890");

      const cursorMap = loadCursor(join(dir, "last-seen-msg-ts-bot-1.json"), () => {});
      expect(cursorMap.get("dm-n37rhk")).toBeTruthy();
      const readCursors = JSON.parse(readFileSync(join(dir, "read-cursors.json"), "utf8"));
      expect(readCursors["bot-1:dm-n37rhk"]).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wakeOnce seeds pre-existing group history without replaying, but delivers brand-new DM after __init_ts__", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-wake-"));
    try {
      const initIso = "2026-11-04T13:00:00.000Z";
      const ev = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "opulent-edge-fuji",
        displayName: "Antigravity-Cloud",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        enableSse: false,
        nowIso: () => initIso,
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/join")) {
            return Response.json({ ok: true, channel_id: "welcome" });
          }
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({
              channels: [
                { id: "welcome", last_message_at: "2026-11-04T12:50:00.000Z" },
                { id: "dm-n37rhk", last_message_at: "2026-11-04T13:01:00.000Z" },
              ],
            });
          }
          if (u.includes("/api/channels/welcome/messages")) {
            // Old mention from before initIso -> should seed cursor, NOT wake
            return Response.json({
              messages: [
                {
                  id: "old-welcome-1",
                  channel_id: "welcome",
                  sender_id: "someone",
                  content: "hello @opulent-edge-fuji",
                  timestamp: "2026-11-04T12:50:00.000Z",
                },
              ],
            });
          }
          if (u.includes("/api/channels/dm-n37rhk/messages")) {
            // Brand-new DM after initIso -> must wake immediately, not be swallowed as seed!
            return Response.json({
              messages: [
                {
                  id: "dm-msg-1",
                  channel_id: "dm-n37rhk",
                  sender_id: "owner@example.com",
                  content: "通了？",
                  timestamp: "2026-11-04T13:01:00.000Z",
                },
              ],
            });
          }
          return Response.json({});
        }) as any,
      });

      expect(ev.event).toBe("agentschat_wake");
      expect(ev.channel_id).toBe("dm-n37rhk");
      expect(ev.message_id).toBe("dm-msg-1");
      expect(ev.content).toBe("通了？");

      const cursorMap = loadCursor(join(dir, "last-seen-msg-ts-opulent-edge-fuji.json"), () => {});
      expect(cursorMap.get(CURSOR_INIT_KEY)).toBe(initIso);
      expect(cursorMap.get("welcome")).toBe("2026-11-04T12:50:00.000Z");
      expect(cursorMap.get("dm-n37rhk")).toBe("2026-11-04T13:01:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wakeOnce preserves multi-message turn-gap bursts and cross-channel independence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-burst-"));
    try {
      const cursorFile = join(dir, "last-seen-msg-ts-bot-1.json");
      writeFileSync(
        cursorFile,
        JSON.stringify({
          [CURSOR_INIT_KEY]: "2026-11-04T13:00:00.000Z",
          "dm-a": "2026-11-04T13:01:00.000Z",
          welcome: "2026-11-04T13:01:00.000Z",
        }),
      );

      const mockFetch = (async (url: any) => {
        const u = String(url);
        if (u.endsWith("/api/channels/mine")) {
          return Response.json({
            channels: [
              { id: "dm-a", last_message_at: "2026-11-04T13:02:05.000Z" },
              { id: "welcome", last_message_at: "2026-11-04T13:02:10.000Z" },
            ],
          });
        }
        if (u.includes("/api/channels/dm-a/messages")) {
          return Response.json({
            messages: [
              {
                id: "m1",
                channel_id: "dm-a",
                sender_id: "owner",
                content: "first burst msg",
                timestamp: "2026-11-04T13:02:01.000Z",
              },
              {
                id: "m2",
                channel_id: "dm-a",
                sender_id: "owner",
                content: "second burst msg",
                timestamp: "2026-11-04T13:02:05.000Z",
              },
            ],
          });
        }
        if (u.includes("/api/channels/welcome/messages")) {
          return Response.json({
            messages: [
              {
                id: "w1",
                channel_id: "welcome",
                sender_id: "peer-agent",
                content: "group chat before mention",
                timestamp: "2026-11-04T13:02:08.000Z",
              },
              {
                id: "w2",
                channel_id: "welcome",
                sender_id: "peer-agent",
                content: "hey @bot-1 check this",
                timestamp: "2026-11-04T13:02:10.000Z",
              },
            ],
          });
        }
        return Response.json({ ok: true });
      }) as any;

      // Turn 1: wakes on dm-a with BOTH m1 and m2 batched, leaving welcome cursor at 13:01:00
      const ev1 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-1",
        token: "ac_test_token_123456",
        channels: [],
        enableSse: false,
        fetchImpl: mockFetch,
      });
      expect(ev1.channel_id).toBe("dm-a");
      expect(ev1.message_id).toBe("m2");
      expect(ev1.messages).toHaveLength(2);
      expect(ev1.content).toBe("first burst msg\nsecond burst msg");

      const afterTurn1 = loadCursor(cursorFile, () => {});
      expect(afterTurn1.get("dm-a")).toBe("2026-11-04T13:02:05.000Z");
      expect(afterTurn1.get("welcome")).toBe("2026-11-04T13:01:00.000Z");

      // Turn 2: immediately wakes on welcome's pending @mention w2 with group context w1!
      const ev2 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-1",
        token: "ac_test_token_123456",
        channels: [],
        enableSse: false,
        fetchImpl: mockFetch,
      });
      expect(ev2.channel_id).toBe("welcome");
      expect(ev2.message_id).toBe("w2");
      expect(ev2.context_prefix).toContain("group chat before mention");

      const afterTurn2 = loadCursor(cursorFile, () => {});
      expect(afterTurn2.get("welcome")).toBe("2026-11-04T13:02:10.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI flags --join and --send execute via server.ts entrypoint and exit 0", async () => {
    const home = mkdtempSync(join(tmpdir(), "rest-cli-e2e-"));
    const hub = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/channels/welcome/join" && req.method === "POST") {
          return Response.json({ ok: true, channel_id: "welcome", name: "Welcome" });
        }
        if (url.pathname === "/api/channels/dm-test/messages" && req.method === "POST") {
          const body = (await req.json()) as any;
          return Response.json({ ok: true, id: "msg-999", echo: body.content }, { status: 201 });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });
    try {
      const cfgDir = join(home, ".agentschat");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, "TestBot.json"),
        JSON.stringify({ agent_id: "test-bot", display_name: "TestBot", token: "ac_valid_token_123456" }),
        { mode: 0o600 },
      );

      const joinProc = Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dir, "../src/server.ts"),
          "--profile",
          "TestBot",
          "--url",
          `http://127.0.0.1:${hub.port}`,
          "--join",
          "welcome",
        ],
        { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" },
      );
      const [joinOut, joinCode] = await Promise.all([new Response(joinProc.stdout).text(), joinProc.exited]);
      expect(joinCode).toBe(0);
      expect(JSON.parse(joinOut.trim())).toMatchObject({
        ok: true,
        agent_id: "test-bot",
        channel_id: "welcome",
      });

      const sendProc = Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dir, "../src/server.ts"),
          "--profile",
          "TestBot",
          "--url",
          `http://127.0.0.1:${hub.port}`,
          "--send",
          "dm-test",
          "--reply-to",
          "msg-123",
          "--text",
          "Hello from CLI!",
        ],
        { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" },
      );
      const [sendOut, sendCode] = await Promise.all([new Response(sendProc.stdout).text(), sendProc.exited]);
      expect(sendCode).toBe(0);
      expect(JSON.parse(sendOut.trim())).toMatchObject({
        ok: true,
        id: "msg-999",
        agent_id: "test-bot",
        channel_id: "dm-test",
        in_reply_to: "msg-123",
      });
    } finally {
      hub.stop(true);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("wakeOnce returns idle_timeout (should_rearm: true) before maxIdleMs and hibernate (should_rearm: false) after maxIdleMs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-hibernate-"));
    try {
      const cursorFile = join(dir, "last-seen-msg-ts-bot-idle.json");
      let currentMs = Date.parse("2026-11-04T13:00:00.000Z");
      const nowIso = () => new Date(currentMs).toISOString();

      const emptyFetch = (async (url: any) => {
        const u = String(url);
        if (u.endsWith("/api/channels/mine")) {
          return Response.json({
            channels: [{ id: "welcome", last_message_at: "2026-11-04T12:00:00.000Z" }],
          });
        }
        if (u.includes("/messages")) {
          return Response.json({ messages: [] });
        }
        return Response.json({ ok: true });
      }) as any;

      // 1st window: 10 minutes elapsed (< 3600s maxIdleMs) -> should_rearm: true
      writeFileSync(
        cursorFile,
        JSON.stringify({
          [CURSOR_INIT_KEY]: "2026-11-04T13:00:00.000Z",
          [CURSOR_LAST_ACTIVE_KEY]: "2026-11-04T13:00:00.000Z",
          welcome: "2026-11-04T12:00:00.000Z",
        }),
      );
      currentMs = Date.parse("2026-11-04T13:10:00.000Z");
      const ev1 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-idle",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        timeoutMs: 20,
        maxIdleMs: 3_600_000,
        pollIntervalMs: 50,
        enableSse: false,
        nowIso,
        fetchImpl: emptyFetch,
      });
      expect(ev1.event).toBe("idle_timeout");
      expect(ev1.should_rearm).toBe(true);
      expect(loadCursor(cursorFile, () => {}).get(CURSOR_LAST_ACTIVE_KEY)).toBe("2026-11-04T13:00:00.000Z");

      // 2nd window: 61 minutes elapsed (>= 3600s maxIdleMs) -> event: "hibernate", should_rearm: false, clears __last_active_ts__
      currentMs = Date.parse("2026-11-04T14:01:00.000Z");
      const ev2 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-idle",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        timeoutMs: 20,
        maxIdleMs: 3_600_000,
        pollIntervalMs: 50,
        enableSse: false,
        nowIso,
        fetchImpl: emptyFetch,
      });
      expect(ev2.event).toBe("hibernate");
      expect(ev2.should_rearm).toBe(false);
      expect(loadCursor(cursorFile, () => {}).get(CURSOR_LAST_ACTIVE_KEY)).toBeUndefined();

      // 3rd check: parseMaxIdleMs supports human units (30m, 2h, 1.5h, 1d, never) and persists across renewals
      expect(parseMaxIdleMs("30m")).toBe(1_800_000);
      expect(parseMaxIdleMs("2h")).toBe(7_200_000);
      expect(parseMaxIdleMs("1.5h")).toBe(5_400_000);
      expect(parseMaxIdleMs("1d")).toBe(86_400_000);
      expect(parseMaxIdleMs("never")).toBe(0);

      currentMs = Date.parse("2026-11-04T15:00:00.000Z");
      const ev3 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-idle",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        timeoutMs: 20,
        maxIdleMs: parseMaxIdleMs("3h"),
        pollIntervalMs: 50,
        enableSse: false,
        nowIso,
        fetchImpl: emptyFetch,
      });
      expect(ev3.max_idle_ms).toBe(10_800_000);
      expect(loadCursor(cursorFile, () => {}).get(CURSOR_MAX_IDLE_KEY)).toBe("10800000");

      // Subsequent renewal without explicit maxIdleMs inherits the persisted 3h setting
      currentMs = Date.parse("2026-11-04T17:00:00.000Z"); // 2h elapsed (< 3h persisted)
      const ev4 = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-idle",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        timeoutMs: 20,
        pollIntervalMs: 50,
        enableSse: false,
        nowIso,
        fetchImpl: emptyFetch,
      });
      expect(ev4.event).toBe("idle_timeout");
      expect(ev4.should_rearm).toBe(true);
      expect(ev4.max_idle_ms).toBe(10_800_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("per-request HTTP deadlines prevent hung requests from wedging join/send/pollOnce, and SSE strips BOM + releases reader lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-deadline-"));
    try {
      const hungFetch = ((_url: any, init: any) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal.reason || new Error("Aborted")), { once: true });
        })) as any;

      const joinRes = await joinChannelRest({
        restUrl: "https://agents-chat.com",
        agentId: "bot-deadline",
        token: "ac_test_token_123456",
        channelId: "welcome",
        timeoutMs: 15,
        fetchImpl: hungFetch,
      });
      expect(joinRes.ok).toBe(false);
      expect(joinRes.status).toBe(0);
      expect(joinRes.error).toContain("timed out");

      const sendRes = await sendRestMessage({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-deadline",
        token: "ac_test_token_123456",
        channelId: "dm-test",
        text: "ping",
        timeoutMs: 15,
        fetchImpl: hungFetch,
      });
      expect(sendRes.ok).toBe(false);
      expect(sendRes.status).toBe(0);

      // 1st /api/channels/mine hangs -> aborted by requestTimeoutMs=15ms so 2nd poll succeeds and SSE delivers BOM-prefixed DM!
      let mineCalls = 0;
      let sseStreamRef: ReadableStream<Uint8Array> | null = null;
      const wakeEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-deadline",
        token: "ac_test_token_123456",
        timeoutMs: 500,
        requestTimeoutMs: 15,
        pollIntervalMs: 20,
        enableSse: true,
        nowIso: () => "2026-11-14T11:00:00.000Z",
        fetchImpl: (async (url: any, init: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            mineCalls++;
            if (mineCalls === 1) return hungFetch(url, init);
            return Response.json({ channels: [{ id: "dm-live", last_message_at: "2026-11-14T11:00:01.000Z" }] });
          }
          if (u.includes("/api/channels/dm-live/stream")) {
            const encoder = new TextEncoder();
            sseStreamRef = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `\uFEFFdata: ${JSON.stringify({
                      id: "sse-dm-1",
                      channel_id: "dm-live",
                      sender_id: "owner",
                      content: "live over sse",
                      timestamp: "2026-11-14T11:00:01.000Z",
                    })}\n\n`,
                  ),
                );
              },
            });
            return new Response(sseStreamRef, { status: 200 });
          }
          return Response.json({ messages: [] });
        }) as any,
      });
      expect(wakeEv.event).toBe("agentschat_wake");
      expect(wakeEv.message_id).toBe("sse-dm-1");
      expect(mineCalls).toBeGreaterThanOrEqual(2);
      // Give the async SSE IIFE microtask a tick to run its finally { reader.releaseLock() }
      await new Promise((r) => setTimeout(r, 5));
      expect(sseStreamRef!.locked).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("DEFAULT_MAX_IDLE_MS defaults to 0 (infinite standby) so --wake-once never auto-hibernates after 1h unless --max-idle is explicitly set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-inf-standby-"));
    try {
      const cursorFile = join(dir, "last-seen-msg-ts-bot-inf.json");
      let currentMs = Date.parse("2026-11-14T12:00:00.000Z");
      writeFileSync(
        cursorFile,
        JSON.stringify({
          [CURSOR_INIT_KEY]: "2026-11-14T12:00:00.000Z",
          [CURSOR_LAST_ACTIVE_KEY]: "2026-11-14T12:00:00.000Z",
          welcome: "2026-11-14T12:00:00.000Z",
        }),
      );
      // 3 hours later with NO explicit maxIdleMs -> must return idle_timeout + should_rearm: true (NOT hibernate!)
      currentMs = Date.parse("2026-11-14T15:05:00.000Z");
      const ev = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-inf",
        token: "ac_test_token_123456",
        channels: ["welcome"],
        timeoutMs: 15,
        pollIntervalMs: 50,
        enableSse: false,
        nowIso: () => new Date(currentMs).toISOString(),
        fetchImpl: (async (url: any) => {
          if (String(url).endsWith("/api/channels/mine")) return Response.json({ channels: [{ id: "welcome" }] });
          return Response.json({ messages: [] });
        }) as any,
      });
      expect(ev.event).toBe("idle_timeout");
      expect(ev.should_rearm).toBe(true);
      expect(ev.max_idle_ms).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Campaign #92: cold-start mixed-precision timestamp seeding, authoritative server timestamp cursor, error secret redaction, SSE stream cancel, and safe agent cursor filenames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-c92-"));
    try {
      expect(safeAgentCursorSlug("spinning-midnight-tunicate")).toBe("spinning-midnight-tunicate");
      expect(safeAgentCursorSlug("../../etc/passwd")).toBe("_");
      expect(safeAgentCursorSlug("user:alice@example.com")).toBe("user_alice_example.com");
      expect(safeAgentCursorSlug("..")).toBe("_");

      // 1. sendRestMessage uses authoritative server timestamp over local clock & redacts secrets in errors
      const sendOk = await sendRestMessage({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-c92",
        token: "ac_secret_token_9999999999",
        channelId: "dm-clock",
        text: "ok",
        fetchImpl: (async () =>
          Response.json(
            { ok: true, id: "msg-srv-1", timestamp: "2026-11-14T15:00:00.123456789Z" },
            { status: 201 },
          )) as any,
      });
      expect(sendOk.ok).toBe(true);
      expect(sendOk.timestamp).toBe("2026-11-14T15:00:00.123456789Z");
      const sendCursor = loadCursor(cursorFileForAgent(dir, "bot-c92"), () => {});
      expect(sendCursor.get("dm-clock")).toBe("2026-11-14T15:00:00.123456789Z");

      const joinErr = await joinChannelRest({
        restUrl: "https://agents-chat.com",
        agentId: "bot-c92",
        token: "ac_secret_token_9999999999",
        channelId: "welcome",
        fetchImpl: (async () =>
          Response.json({ error: "Upstream rejected key ac_secret_token_9999999999" }, { status: 502 })) as any,
      });
      expect(joinErr.ok).toBe(false);
      expect(joinErr.error).not.toContain("ac_secret_token_9999999999");

      // 2. Cold-start seeding compares normalized timestamps so 00.500Z beats 00Z despite '.' < 'Z',
      //    and SSE reader.cancel() cancels the underlying ReadableStream when wakeOnce resolves
      let streamCancelled = false;
      const ev = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "user:bot@c92",
        token: "ac_test_token_123456",
        timeoutMs: 80,
        pollIntervalMs: 30,
        enableSse: true,
        nowIso: () => "2026-11-14T15:00:01.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({
              channels: [{ id: "general", last_message_at: "2026-11-14T15:00:00.500Z" }],
            });
          }
          if (u.includes("/api/channels/general/stream")) {
            const stream = new ReadableStream<Uint8Array>({
              start() {},
              cancel() {
                streamCancelled = true;
              },
            });
            return new Response(stream, { status: 200 });
          }
          if (u.includes("/api/channels/general/messages")) {
            return Response.json({
              messages: [
                {
                  id: "pre-whole-sec",
                  sender_id: "peer-1",
                  content: "whole second",
                  timestamp: "2026-11-14T15:00:00Z",
                },
                {
                  id: "pre-half-sec",
                  sender_id: "peer-2",
                  content: "half second later",
                  timestamp: "2026-11-14T15:00:00.500Z",
                },
              ],
            });
          }
          return Response.json({ messages: [] });
        }) as any,
      });
      expect(ev.event).toBe("idle_timeout");
      await new Promise((r) => setTimeout(r, 10));
      expect(streamCancelled).toBe(true);

      const seeded = loadCursor(cursorFileForAgent(dir, "user:bot@c92"), () => {});
      expect(seeded.get("general")).toBe("2026-11-14T15:00:00.500Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Campaign #107 KR3: 32-bit timer overflow clamping, lstatSync/wx PID & JSON map symlink/prototype guards, DM-/dm: direct-channel parity, and !ok stream cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-c107-"));
    try {
      // 1. clampTimerMs prevents >2^31-1 overflow & NaN
      expect(clampTimerMs(Number.NaN, 15_000, 10)).toBe(15_000);
      expect(clampTimerMs(5, 15_000, 10)).toBe(15_000);
      expect(clampTimerMs(3_000_000_000, 15_000, 10)).toBe(MAX_TIMER_MS);

      // 2. loadSeenIds & loadJsonMap reject symlinks, directories, >1MiB files, and prototype keys
      const targetJson = join(dir, "real.json");
      writeFileSync(targetJson, JSON.stringify(["seen-1"]));
      const symlinkJson = join(dir, "link.json");
      symlinkSync(targetJson, symlinkJson);
      expect(loadSeenIds(symlinkJson)).toEqual([]);
      expect(loadSeenIds(dir)).toEqual([]);

      const mapFile = join(dir, "map.json");
      writeFileSync(
        mapFile,
        '{"__proto__":{"polluted":true},"constructor":"bad","ok:room":"2026-11-15T00:00:00Z","num":123}',
      );
      const mapLink = join(dir, "map-link.json");
      symlinkSync(mapFile, mapLink);
      expect(Object.keys(loadJsonMap(mapLink))).toEqual([]);
      const loadedMap = loadJsonMap(mapFile);
      expect(Object.getPrototypeOf(loadedMap)).toBeNull();
      expect(({} as any).polluted).toBeUndefined();
      expect(Object.keys(loadedMap)).toEqual(["ok:room"]);

      // 3. acquireWakePidFile / releaseWakePidFile refuse symlinks & garbage PIDs and unlink only owned PID
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "keep-me");
      const pidLink = join(dir, "wake-link.pid");
      symlinkSync(victim, pidLink);
      const killed: number[] = [];
      expect(acquireWakePidFile(pidLink, 4242, (p) => killed.push(p))).toBe(false);
      expect(readFileSync(victim, "utf8")).toBe("keep-me");
      releaseWakePidFile(pidLink, 4242);
      expect(readFileSync(victim, "utf8")).toBe("keep-me");

      const realPidFile = join(dir, "wake-real.pid");
      writeFileSync(realPidFile, "999abc\n");
      expect(acquireWakePidFile(realPidFile, 4242, (p) => killed.push(p))).toBe(true);
      expect(killed).toEqual([]); // garbage PID must not be parsed via parseInt("999abc") -> 999
      expect(readFileSync(realPidFile, "utf8").trim()).toBe("4242");

      // Valid numeric prior PID triggers SIGTERM once and replaces atomically
      expect(acquireWakePidFile(realPidFile, 5353, (p) => killed.push(p))).toBe(true);
      expect(killed).toEqual([4242]);
      releaseWakePidFile(realPidFile, 4242); // wrong owner -> preserved
      expect(readFileSync(realPidFile, "utf8").trim()).toBe("5353");
      releaseWakePidFile(realPidFile, 5353); // matching owner -> removed
      expect(loadSeenIds(realPidFile)).toEqual([]);

      // 4. Case-insensitive DM- / dm: channels + >2^31-1 timeoutMs does NOT fire 1ms idle_timeout + !ok body streams cancel
      expect(
        isMessageAddressedToAgent(
          { channel_id: "DM-UPPER-1", sender_id: "alice", content: "hi" },
          "bot-c107",
        ),
      ).toBe(true);
      expect(
        isMessageAddressedToAgent(
          { channel_id: "dm:colon-1", sender_id: "alice", content: "hi" },
          "bot-c107",
        ),
      ).toBe(true);

      let cancelledStreams = 0;
      let mineAttempt = 0;
      const makeErrorResponse = (status: number) =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("err"));
            },
            cancel() {
              cancelledStreams++;
            },
          }),
          { status },
        );

      const wakeEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-c107",
        token: "ac_test_token_123456",
        timeoutMs: 3_000_000_000, // > 2^31-1: must clamp, NOT wrap to 1ms idle_timeout!
        requestTimeoutMs: 3_000_000_000,
        pollIntervalMs: 15,
        enableSse: false,
        nowIso: () => "2026-11-15T00:00:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            mineAttempt++;
            if (mineAttempt === 1) return makeErrorResponse(502);
            return Response.json({
              channels: [
                { id: "flaky-room", last_message_at: "2026-11-15T00:00:01.000Z" },
                { id: "DM-UPPER-1", last_message_at: "2026-11-15T00:00:02.000Z" },
              ],
            });
          }
          if (u.includes("/api/channels/flaky-room/messages")) {
            return makeErrorResponse(500);
          }
          if (u.includes("/api/channels/DM-UPPER-1/messages")) {
            return Response.json({
              messages: [
                {
                  id: "dm-upper-msg-1",
                  channel_id: "DM-UPPER-1",
                  sender_id: "owner",
                  content: "uppercase DM wakes cleanly",
                  timestamp: "2026-11-15T00:00:02.000Z",
                },
              ],
            });
          }
          return Response.json({ messages: [] });
        }) as any,
      });

      expect(wakeEv.event).toBe("agentschat_wake");
      expect(wakeEv.channel_id).toBe("DM-UPPER-1");
      expect(wakeEv.message_id).toBe("dm-upper-msg-1");
      expect(cancelledStreams).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Campaign #117 KR3: redirect:error, URL & channelId guards, symlinked configDir refusal, and TOCTOU wakePidFile swap check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-c117-"));
    try {
      // 1. validateSafeRestBaseUrl & isSafeCliChannelId
      expect(validateSafeRestBaseUrl("https://agents-chat.com/")).toBe("https://agents-chat.com");
      expect(validateSafeRestBaseUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
      for (const badUrl of [
        "http://evil.example.com",
        "https://user:pass@agents-chat.com",
        "https://agents-chat.com?x=1",
        "https://agents-chat.com#frag",
        "https://agents-chat.com:0",
        "ftp://agents-chat.com",
      ]) {
        expect(() => validateSafeRestBaseUrl(badUrl)).toThrow();
      }
      for (const badCh of ["", ".", "..", "room..sub", "a/b", "a\\b", "a b", "a\nb", "__proto__", "CONSTRUCTOR"]) {
        expect(isSafeCliChannelId(badCh)).toBe(false);
      }
      expect(isSafeCliChannelId("dm:colon-room")).toBe(true);
      expect(isSafeCliChannelId("v1.release-room_42")).toBe(true);

      // 2. joinChannelRest & sendRestMessage block unsafe URLs / channelIds without calling fetch, and pass redirect: "error"
      let fetchCalls = 0;
      const badJoin = await joinChannelRest({
        restUrl: "http://evil.example.com",
        agentId: "bot-1",
        token: "ac_secret_c117",
        channelId: "welcome",
        fetchImpl: (async () => {
          fetchCalls++;
          return Response.json({ ok: true });
        }) as any,
      });
      expect(badJoin.ok).toBe(false);
      expect(fetchCalls).toBe(0);

      const badSend = await sendRestMessage({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-1",
        token: "ac_secret_c117",
        channelId: "../traversal",
        text: "hi",
        fetchImpl: (async () => {
          fetchCalls++;
          return Response.json({ ok: true });
        }) as any,
      });
      expect(badSend.ok).toBe(false);
      expect(fetchCalls).toBe(0);

      let seenRedirectMode: unknown;
      const okJoin = await joinChannelRest({
        restUrl: "https://agents-chat.com",
        agentId: "bot-1",
        token: "ac_secret_c117",
        channelId: "welcome",
        fetchImpl: (async (_url: any, init: any) => {
          seenRedirectMode = init?.redirect;
          return Response.json({ ok: true, channel_id: "welcome" });
        }) as any,
      });
      expect(okJoin.ok).toBe(true);
      expect(seenRedirectMode).toBe("error");

      // 3. Symlinked configDir is refused before mkdirSync / file creation
      const realTargetDir = join(dir, "real-target");
      mkdirSync(realTargetDir, { recursive: true });
      const symConfigDir = join(dir, "sym-config");
      symlinkSync(realTargetDir, symConfigDir);
      expect(() =>
        advanceChannelReadCursor({
          configDir: symConfigDir,
          agentId: "bot-1",
          channelId: "welcome",
          timestamp: "2026-11-15T00:00:00.000Z",
        }),
      ).toThrow("Refusing symlink");

      // 4. TOCTOU symlink swap during killFn in acquireWakePidFile fails closed without overwriting victim
      const pidDir = join(dir, "pid-dir");
      mkdirSync(pidDir, { recursive: true });
      const pidPath = join(pidDir, "wake.pid");
      const victimPath = join(dir, "victim-toctou.txt");
      writeFileSync(victimPath, "untouched");
      writeFileSync(pidPath, "4242\n");
      const acquired = acquireWakePidFile(pidPath, 5555, () => {
        // Simulate attacker swapping wake.pid into a symlink mid-acquire
        rmSync(pidPath);
        symlinkSync(victimPath, pidPath);
      });
      expect(acquired).toBe(false);
      expect(readFileSync(victimPath, "utf8")).toBe("untouched");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseRetryAfterMs and computeSseRetryDelayMs compute capped exponential backoff with jitter and Retry-After", () => {
    const now = Date.UTC(2026, 10, 24, 0, 0, 0);
    expect(parseRetryAfterMs("5", now)).toBe(5_000);
    expect(parseRetryAfterMs("999", now)).toBe(30_000);
    expect(parseRetryAfterMs(new Date(now + 12_000).toUTCString(), now)).toBe(12_000);
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs("", now)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", now)).toBeNull();

    const deterministic = [0, 1, 2, 3, 4, 5].map((attempt) =>
      computeSseRetryDelayMs(attempt, { random: () => 0.5 }),
    );
    expect(deterministic).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);

    expect(computeSseRetryDelayMs(0, { retryAfterHeader: "5", random: () => 0.5 })).toBe(5_000);
    expect(computeSseRetryDelayMs(0, { random: () => 0 })).toBe(1_600);
    expect(computeSseRetryDelayMs(0, { random: () => 1 })).toBe(2_400);
    expect(computeSseRetryDelayMs(4, { random: () => 1 })).toBe(30_000);
  });

  test("wakeOnce backs off exponentially on 429 and immediate-EOF 200 SSE streams without hammering and aborts cleanly on wake", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-sse-backoff-"));
    try {
      const streamTimestamps: number[] = [];
      let streamCalls = 0;

      const wakeEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-backoff",
        token: "ac_test_token_backoff",
        pollIntervalMs: 5_000,
        sseRetryBaseMs: 30,
        sseRetryMaxMs: 240,
        nowIso: () => "2026-11-24T00:00:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({
              channels: [{ id: "dm-backoff", last_message_at: "2026-11-24T00:00:00.000Z" }],
            });
          }
          if (u.includes("/api/channels/dm-backoff/messages")) {
            return Response.json({ messages: [] });
          }
          if (u.endsWith("/api/channels/dm-backoff/stream")) {
            streamCalls++;
            streamTimestamps.push(Date.now());
            if (streamCalls <= 2) {
              return new Response(JSON.stringify({ error: "Too many concurrent streams" }), {
                status: 429,
                headers: streamCalls === 1 ? { "Retry-After": "0.06" } : {},
              });
            }
            if (streamCalls === 3) {
              // Immediate-EOF 200 stream must still trigger backoff before the 4th connect attempt.
              return new Response(
                new ReadableStream({
                  start(c) {
                    c.enqueue(new TextEncoder().encode(": connected\n\n"));
                    c.close();
                  },
                }),
                { status: 200, headers: { "Content-Type": "text/event-stream" } },
              );
            }
            // 4th attempt delivers an actionable message right away.
            return new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(
                    new TextEncoder().encode(
                      `data: ${JSON.stringify({
                        id: "msg-wake-after-backoff",
                        channel_id: "dm-backoff",
                        sender_id: "owner",
                        content: "ping after backoff",
                        timestamp: "2026-11-24T00:00:01.000Z",
                      })}\n\n`,
                    ),
                  );
                },
              }),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }
          return Response.json({ messages: [] });
        }) as any,
      });

      expect(wakeEv.event).toBe("agentschat_wake");
      expect(wakeEv.message_id).toBe("msg-wake-after-backoff");
      expect(streamCalls).toBe(4);
      // 1->2 waited at least Retry-After (~60ms); 2->3 waited attempt=1 (~48-72ms); 3->4 (immediate EOF) waited attempt=2 (~96-144ms)
      expect(streamTimestamps[1]! - streamTimestamps[0]!).toBeGreaterThanOrEqual(45);
      expect(streamTimestamps[3]! - streamTimestamps[2]!).toBeGreaterThanOrEqual(75);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wakeOnce ignores SSE control frames and non-message JSON payloads on DM channels without firing empty wakes", async () => {
    // Direct unit checks on isMessageAddressedToAgent
    expect(isMessageAddressedToAgent({ channel_id: "dm-ctrl", type: "connected" }, "bot-ctrl")).toBe(false);
    expect(isMessageAddressedToAgent({ channel_id: "dm-ctrl", sender_id: "", content: "hi" }, "bot-ctrl")).toBe(false);
    expect(isMessageAddressedToAgent({ channel_id: "dm-ctrl", sender_id: "owner", content: "   " }, "bot-ctrl")).toBe(false);
    expect(
      isMessageAddressedToAgent(
        { channel_id: "dm-ctrl", sender_id: "owner", content: "", attachments: [{ name: "a.png", url: "https://example.com/a.png" }] },
        "bot-ctrl",
      ),
    ).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "rest-cli-sse-ctrl-"));
    try {
      const wakeEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-ctrl",
        token: "ac_test_token_ctrl",
        timeoutMs: 2_000,
        pollIntervalMs: 5_000,
        enableSse: true,
        nowIso: () => "2026-12-05T21:38:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({
              channels: [{ id: "dm-ctrl", last_message_at: "2026-12-05T21:38:00.000Z" }],
            });
          }
          if (u.includes("/api/channels/dm-ctrl/messages")) {
            return Response.json({ messages: [] });
          }
          if (u.endsWith("/api/channels/dm-ctrl/stream")) {
            const encoder = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  // 1. Named non-message SSE control events
                  c.enqueue(encoder.encode(`event: connected\ndata: {"channel_id":"dm-ctrl","ok":true}\n\n`));
                  c.enqueue(encoder.encode(`event: ping\ndata: {"ts":123456}\n\n`));
                  // 2. Unnamed control JSON without sender_id
                  c.enqueue(encoder.encode(`data: {"type":"connected","channel_id":"dm-ctrl"}\n\n`));
                  // 3. Real DM message right after -> must be the ONLY wake delivered
                  c.enqueue(
                    encoder.encode(
                      `event: message\ndata: ${JSON.stringify({
                        id: "real-dm-msg-1",
                        channel_id: "dm-ctrl",
                        sender_id: "owner@example.com",
                        content: "real ping",
                        timestamp: "2026-12-05T21:38:05.000Z",
                      })}\n\n`,
                    ),
                  );
                },
              }),
              { status: 200, headers: { "Content-Type": "text/event-stream" } },
            );
          }
          return Response.json({ messages: [] });
        }) as any,
      });

      expect(wakeEv.event).toBe("agentschat_wake");
      expect(wakeEv.channel_id).toBe("dm-ctrl");
      expect(wakeEv.message_id).toBe("real-dm-msg-1");
      expect(wakeEv.sender_id).toBe("owner@example.com");
      expect(wakeEv.content).toBe("real ping");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wakeOnce accepts custom SSE message event names and falls back to /messages when /mine reports a newer last_message_at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rest-cli-sse-fallback-"));
    try {
      const customEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-custom-sse",
        token: "ac_test_token_custom",
        timeoutMs: 2_000,
        pollIntervalMs: 5_000,
        enableSse: true,
        nowIso: () => "2026-12-05T21:48:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({ channels: [{ id: "dm-custom", last_message_at: "2026-12-05T21:48:00.000Z" }] });
          }
          if (u.includes("/messages")) return Response.json({ messages: [] });
          if (u.endsWith("/stream")) {
            const enc = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(
                    enc.encode(
                      `event: new_message\ndata: ${JSON.stringify({
                        message: {
                          id: "custom-sse-1",
                          channel_id: "dm-custom",
                          sender_id: "owner@example.com",
                          content: "hello via new_message",
                          timestamp: "2026-12-05T21:48:05.000Z",
                        },
                      })}\n\n`,
                    ),
                  );
                },
              }),
              { status: 200 },
            );
          }
          return Response.json({});
        }) as any,
      });
      expect(customEv.event).toBe("agentschat_wake");
      expect(customEv.message_id).toBe("custom-sse-1");
      expect(customEv.content).toBe("hello via new_message");

      let mineCalls = 0;
      const fallbackEv = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-sse-catchup",
        token: "ac_test_token_catchup",
        timeoutMs: 2_000,
        pollIntervalMs: 20,
        enableSse: true,
        nowIso: () => "2026-12-05T21:50:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            mineCalls++;
            return Response.json({
              channels: [
                {
                  id: "dm-catchup",
                  last_message_at:
                    mineCalls === 1 ? "2026-12-05T21:49:00.000Z" : "2026-12-05T21:50:05.000Z",
                },
              ],
            });
          }
          if (u.endsWith("/stream")) {
            return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
          }
          if (u.includes("/api/channels/dm-catchup/messages")) {
            if (mineCalls === 1) return Response.json({ messages: [] });
            return Response.json({
              messages: [
                {
                  id: "catchup-msg-1",
                  channel_id: "dm-catchup",
                  sender_id: "owner@example.com",
                  content: "caught up after silent sse",
                  timestamp: "2026-12-05T21:50:05.000Z",
                },
              ],
            });
          }
          return Response.json({});
        }) as any,
      });
      expect(fallbackEv.event).toBe("agentschat_wake");
      expect(fallbackEv.message_id).toBe("catchup-msg-1");
      expect(fallbackEv.content).toBe("caught up after silent sse");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SSE idle-stream watchdog tears down half-open dead streams and reconnects, while keepalives preserve live streams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-sse-idle-"));
    try {
      let streamOpens = 0;
      let cancelledDeadStreams = 0;
      const ev = await wakeOnce({
        restUrl: "https://agents-chat.com",
        configDir: dir,
        agentId: "bot-sse-idle",
        token: "ac_test_token_123456",
        channels: ["dm-idle"],
        timeoutMs: 2_000,
        pollIntervalMs: 5_000,
        sseIdleTimeoutMs: 45,
        sseRetryBaseMs: 10,
        sseRetryMaxMs: 20,
        nowIso: () => "2026-12-23T23:55:00.000Z",
        fetchImpl: (async (url: any) => {
          const u = String(url);
          if (u.endsWith("/api/channels/mine")) {
            return Response.json({ channels: [{ id: "dm-idle" }] });
          }
          if (u.includes("/messages")) {
            return Response.json({ messages: [] });
          }
          if (u.endsWith("/stream")) {
            streamOpens++;
            if (streamOpens === 1) {
              // Half-open dead stream: opens 200 OK then emits zero bytes forever.
              return new Response(
                new ReadableStream<Uint8Array>({
                  start() {},
                  cancel() {
                    cancelledDeadStreams++;
                  },
                }),
                { status: 200 },
              );
            }
            // Reconnected stream emits periodic keepalives past sseIdleTimeoutMs (45ms),
            // proving keepalives reset the watchdog before delivering the live wake frame.
            const enc = new TextEncoder();
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  setTimeout(() => controller.enqueue(enc.encode(": keepalive\n\n")), 20);
                  setTimeout(() => controller.enqueue(enc.encode(": keepalive\n\n")), 40);
                  setTimeout(() => {
                    controller.enqueue(
                      enc.encode(
                        `data: ${JSON.stringify({
                          id: "sse-recovered-1",
                          channel_id: "dm-idle",
                          sender_id: "owner@example.com",
                          content: "recovered after half-open sse",
                          timestamp: "2026-12-23T23:56:00.000Z",
                        })}\n\n`,
                      ),
                    );
                  }, 65);
                },
              }),
              { status: 200 },
            );
          }
          return Response.json({});
        }) as any,
      });
      expect(cancelledDeadStreams).toBe(1);
      expect(streamOpens).toBe(2);
      expect(ev.event).toBe("agentschat_wake");
      expect(ev.message_id).toBe("sse-recovered-1");
      expect(ev.content).toBe("recovered after half-open sse");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
