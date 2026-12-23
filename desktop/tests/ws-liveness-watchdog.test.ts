import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WS_OPEN,
  WsLivenessWatchdog,
  type WatchdogReconnectReason,
} from "../src/shared/ws-liveness-watchdog.js";

describe("Orca #5049 WsLivenessWatchdog (Resume Probe + Unfair-Window Skip M13)", () => {
  test("probeOnResume detects a half-open dead OPEN socket within a fair resume probe window", () => {
    let now = 1_000_000;
    let pings = 0;
    const reconnects: WatchdogReconnectReason[] = [];

    const wd = new WsLivenessWatchdog({
      getReadyState: () => WS_OPEN,
      sendPing: () => {
        pings++;
      },
      onReconnect: (r) => reconnects.push(r),
      resumeProbeTimeoutMs: 4_000,
      unfairWindowMarginMs: 3_000,
      nowMs: () => now,
    });

    expect(wd.probeOnResume()).toBe(true);
    expect(pings).toBe(1);
    expect(wd.isProbeActive).toBe(true);

    // Repeat resume trigger while probe already active is ignored
    expect(wd.probeOnResume()).toBe(false);
    expect(pings).toBe(1);

    // Fair 4s elapsed with zero pong -> zombie socket reconnected
    now += 4_000;
    wd.evaluateProbeTimeout();
    expect(reconnects).toEqual(["resume_probe_timeout"]);
    expect(wd.isProbeActive).toBe(false);
    wd.stop();
  });

  test("unfair event-loop suspension grants ONE fresh probe instead of false kill; pong saves live socket", () => {
    let now = 2_000_000;
    let pings = 0;
    const reconnects: WatchdogReconnectReason[] = [];

    const wd = new WsLivenessWatchdog({
      getReadyState: () => WS_OPEN,
      sendPing: () => {
        pings++;
      },
      onReconnect: (r) => reconnects.push(r),
      resumeProbeTimeoutMs: 4_000,
      unfairWindowMarginMs: 3_000,
      nowMs: () => now,
    });

    wd.probeOnResume();
    expect(pings).toBe(1);

    // Main thread froze for 20s (> 4s + 3s unfair margin): skips unfair expiry and re-probes once
    now += 20_000;
    wd.evaluateProbeTimeout();
    expect(reconnects).toEqual([]);
    expect(pings).toBe(2);
    expect(wd.isProbeActive).toBe(true);

    // Server answers pong inside the fresh probe window -> socket survives cleanly
    now += 150;
    wd.recordAlive();
    expect(wd.isProbeActive).toBe(false);
    now += 5_000;
    wd.evaluateProbeTimeout();
    expect(reconnects).toEqual([]);
    wd.stop();
  });

  test("unfair retry is strictly bounded to 1 retry (second expiry forces reconnect) and CLOSED reconnects immediately", () => {
    let now = 3_000_000;
    let state = WS_OPEN;
    const reconnects: WatchdogReconnectReason[] = [];

    const wd = new WsLivenessWatchdog({
      getReadyState: () => state,
      sendPing: () => {},
      onReconnect: (r) => reconnects.push(r),
      resumeProbeTimeoutMs: 4_000,
      unfairWindowMarginMs: 3_000,
      nowMs: () => now,
    });

    wd.probeOnResume();
    now += 15_000; // Unfair #1 -> re-arms once
    wd.evaluateProbeTimeout();
    expect(reconnects).toEqual([]);

    now += 15_000; // Unfair #2 -> retry already spent, must reconnect
    wd.evaluateProbeTimeout();
    expect(reconnects).toEqual(["resume_probe_timeout"]);

    state = 3; // CLOSED
    expect(wd.probeOnResume()).toBe(false);
    expect(reconnects).toEqual(["resume_probe_timeout", "resume_closed"]);
    wd.stop();
  });

  test("local-chat.js wires ping/pong heartbeat and Orca #5049 resume liveness probe on online & visibilitychange", () => {
    const localJs = readFileSync(join(import.meta.dir, "..", "ui", "local-chat.js"), "utf8");
    expect(localJs).toContain("function probeWsOnResume()");
    expect(localJs).toContain('frame.type === "pong"');
    expect(localJs).toContain('window.addEventListener("online", () => probeWsOnResume())');
    expect(localJs).toContain('document.addEventListener("visibilitychange"');
    expect(localJs).toContain("wsProbeUnfairRetried");
  });
});
