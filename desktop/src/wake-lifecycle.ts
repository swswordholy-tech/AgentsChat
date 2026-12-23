/**
 * Lost-Resume / Sleep-Wake Drift Detector for Desktop Power Lifecycle.
 *
 * Absorbed from Orca's `src/main/power/system-power-lifecycle.ts`
 * (`SYSTEM_SUSPEND_LOST_RESUME_MS = 120_000`):
 * macOS Dark Wake or OS suspend/resume transitions can occasionally miss or
 * delay Electron's `powerMonitor.on("resume")` event. Comparing `Date.now()`
 * progression against monotonic `performance.now()` progression detects
 * lost resume events deterministically without native bindings.
 *
 * Pure TypeScript module — zero runtime `"electron"` imports for direct unit testing.
 */

export const DEFAULT_LOST_RESUME_THRESHOLD_MS = 120_000;
export const DEFAULT_WAKE_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_WAKE_COOLDOWN_MS = 10_000;

export interface WakeDriftEvent {
  readonly reason: "clock_drift" | "timer_stall";
  readonly wallDeltaMs: number;
  readonly monotonicDeltaMs: number;
  readonly driftMs: number;
}

export interface WakeDriftDetectorOptions {
  /** Minimum wall-vs-monotonic drift or poll stall (ms) treated as a missed OS resume. */
  readonly lostResumeThresholdMs?: number;
  /** Background check cadence (ms). */
  readonly pollIntervalMs?: number;
  /** Minimum gap (ms) after an external `powerMonitor` resume before synthetic wake fires. */
  readonly cooldownMs?: number;
  /** Injectable wall clock for testing (defaults to `Date.now`). */
  readonly wallNow?: () => number;
  /** Injectable monotonic clock for testing (defaults to `performance.now`). */
  readonly monotonicNow?: () => number;
  /** Callback fired when a missed resume is inferred. */
  readonly onMissedResume: (event: WakeDriftEvent) => void;
}

export interface WakeDriftDetector {
  start(): void;
  stop(): void;
  /** Call when Electron's native `powerMonitor.on("resume")` fires to suppress duplicate recovery. */
  recordExternalResume(): void;
  /** Run one synchronous check cycle (exposed for deterministic unit tests). */
  check(): WakeDriftEvent | null;
}

function clampMs(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  return Math.min(Math.floor(value), 2_147_483_647);
}

export function createWakeDriftDetector(options: WakeDriftDetectorOptions): WakeDriftDetector {
  const lostResumeThresholdMs = clampMs(options.lostResumeThresholdMs, DEFAULT_LOST_RESUME_THRESHOLD_MS, 1_000);
  const pollIntervalMs = clampMs(options.pollIntervalMs, DEFAULT_WAKE_POLL_INTERVAL_MS, 500);
  const cooldownMs = clampMs(options.cooldownMs, DEFAULT_WAKE_COOLDOWN_MS, 0);
  const wallNow = options.wallNow ?? (() => Date.now());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());

  let lastWall = wallNow();
  let lastMono = monotonicNow();
  let lastResumeAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setInterval> | null = null;

  function recordExternalResume(): void {
    const nowWall = wallNow();
    const nowMono = monotonicNow();
    lastWall = nowWall;
    lastMono = nowMono;
    lastResumeAt = nowWall;
  }

  function check(): WakeDriftEvent | null {
    const nowWall = wallNow();
    const nowMono = monotonicNow();
    const wallDeltaMs = nowWall - lastWall;
    const monotonicDeltaMs = nowMono - lastMono;
    lastWall = nowWall;
    lastMono = nowMono;

    // Backward NTP jump or uninitialized monotonic values must never trigger synthetic wake.
    if (!Number.isFinite(wallDeltaMs) || !Number.isFinite(monotonicDeltaMs) || wallDeltaMs <= 0) {
      return null;
    }

    const driftMs = wallDeltaMs - monotonicDeltaMs;
    const stallThreshold = Math.max(lostResumeThresholdMs, pollIntervalMs + lostResumeThresholdMs);

    let reason: WakeDriftEvent["reason"] | null = null;
    if (driftMs >= lostResumeThresholdMs) {
      reason = "clock_drift";
    } else if (wallDeltaMs >= stallThreshold && monotonicDeltaMs >= stallThreshold) {
      reason = "timer_stall";
    }

    if (!reason) return null;
    if (nowWall - lastResumeAt < cooldownMs) return null;

    lastResumeAt = nowWall;
    const event: WakeDriftEvent = { reason, wallDeltaMs, monotonicDeltaMs, driftMs };
    try {
      options.onMissedResume(event);
    } catch {}
    return event;
  }

  function start(): void {
    stop();
    lastWall = wallNow();
    lastMono = monotonicNow();
    timer = setInterval(() => {
      check();
    }, pollIntervalMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, recordExternalResume, check };
}
