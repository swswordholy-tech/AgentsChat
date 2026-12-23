import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  HeartbeatMonitor,
  WS_CLOSED,
  WS_CLOSING,
  WS_CONNECTING,
  WS_OPEN,
  type HeartbeatOptions,
  type WakeProbeReason,
} from "../src/heartbeat.ts";

let wallNow = 10_000_000;
let monoNow = 1_000;
const realDateNow = Date.now;

beforeEach(() => {
  wallNow = 10_000_000;
  monoNow = 1_000;
  Date.now = () => wallNow;
});

afterEach(() => {
  Date.now = realDateNow;
});

function createHarness(
  initialState: number,
  opts: {
    ping?: number;
    pong?: number;
    connect?: number;
    heartbeatOptions?: HeartbeatOptions;
  } = {},
) {
  let state = initialState;
  const calls = {
    ping: 0,
    reconnect: 0,
    probes: [] as Array<{ reason: WakeProbeReason; deadlineMs: number }>,
  };
  let throwOnPing = false;

  const monitor = new HeartbeatMonitor(
    {
      sendPing: () => {
        calls.ping++;
        if (throwOnPing) throw new Error("socket write failed");
      },
      reconnect: () => {
        calls.reconnect++;
      },
      getReadyState: () => state,
    },
    opts.ping ?? 15_000,
    opts.pong ?? 45_000,
    opts.connect ?? 30_000,
    opts.heartbeatOptions
      ? {
          monotonicNow: () => monoNow,
          onWakeProbe: (reason, deadlineMs) => {
            calls.probes.push({ reason, deadlineMs });
          },
          ...opts.heartbeatOptions,
        }
      : undefined,
  );

  return {
    monitor,
    calls,
    setState: (next: number) => {
      state = next;
    },
    setThrowOnPing: (next: boolean) => {
      throwOnPing = next;
    },
  };
}

describe("HeartbeatMonitor opt-in App Nap & wake-probe grace (Orca M4)", () => {
  test("legacy default constructor disables App Nap grace and keeps immediate pong-timeout reconnect", () => {
    const { monitor, calls } = createHarness(WS_OPEN, { ping: 15_000, pong: 45_000 });
    expect(monitor.appNapGraceMs).toBe(0);
    expect(monitor.stalledTickMs).toBe(0);
    monitor.receivedPong();

    wallNow += 120_000; // big jump, no opt-in
    monitor.tick();

    expect(calls.reconnect).toBe(1);
    expect(calls.ping).toBe(0);
    expect(monitor.isWakeProbeActive).toBe(false);
  });

  test("stalled tick past pongTimeout grants ONE wake-probe grace window; pong saves a live socket", () => {
    const { monitor, calls } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });
    expect(monitor.appNapGraceMs).toBe(10_000);
    expect(monitor.stalledTickMs).toBe(22_500);
    monitor.receivedPong();

    // App Nap stalls both wall and monotonic clocks by 90s (> pongTimeout and > stalledTickMs)
    wallNow += 90_000;
    monoNow += 90_000;
    monitor.tick();

    expect(calls.reconnect).toBe(0);
    expect(calls.ping).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(true);
    expect(calls.probes).toEqual([{ reason: "stalled_tick", deadlineMs: wallNow + 10_000 }]);

    // Server responds within grace window -> socket survives cleanly
    wallNow += 2_000;
    monoNow += 2_000;
    monitor.receivedPong();
    expect(monitor.isWakeProbeActive).toBe(false);

    wallNow += 15_000;
    monoNow += 15_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);
    expect(calls.ping).toBe(2);
  });

  test("dead half-open socket after App Nap reconnects once grace expires and never renews grace repeatedly", () => {
    const { monitor, calls } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });
    monitor.receivedPong();

    // Stall #1 arms single-shot wake probe
    wallNow += 60_000;
    monoNow += 60_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);
    expect(calls.ping).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(true);

    // Mid-grace tick sends another ping without extending deadline
    wallNow += 5_000;
    monoNow += 5_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);
    expect(calls.ping).toBe(2);
    expect(calls.probes.length).toBe(1);

    // Even if another massive stall occurs right after, deadline expired -> immediate reconnect (no infinite grace)
    wallNow += 60_000;
    monoNow += 60_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(false);
    expect(calls.probes.length).toBe(1);
  });

  test("genuine dead peer with healthy unstalled ticks reconnects immediately with zero extra grace delay", () => {
    const { monitor, calls } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });
    monitor.receivedPong();

    // Normal 15s ticks without any pong
    for (let i = 0; i < 3; i++) {
      wallNow += 15_000;
      monoNow += 15_000;
      monitor.tick();
      expect(calls.reconnect).toBe(0);
    }
    expect(calls.ping).toBe(3);

    // 4th tick at 60s > 45s pongTimeout, wallDelta = 15s < 22.5s stalledTickMs -> immediate reconnect
    wallNow += 15_000;
    monoNow += 15_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);
    expect(calls.probes.length).toBe(0);
    expect(monitor.isWakeProbeActive).toBe(false);
  });

  test("wall-vs-monotonic lid-sleep clock jump tightens liveness probe even if elapsed <= pongTimeout", () => {
    const { monitor, calls } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });
    monitor.receivedPong();

    // Lid closed for 30s: Date.now() advanced 30s while monotonic clock paused (+50ms).
    wallNow += 30_000;
    monoNow += 50;
    monitor.tick();

    expect(calls.reconnect).toBe(0);
    expect(calls.ping).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(true);
    expect(calls.probes).toEqual([{ reason: "clock_jump", deadlineMs: wallNow + 10_000 }]);

    // No pong within 10s wake grace -> detects dead NAT socket in 10s rather than waiting full pongTimeout
    wallNow += 10_000;
    monoNow += 10_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(false);
  });

  test("notifySystemWake() arms a single bounded probe on OPEN, ignores repeats, and reconnects CLOSED sockets", () => {
    const { monitor, calls, setState } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 8_000 },
    });
    monitor.receivedPong();

    expect(monitor.notifySystemWake()).toBe(true);
    expect(calls.ping).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(true);
    expect(calls.probes).toEqual([{ reason: "system_wake", deadlineMs: wallNow + 8_000 }]);

    // Repeated wake notifications cannot extend the active wake-probe deadline
    wallNow += 4_000;
    monoNow += 4_000;
    expect(monitor.notifySystemWake()).toBe(false);
    expect(calls.probes.length).toBe(1);

    // Expires right at the original deadline (t + 8_000)
    wallNow += 4_000;
    monoNow += 4_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);

    // CLOSED / CLOSING on wake immediately triggers reconnect once reset
    monitor.resetReconnecting();
    setState(WS_CLOSING);
    expect(monitor.notifySystemWake()).toBe(false);
    expect(calls.reconnect).toBe(2);

    monitor.resetReconnecting();
    setState(WS_CLOSED);
    expect(monitor.notifySystemWake()).toBe(false);
    expect(calls.reconnect).toBe(3);
  });

  test("CONNECTING state grants at most one bounded wake grace on stalled tick, then times out", () => {
    const { monitor, calls } = createHarness(WS_CONNECTING, {
      ping: 15_000,
      pong: 45_000,
      connect: 30_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });

    monitor.tick(); // records connectingSince
    expect(calls.reconnect).toBe(0);

    // Sleep stalls past connectTimeout -> granted one 10s grace
    wallNow += 50_000;
    monoNow += 50_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);

    // Still stuck 5s later -> still inside 10s grace
    wallNow += 5_000;
    monoNow += 5_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);

    // 6s more (total 11s > 10s grace) -> forces reconnect even if another stall occurred
    wallNow += 60_000;
    monoNow += 60_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);
  });

  test("sendPing throw during wake probe clears probe and reconnects; backward NTP jump clamps wake deadline", () => {
    const { monitor, calls, setThrowOnPing } = createHarness(WS_OPEN, {
      ping: 15_000,
      pong: 45_000,
      heartbeatOptions: { appNapGraceMs: 10_000, stalledTickMs: 22_500 },
    });
    monitor.receivedPong();

    // Arm probe
    wallNow += 60_000;
    monoNow += 60_000;
    monitor.tick();
    expect(monitor.isWakeProbeActive).toBe(true);

    // Backward NTP jump of 1 hour must clamp deadline to now + appNapGraceMs (never stretch to 1h10s)
    wallNow -= 3_600_000;
    monitor.tick();
    expect(calls.reconnect).toBe(0);
    expect(monitor.isWakeProbeActive).toBe(true);

    wallNow += 10_000;
    monoNow += 10_000;
    monitor.tick();
    expect(calls.reconnect).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(false);

    // sendPing throw during probe arming immediately reconnects
    monitor.receivedPong();
    setThrowOnPing(true);
    wallNow += 60_000;
    monoNow += 60_000;
    monitor.tick();
    expect(calls.reconnect).toBe(2);
    expect(monitor.isWakeProbeActive).toBe(false);
  });

  test("start() schedules an unref'd wake-probe timer that fires reconnect automatically and stop() cleans it up", async () => {
    Date.now = realDateNow; // use real wall clock for timer test
    let reconnects = 0;
    let pings = 0;
    const monitor = new HeartbeatMonitor(
      {
        sendPing: () => {
          pings++;
        },
        reconnect: () => {
          reconnects++;
        },
        getReadyState: () => WS_OPEN,
      },
      60_000,
      120_000,
      30_000,
      { appNapGraceMs: 30, stalledTickMs: 20 },
    );

    monitor.start();
    expect(monitor.notifySystemWake()).toBe(true);
    expect(pings).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(true);

    // Wait slightly past 30ms wake probe grace — timer fires without waiting 60s pingInterval
    await new Promise((r) => setTimeout(r, 80));
    expect(reconnects).toBe(1);
    expect(monitor.isWakeProbeActive).toBe(false);

    // stop() cancels any in-flight wake-probe timer cleanly
    monitor.receivedPong();
    expect(monitor.notifySystemWake()).toBe(true);
    monitor.stop();
    expect(monitor.isWakeProbeActive).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(reconnects).toBe(1);
  });
});
