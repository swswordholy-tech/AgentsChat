import { afterEach, describe, expect, test } from "bun:test";
import WebSocket from "ws";
import { makeUpgradeToken } from "../../connector/auth.ts";
import { DeliveryLedger, HelloFenceTracker } from "../../connector/delivery-ledger.ts";
import { startConnector, type AgentsChatHooks } from "../../connector/server.ts";
import type { Identity } from "../../connector/identities.ts";

const botA: Identity = {
  botId: "agent-a",
  agentId: "agent-a",
  token: "ac_a",
  gatewayId: "gw-a",
  secret: "secret-a-0123456789",
};
const botB: Identity = {
  botId: "agent-b",
  agentId: "agent-b",
  token: "ac_b",
  gatewayId: "gw-b",
  secret: "secret-b-0123456789",
};

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

const settle = (ms = 35) => new Promise((r) => setTimeout(r, ms));

function setupServer(identities: Identity[] = [botA, botB], extra: Partial<AgentsChatHooks> = {}) {
  const sends: Array<{ botId: string; chatId: string; content: string }> = [];
  const secrets: Record<string, string[]> = {};
  for (const id of identities) (secrets[id.gatewayId] ??= []).push(id.secret);
  const server = startConnector({
    port: 0,
    identities,
    secrets,
    agentschat: {
      async sendMessage(botId: string, chatId: string, content: string) {
        sends.push({ botId, chatId, content });
        return { id: `sent-${sends.length}` };
      },
      async getChatInfo(botId: string) {
        return { name: botId, type: "group" };
      },
      ...extra,
    } satisfies AgentsChatHooks,
  });
  cleanup.push(() => server.stop());

  async function dial(id: Identity = botA) {
    await server.ready;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/relay`, {
      headers: { Authorization: `Bearer ${makeUpgradeToken(id.gatewayId, id.secret, 0)}` },
    });
    cleanup.push(() => ws.terminate());
    const frames: any[] = [];
    ws.on("message", (d) => {
      for (const line of d.toString().split("\n")) {
        if (line.trim()) frames.push(JSON.parse(line));
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    async function request(frame: any) {
      const before = frames.length;
      ws.send(JSON.stringify(frame) + "\n");
      for (let i = 0; i < 120; i++) {
        if (frames.length > before) return frames[before];
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`Timed out waiting for reply to ${JSON.stringify(frame)}`);
    }
    return {
      ws,
      frames,
      request,
      hello: (opts: { botId?: string; reconcile?: boolean; fenced?: boolean } = {}) =>
        request({
          type: "hello",
          platform: "agentschat",
          botId: opts.botId ?? id.botId,
          ...(opts.reconcile ? { reconcile: true } : {}),
          ...(opts.fenced ? { fenced: true } : {}),
        }),
    };
  }

  return { server, sends, dial };
}

describe("HelloFenceTracker & DeliveryLedger unit invariants (Orca M6)", () => {
  test("monotonic helloRev increments independently per bot and selects highest-rev socket", () => {
    const fences = new HelloFenceTracker();
    expect(fences.currentHelloRev("agent-a")).toBe(0);
    expect(fences.issueHelloRev("agent-a")).toBe(1);
    expect(fences.issueHelloRev("agent-a")).toBe(2);
    expect(fences.issueHelloRev("agent-b")).toBe(1);
    expect(fences.currentHelloRev("agent-a")).toBe(2);
    expect(fences.currentHelloRev("agent-b")).toBe(1);

    const picked = fences.pickPreferredSocket(
      [
        { name: "stale", rev: 1 },
        { name: "fresh", rev: 2 },
      ],
      (c) => c.rev,
    );
    expect(picked?.name).toBe("fresh");

    // Explicit helloRev rejects stale/invalid values with hello_required
    expect(fences.validateHelloRev("agent-a", 1, 1)).toMatchObject({
      ok: false,
      code: "hello_required",
      expectedHelloRev: 2,
    });
    expect(fences.validateHelloRev("agent-a", 0, 2)).toMatchObject({ ok: false, code: "hello_required" });
    expect(fences.validateHelloRev("agent-a", 2.5, 2)).toMatchObject({ ok: false, code: "hello_required" });
    expect(fences.validateHelloRev("agent-a", 2, 2)).toEqual({ ok: true });

    // Legacy unfenced call passes without helloRev; opt-in fenced connection rejects superseded connRev
    expect(fences.validateHelloRev("agent-a", undefined, 1, false)).toEqual({ ok: true });
    expect(fences.validateHelloRev("agent-a", undefined, 1, true)).toMatchObject({
      ok: false,
      code: "hello_required",
      expectedHelloRev: 2,
    });
  });

  test("DeliveryLedger enforces two-phase received/done, First-done-wins, cross-bot isolation & settled-first eviction", () => {
    const ledger = new DeliveryLedger(3, 1);
    const d1 = ledger.recordDispatched({
      deliveryKey: "k1",
      botId: "agent-a",
      channelId: "room",
      messageId: "m1",
      helloRev: 1,
      nowMs: 1000,
    });

    // Rejects prototype/control deliveryIds and invalid phases/outcomes
    expect(ledger.acknowledge({ deliveryId: "__proto__", botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "received" })).toMatchObject({
      accepted: false,
      code: "invalid_delivery_id",
    });
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "bogus" })).toMatchObject({
      accepted: false,
      code: "invalid_phase",
    });
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "done", outcome: "hacked" })).toMatchObject({
      accepted: false,
      code: "invalid_outcome",
    });

    // Cross-bot isolation: agent-b cannot acknowledge agent-a's delivery
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-b", connHelloRev: 1, currentHelloRev: 1, phase: "received" })).toMatchObject({
      accepted: false,
      code: "unknown_delivery",
    });

    // Phase 1: received (idempotent)
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "received", nowMs: 1100 })).toMatchObject({
      accepted: true,
      duplicate: false,
      state: "received",
    });
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "received", nowMs: 1200 })).toMatchObject({
      accepted: true,
      duplicate: true,
      state: "received",
    });

    // Phase 2: First done wins (immutable outcome)
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "done", outcome: "accepted", nowMs: 1300 })).toMatchObject({
      accepted: true,
      state: "done",
      outcome: "accepted",
    });
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "done", outcome: "rejected", nowMs: 1400 })).toMatchObject({
      accepted: false,
      code: "already_settled",
      state: "done",
      outcome: "accepted",
    });
    expect(ledger.acknowledge({ deliveryId: d1.deliveryId, botId: "agent-a", connHelloRev: 1, currentHelloRev: 1, phase: "received", nowMs: 1500 })).toMatchObject({
      accepted: false,
      code: "already_settled",
      state: "done",
      outcome: "accepted",
    });

    // Eviction prefers settled `done` entries (d1) over unsettled in-flight entries (d2, d3, d4)
    const d2 = ledger.recordDispatched({ deliveryKey: "k2", botId: "agent-a", channelId: "room", messageId: "m2", helloRev: 1 });
    const d3 = ledger.recordDispatched({ deliveryKey: "k3", botId: "agent-a", channelId: "room", messageId: "m3", helloRev: 1 });
    const d4 = ledger.recordDispatched({ deliveryKey: "k4", botId: "agent-a", channelId: "room", messageId: "m4", helloRev: 1 });
    expect(ledger.get(d1.deliveryId)).toBeUndefined();
    expect(ledger.get(d2.deliveryId)?.state).toBe("dispatched");
    expect(ledger.get(d3.deliveryId)?.state).toBe("dispatched");
    expect(ledger.get(d4.deliveryId)?.state).toBe("dispatched");
  });
});

describe("Connector E2E helloRev fencing, two-phase receipts & disconnect rollback (Orca M6)", () => {
  test("overlapping reconnect routes inbound to highest helloRev socket (not stale predecessor) and fences stale outbound", async () => {
    const { server, sends, dial } = setupServer([botA]);
    const stale = await dial(botA);
    const d1 = await stale.hello({ fenced: true });
    expect(d1.type).toBe("descriptor");
    expect(d1.helloRev).toBe(1);

    // Fresh gateway reconnects while stale half-open socket is still OPEN
    const fresh = await dial(botA);
    const d2 = await fresh.hello({ fenced: true });
    expect(d2.type).toBe("descriptor");
    expect(d2.helloRev).toBe(2);

    await server.injectAgentsChatMessage({
      id: "msg-highest-rev",
      channel_id: "welcome",
      sender_id: "human-1",
      content: "@agent-a route to newest",
    });
    await settle();

    // Highest helloRev (fresh) gets the message; stale predecessor gets zero
    expect(stale.frames.filter((f) => f.type === "inbound")).toHaveLength(0);
    const freshInbound = fresh.frames.filter((f) => f.type === "inbound");
    expect(freshInbound).toHaveLength(1);
    expect(freshInbound[0].helloRev).toBe(2);
    expect(typeof freshInbound[0].deliveryId).toBe("string");
    expect(freshInbound[0].event.message_id).toBe("msg-highest-rev");

    // Stale socket outbound (explicit helloRev: 1 OR opt-in fenced) is rejected with hello_required
    const staleOut1 = await stale.request({
      type: "outbound",
      requestId: "r-stale-explicit",
      platform: "agentschat",
      botId: "agent-a",
      helloRev: 1,
      action: { op: "send", chat_id: "welcome", content: "stale" },
    });
    expect(staleOut1.result).toMatchObject({
      success: false,
      code: "hello_required",
      expectedHelloRev: 2,
    });

    const staleOut2 = await stale.request({
      type: "outbound",
      requestId: "r-stale-fenced",
      platform: "agentschat",
      botId: "agent-a",
      action: { op: "send", chat_id: "welcome", content: "stale-implicit" },
    });
    expect(staleOut2.result).toMatchObject({
      success: false,
      code: "hello_required",
      expectedHelloRev: 2,
    });
    expect(sends).toHaveLength(0);

    // Fresh socket with helloRev: 2 succeeds
    const freshOut = await fresh.request({
      type: "outbound",
      requestId: "r-fresh",
      platform: "agentschat",
      botId: "agent-a",
      helloRev: 2,
      action: { op: "send", chat_id: "welcome", content: "from-fresh" },
    });
    expect(freshOut.result).toMatchObject({ success: true, message_id: "sent-1" });
    expect(sends).toEqual([{ botId: "agent-a", chatId: "welcome", content: "from-fresh" }]);
  });

  test("two-phase received/done receipts and reconnect unsettled reconciliation prevent blind replay", async () => {
    const { server, dial } = setupServer([botA, botB]);
    const c1 = await dial(botA);
    const d1 = await c1.hello({ reconcile: true });
    expect(d1.helloRev).toBe(1);
    expect(d1.unsettled).toEqual([]);

    const cB = await dial(botB);
    await cB.hello();

    await server.injectAgentsChatMessage({
      id: "msg-reconcile",
      channel_id: "welcome",
      sender_id: "human-1",
      content: "@agent-a please process",
    });
    await settle();

    const inbound = c1.frames.find((f) => f.type === "inbound");
    expect(inbound).toBeTruthy();
    const deliveryId: string = inbound.deliveryId;
    expect(server.getDeliveryStats()).toEqual({ total: 1, dispatched: 1, received: 0, done: 0 });

    // Cross-bot receipt attempt from botB fails closed
    const crossBotAck = await cB.request({
      type: "delivery_ack",
      deliveryId,
      phase: "received",
      helloRev: 1,
    });
    expect(crossBotAck).toMatchObject({
      type: "delivery_ack_result",
      accepted: false,
      code: "unknown_delivery",
    });

    // Phase 1: c1 acknowledges `received` before crashing
    const ack1 = await c1.request({
      type: "delivery_ack",
      deliveryId,
      phase: "received",
      helloRev: 1,
    });
    expect(ack1).toMatchObject({
      type: "delivery_ack_result",
      accepted: true,
      duplicate: false,
      phase: "received",
      state: "received",
      helloRev: 1,
    });
    expect(server.getDeliveryStats()).toEqual({ total: 1, dispatched: 0, received: 1, done: 0 });

    // Simulate gateway crash before sending `done` -> new session c2 reconnects with reconcile: true
    c1.ws.terminate();
    await settle();

    const c2 = await dial(botA);
    const d2 = await c2.hello({ reconcile: true });
    expect(d2.helloRev).toBe(2);
    expect(d2.unsettled).toHaveLength(1);
    expect(d2.unsettled[0]).toMatchObject({
      deliveryId,
      botId: "agent-a",
      channelId: "welcome",
      messageId: "msg-reconcile",
      helloRev: 1,
      state: "received",
    });

    // c2 reconciles unsettled delivery as `unknown` (never blindly replaying)
    const doneRes = await c2.request({
      type: "delivery_ack",
      deliveryId,
      phase: "done",
      outcome: "unknown",
      helloRev: 2,
    });
    expect(doneRes).toMatchObject({
      type: "delivery_ack_result",
      accepted: true,
      phase: "done",
      state: "done",
      outcome: "unknown",
      helloRev: 2,
    });
    expect(server.getDeliveryStats()).toEqual({ total: 1, dispatched: 0, received: 0, done: 1 });

    // Conflicting late `done` is rejected (First `done` wins)
    const lateDone = await c2.request({
      type: "delivery_ack",
      deliveryId,
      phase: "done",
      outcome: "accepted",
      helloRev: 2,
    });
    expect(lateDone).toMatchObject({
      type: "delivery_ack_result",
      accepted: false,
      code: "already_settled",
      outcome: "unknown",
    });

    // Subsequent reconnect sees empty unsettled list
    const c3 = await dial(botA);
    const d3 = await c3.hello({ reconcile: true });
    expect(d3.helloRev).toBe(3);
    expect(d3.unsettled).toEqual([]);
  });

  test("mid-context-fetch disconnect rolls back dedup reservation and preserves context cursor for replay", async () => {
    let releaseContext!: () => void;
    let firstFetch = true;
    const contextCalls: Array<{ sinceTs?: string; excludeId?: string }> = [];
    const contextGate = new Promise<void>((r) => {
      releaseContext = r;
    });
    let fetchStarted!: () => void;
    const started = new Promise<void>((r) => {
      fetchStarted = r;
    });

    const { server, dial } = setupServer([botA], {
      async getChannelContext(_botId, _chatId, sinceTs, excludeId) {
        contextCalls.push({ sinceTs, excludeId });
        if (firstFetch) {
          firstFetch = false;
          fetchStarted();
          await contextGate;
        }
        return [];
      },
    });
    cleanup.push(releaseContext);

    const c1 = await dial(botA);
    await c1.hello();

    const msg = {
      id: "msg-mid-fetch-drop",
      channel_id: "welcome",
      sender_id: "human-1",
      content: "@agent-a do not lose me",
      timestamp: "2026-10-01T00:00:10Z",
    };

    const inflight = server.injectAgentsChatMessage(msg);
    await started;

    // Gateway drops mid-context-fetch!
    c1.ws.terminate();
    await settle();
    releaseContext();
    await inflight;

    expect(server.getDeliveryStats().total).toBe(0);

    // Fresh gateway reconnects -> replaying the same message MUST succeed (not permanently burned!)
    const c2 = await dial(botA);
    await c2.hello();
    await server.injectAgentsChatMessage(msg);
    await settle();

    const received = c2.frames.filter((f) => f.type === "inbound");
    expect(received).toHaveLength(1);
    expect(received[0].event.message_id).toBe("msg-mid-fetch-drop");
    // Context cursor did NOT advance on the failed attempt, so replay sees sinceTs === undefined
    expect(contextCalls).toEqual([
      { sinceTs: undefined, excludeId: "msg-mid-fetch-drop" },
      { sinceTs: undefined, excludeId: "msg-mid-fetch-drop" },
    ]);
    expect(server.getDeliveryStats()).toEqual({ total: 1, dispatched: 1, received: 0, done: 0 });
  });
});
