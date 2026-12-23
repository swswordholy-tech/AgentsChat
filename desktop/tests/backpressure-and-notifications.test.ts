import { describe, expect, test } from "bun:test";
import {
  buildLocalDesktopNotification,
  scrubNotificationText,
} from "../src/notification-policy.js";
import {
  CLOSE_WEDGED_LINK,
  WsBackpressureFuse,
  type BackpressureSocketLike,
  type BackpressureSseLike,
} from "../src/ws-backpressure.js";

function makeSocket(initialBuffered = 0) {
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  let terminated = false;
  const ws: BackpressureSocketLike & {
    readyState: number;
    bufferedAmount: number;
  } = {
    readyState: 1,
    bufferedAmount: initialBuffered,
    send(data: string) {
      sent.push(data);
    },
    close(code?: number, reason?: string) {
      closed.push({ code, reason });
      ws.readyState = 3;
    },
    terminate() {
      terminated = true;
      ws.readyState = 3;
    },
  };
  return { ws, sent, closed, isTerminated: () => terminated };
}

describe("WsBackpressureFuse (Orca 4429 wedged link M10)", () => {
  test("delivers normally below soft watermark and recovers when transient soft backpressure drains", () => {
    let now = 1_000_000;
    const fuse = new WsBackpressureFuse({
      softWatermarkBytes: 1024,
      hardWatermarkBytes: 8192,
      wedgedTimeoutMs: 5_000,
      nowMs: () => now,
    });
    const { ws, sent, closed } = makeSocket(0);

    expect(fuse.sendOrFuse(ws, "m1")).toBe("sent");
    // Transient burst crosses soft watermark for 3s (< 5s timeout), then drains
    ws.bufferedAmount = 2048;
    expect(fuse.sendOrFuse(ws, "m2")).toBe("sent");
    now += 3_000;
    expect(fuse.sendOrFuse(ws, "m3")).toBe("sent");
    ws.bufferedAmount = 0;
    now += 10_000;
    expect(fuse.sendOrFuse(ws, "m4")).toBe("sent");
    expect(closed).toHaveLength(0);
    expect(sent).toEqual(["m1", "m2", "m3", "m4"]);
  });

  test("closes ONLY the wedged peer with 4429 on hard watermark or sustained soft backpressure", () => {
    let now = 2_000_000;
    const events: Array<{ bytes: number; reason: string }> = [];
    const fuse = new WsBackpressureFuse({
      softWatermarkBytes: 1024,
      hardWatermarkBytes: 4096,
      wedgedTimeoutMs: 5_000,
      nowMs: () => now,
      onWedgedClose: (bytes, reason) => events.push({ bytes, reason }),
    });

    const healthy = makeSocket(0);
    const softWedged = makeSocket(2048);
    const hardWedged = makeSocket(4096);

    // Hard watermark triggers immediate 4429 close without sending
    expect(fuse.sendOrFuse(hardWedged.ws, "drop-hard")).toBe("wedged_closed");
    expect(hardWedged.sent).toHaveLength(0);
    expect(hardWedged.closed).toEqual([{ code: CLOSE_WEDGED_LINK, reason: "wedged client link" }]);

    // Soft watermark stays alive until wedgedTimeoutMs elapses, then closes 4429
    expect(fuse.sendOrFuse(softWedged.ws, "soft-1")).toBe("sent");
    now += 5_000;
    expect(fuse.sendOrFuse(softWedged.ws, "soft-drop")).toBe("wedged_closed");
    expect(softWedged.closed).toEqual([{ code: CLOSE_WEDGED_LINK, reason: "wedged client link" }]);

    // Healthy sibling peer is completely unaffected
    expect(fuse.sendOrFuse(healthy.ws, "ok")).toBe("sent");
    expect(healthy.closed).toHaveLength(0);
    expect(events).toEqual([
      { bytes: 4096, reason: "hard_limit" },
      { bytes: 2048, reason: "sustained_soft_limit" },
    ]);
  });

  test("writeSseOrDrop drops and closes wedged SSE subscribers above maxSseBufferBytes", () => {
    const fuse = new WsBackpressureFuse({ maxSseBufferBytes: 2048 });
    const chunks: string[] = [];
    let ended = false;
    const res: BackpressureSseLike & { writableLength: number } = {
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
      end() {
        ended = true;
      },
    };

    expect(fuse.writeSseOrDrop(res, "event: message\ndata: {}\n\n")).toBe(true);
    expect(chunks).toHaveLength(1);

    res.writableLength = 4096;
    expect(fuse.writeSseOrDrop(res, "event: message\ndata: {}\n\n")).toBe(false);
    expect(ended).toBe(true);
    expect(chunks).toHaveLength(1);
  });
});

describe("Desktop Lock-Screen Notification Policy (Orca M10)", () => {
  test("suppresses non-agent messages, __typing__ pulses, and blank content", () => {
    expect(
      buildLocalDesktopNotification({
        senderType: "human",
        senderId: "u1",
        channelName: "general",
        content: "hi",
      }),
    ).toBeNull();
    expect(
      buildLocalDesktopNotification({
        senderType: "agent",
        senderId: "bot-1",
        channelName: "general",
        content: "__typing__",
      }),
    ).toBeNull();
    expect(
      buildLocalDesktopNotification({
        senderType: "agent",
        senderId: "bot-1",
        channelName: "general",
        content: "   \n\t  ",
      }),
    ).toBeNull();
  });

  test("scrubs API tokens, Bearer headers, PEM keys, and Bidi/control characters from OS notifications", () => {
    const notif = buildLocalDesktopNotification({
      senderType: "agent",
      senderName: "Bot\u202eEvil",
      senderId: "bot-1",
      channelName: "ops\nroom",
      content: "Deploy key ac_secret_token_12345 and Bearer eyJhbGciOiJIUzI1NiJ9 and ghp_1234567890abcd done!",
    });
    expect(notif).not.toBeNull();
    expect(notif?.redacted).toBe(false);
    expect(notif?.title).toBe("Bot Evil · #ops room (Local)");
    expect(notif?.body).not.toContain("ac_secret_token_12345");
    expect(notif?.body).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(notif?.body).not.toContain("ghp_1234567890abcd");
    expect(notif?.body).toContain("[redacted]");
    expect(scrubNotificationText("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBe(
      "[redacted]",
    );
  });

  test("redacted privacy mode hides sender and message body on lock screens", () => {
    const notif = buildLocalDesktopNotification({
      senderType: "agent",
      senderName: "SecretAgent",
      senderId: "bot-1",
      channelName: "finance",
      content: "Q4 revenue is $42M",
      env: { AGENTSCHAT_REDACT_NOTIFICATIONS: "1" },
    });
    expect(notif).toEqual({
      title: "AgentsChat · #finance (Local)",
      body: "New agent message",
      redacted: true,
    });
  });
});
