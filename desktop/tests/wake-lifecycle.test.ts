import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createWakeDriftDetector,
  DEFAULT_LOST_RESUME_THRESHOLD_MS,
  type WakeDriftEvent,
} from "../src/wake-lifecycle.js";

describe("Desktop wake-lifecycle lost-resume detector (Orca M5)", () => {
  test("wake-lifecycle.ts has zero runtime electron imports", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "wake-lifecycle.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']electron["']/);
    expect(src).not.toMatch(/require\(\s*["']electron["']\s*\)/);
  });

  test("normal periodic ticks with matching wall & monotonic clocks do not trigger missed resume", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const events: WakeDriftEvent[] = [];
    const detector = createWakeDriftDetector({
      wallNow: () => wall,
      monotonicNow: () => mono,
      onMissedResume: (ev) => events.push(ev),
    });

    for (let i = 0; i < 5; i++) {
      wall += 30_000;
      mono += 30_000;
      expect(detector.check()).toBeNull();
    }
    expect(events).toHaveLength(0);
  });

  test("wall-clock jump ahead of monotonic uptime >= threshold fires clock_drift missed resume", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const events: WakeDriftEvent[] = [];
    const detector = createWakeDriftDetector({
      lostResumeThresholdMs: DEFAULT_LOST_RESUME_THRESHOLD_MS,
      wallNow: () => wall,
      monotonicNow: () => mono,
      onMissedResume: (ev) => events.push(ev),
    });

    // Lid slept 5 minutes while monotonic clock paused
    wall += 300_000;
    mono += 200;
    const ev = detector.check();
    expect(ev).not.toBeNull();
    expect(ev?.reason).toBe("clock_drift");
    expect(ev?.driftMs).toBe(299_800);
    expect(events).toHaveLength(1);
  });

  test("severe interval stall across both clocks fires timer_stall missed resume", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const events: WakeDriftEvent[] = [];
    const detector = createWakeDriftDetector({
      lostResumeThresholdMs: 120_000,
      pollIntervalMs: 30_000,
      wallNow: () => wall,
      monotonicNow: () => mono,
      onMissedResume: (ev) => events.push(ev),
    });

    // Process stalled for 180s (>= 30s + 120s)
    wall += 180_000;
    mono += 180_000;
    const ev = detector.check();
    expect(ev?.reason).toBe("timer_stall");
    expect(events).toHaveLength(1);
  });

  test("recordExternalResume resets baseline and enforces cooldown against duplicate recovery", () => {
    let wall = 1_000_000;
    let mono = 10_000;
    const events: WakeDriftEvent[] = [];
    const detector = createWakeDriftDetector({
      lostResumeThresholdMs: 60_000,
      cooldownMs: 15_000,
      wallNow: () => wall,
      monotonicNow: () => mono,
      onMissedResume: (ev) => events.push(ev),
    });

    // OS fires native resume after 5 min sleep
    wall += 300_000;
    mono += 100;
    detector.recordExternalResume();
    expect(detector.check()).toBeNull();
    expect(events).toHaveLength(0);

    // Another synthetic drift within cooldown is suppressed
    wall += 5_000;
    mono += 10;
    expect(detector.check()).toBeNull();
    expect(events).toHaveLength(0);
  });

  test("backward NTP clock step never triggers false resume and throwing callback is caught", () => {
    let wall = 5_000_000;
    let mono = 50_000;
    let called = 0;
    const detector = createWakeDriftDetector({
      lostResumeThresholdMs: 60_000,
      wallNow: () => wall,
      monotonicNow: () => mono,
      onMissedResume: () => {
        called++;
        throw new Error("boom");
      },
    });

    // NTP steps clock backward 10 minutes
    wall -= 600_000;
    mono += 30_000;
    expect(detector.check()).toBeNull();
    expect(called).toBe(0);

    // Real forward sleep drift still runs safely even when callback throws
    wall += 120_000;
    mono += 50;
    expect(() => detector.check()).not.toThrow();
    expect(called).toBe(1);
  });

  test("start() and stop() manage the unref'd interval cleanly", () => {
    const detector = createWakeDriftDetector({
      pollIntervalMs: 60_000,
      onMissedResume: () => {},
    });
    expect(() => detector.start()).not.toThrow();
    expect(() => detector.stop()).not.toThrow();
    expect(() => detector.stop()).not.toThrow();
  });
});
