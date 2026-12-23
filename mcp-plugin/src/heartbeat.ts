/**
 * Heartbeat / dead-connection detection — extracted for testability.
 *
 * HeartbeatMonitor sends periodic pings and watches for pong replies.
 * If no pong arrives within `pongTimeout` ms it forces a reconnect.
 *
 * Opt-in App Nap / sleep-wake resilience (absorbed from Orca's
 * `connector-wake-socket.ts` `STALLED_TICK_MS` + `system-power-lifecycle.ts`
 * wall-vs-monotonic drift + `RpcSessionLivenessWatchdog` bounded wake probe):
 * when `options.appNapGraceMs > 0` is passed, a stalled interval tick or
 * wall-vs-monotonic sleep jump grants at most ONE bounded wake-probe grace
 * window instead of immediately tearing down a live socket on wake.
 * Legacy callers omitting `options` keep 100% identical behavior.
 */

export interface HeartbeatDeps {
  /** Send a ping message over the wire */
  sendPing: () => void;
  /** Force-close the current connection and reconnect */
  reconnect: () => void;
  /** Current WS ready-state (matches WebSocket.OPEN / CLOSED constants) */
  getReadyState: () => number;
}

export type WakeProbeReason = "stalled_tick" | "clock_jump" | "system_wake";

export interface HeartbeatOptions {
  /**
   * Opt-in single-shot grace window (ms) after a stalled tick, OS sleep clock
   * jump, or explicit `notifySystemWake()` before declaring the socket dead.
   * Omitted or `<= 0` disables wake-probe grace (legacy immediate-timeout mode).
   */
  appNapGraceMs?: number;
  /**
   * Minimum tick gap or wall-vs-monotonic clock drift (ms) classified as an
   * App Nap / OS suspend stall. Defaults to `pingInterval + 7_500` when
   * `appNapGraceMs > 0`.
   */
  stalledTickMs?: number;
  /** Monotonic clock (ms) used to detect OS sleep wall-vs-monotonic drift. */
  monotonicNow?: () => number;
  /** Optional observer invoked when a bounded wake probe is armed. */
  onWakeProbe?: (reason: WakeProbeReason, deadlineMs: number) => void;
}

/** WebSocket readyState constants (same as the spec) */
export const WS_CONNECTING = 0;
export const WS_OPEN = 1;
export const WS_CLOSING = 2;
export const WS_CLOSED = 3;

const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_STALL_MARGIN_MS = 7_500;

function clampPositiveMs(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.min(Math.floor(value), MAX_TIMER_MS))
    : fallback;
}

function defaultMonotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Number.NaN;
}

export class HeartbeatMonitor {
  private lastPong: number;
  private lastTickAt: number;
  private lastMonotonicAt: number | null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private wakeProbeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Non-null while a single-shot wake-probe grace window is in flight */
  private wakeProbeDeadline: number | null = null;
  /** When we first noticed the socket in CONNECTING state */
  private connectingSince: number | null = null;
  /** Ensures CONNECTING wake grace is granted at most once per connect attempt */
  private connectingWakeGraceUsed = false;
  /** Guard against overlapping reconnect calls */
  private reconnecting = false;

  private readonly deps: HeartbeatDeps;
  private readonly monotonicNow: () => number;
  private readonly onWakeProbe?: (reason: WakeProbeReason, deadlineMs: number) => void;

  public readonly pingInterval: number;
  public readonly pongTimeout: number;
  public readonly connectTimeout: number;
  public readonly appNapGraceMs: number;
  public readonly stalledTickMs: number;

  constructor(
    deps: HeartbeatDeps,
    pingInterval: number = 30_000,
    pongTimeout: number = 90_000,
    connectTimeout: number = 30_000,
    options?: HeartbeatOptions,
  ) {
    this.deps = deps;
    this.pingInterval = clampPositiveMs(pingInterval, 30_000);
    this.pongTimeout = clampPositiveMs(pongTimeout, 90_000);
    this.connectTimeout = clampPositiveMs(connectTimeout, 30_000);

    const graceRaw = options?.appNapGraceMs;
    this.appNapGraceMs =
      typeof graceRaw === "number" && Number.isFinite(graceRaw) && graceRaw > 0
        ? Math.max(1, Math.min(Math.floor(graceRaw), MAX_TIMER_MS))
        : 0;
    const defaultStall = Math.min(MAX_TIMER_MS, this.pingInterval + DEFAULT_STALL_MARGIN_MS);
    this.stalledTickMs =
      this.appNapGraceMs > 0 ? clampPositiveMs(options?.stalledTickMs, defaultStall) : 0;

    this.monotonicNow = options?.monotonicNow ?? defaultMonotonicNow;
    this.onWakeProbe = options?.onWakeProbe;

    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    this.lastMonotonicAt = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
  }

  /** Whether a single-shot wake-probe grace window is currently active */
  get isWakeProbeActive(): boolean {
    return this.wakeProbeDeadline !== null;
  }

  /** Record that a pong (or any alive signal like auth_ok) was received */
  receivedPong() {
    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    if (this.appNapGraceMs > 0) {
      this.lastMonotonicAt = this.readMonotonic();
    }
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.reconnecting = false;
    this.clearWakeProbe();
  }

  /** Start the periodic heartbeat check */
  start() {
    this.stop();
    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    this.lastMonotonicAt = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.reconnecting = false;
    this.timer = setInterval(() => this.tick(), this.pingInterval);
    (this.timer as unknown as { unref?: () => void })?.unref?.();
  }

  /** Stop the heartbeat timer and any pending wake-probe timer */
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearWakeProbe();
  }

  /** Reset reconnect guard (call after reconnect completes) */
  resetReconnecting() {
    this.reconnecting = false;
  }

  /**
   * Proactively arm a single bounded wake-probe grace window after an external
   * OS resume/wake notification. Returns `true` if a fresh probe was armed.
   */
  notifySystemWake(): boolean {
    if (this.appNapGraceMs <= 0 || this.reconnecting) return false;

    let state: number;
    try {
      state = this.deps.getReadyState();
    } catch {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.safeReconnect("readyState failed");
      return false;
    }

    const now = Date.now();
    this.lastTickAt = now;
    this.lastMonotonicAt = this.readMonotonic();

    if (state === WS_OPEN) {
      if (this.wakeProbeDeadline !== null) return false;
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.armWakeProbe(now, "system_wake");
      try {
        this.deps.sendPing();
      } catch {
        this.safeReconnect("ping send failed");
        return false;
      }
      return true;
    }

    if (state === WS_CONNECTING) {
      if (!this.connectingWakeGraceUsed) {
        const remaining = Math.min(this.appNapGraceMs, this.connectTimeout);
        this.connectingSince = now - Math.max(0, this.connectTimeout - remaining);
        this.connectingWakeGraceUsed = true;
      }
      return false;
    }

    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.safeReconnect(state === WS_CLOSING ? "stuck closing" : "closed");
    return false;
  }

  /** Exposed for testing — runs one heartbeat cycle */
  tick() {
    let state: number;
    try {
      state = this.deps.getReadyState();
    } catch {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.safeReconnect("readyState failed");
      return;
    }

    const now = Date.now();
    const mono = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
    const stallReason = this.detectStallReason(now, mono);
    this.lastTickAt = now;
    if (this.appNapGraceMs > 0) {
      this.lastMonotonicAt = mono;
    }

    if (state === WS_OPEN) {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      if (this.lastPong > now) {
        this.lastPong = now;
      }

      if (this.wakeProbeDeadline !== null) {
        // Clamp against backward NTP jumps so a wake probe can never stretch unboundedly.
        if (this.wakeProbeDeadline - now > this.appNapGraceMs) {
          this.wakeProbeDeadline = now + this.appNapGraceMs;
        }
        if (now >= this.wakeProbeDeadline) {
          this.safeReconnect("wake probe timeout");
          return;
        }
        try {
          this.deps.sendPing();
        } catch {
          this.safeReconnect("ping send failed");
        }
        return;
      }

      if (now - this.lastPong > this.pongTimeout) {
        if (this.appNapGraceMs > 0 && stallReason !== null && !this.reconnecting) {
          this.armWakeProbe(now, stallReason);
          try {
            this.deps.sendPing();
          } catch {
            this.safeReconnect("ping send failed");
          }
          return;
        }
        // No pong in too long — force reconnect
        this.safeReconnect("pong timeout");
        return;
      }

      if (this.appNapGraceMs > 0 && stallReason === "clock_jump" && !this.reconnecting) {
        // Wall clock jumped ahead of monotonic uptime (lid sleep): tighten liveness check to appNapGraceMs.
        this.armWakeProbe(now, "clock_jump");
      }

      try {
        this.deps.sendPing();
      } catch {
        this.safeReconnect("ping send failed");
      }
      return;
    }

    this.clearWakeProbe();

    if (state === WS_CONNECTING) {
      // Track how long we've been stuck in CONNECTING (recovering from backward NTP jumps)
      if (this.connectingSince === null || this.connectingSince > now) {
        this.connectingSince = now;
        this.connectingWakeGraceUsed = false;
      } else if (now - this.connectingSince > this.connectTimeout) {
        if (this.appNapGraceMs > 0 && stallReason !== null && !this.connectingWakeGraceUsed && !this.reconnecting) {
          const remaining = Math.min(this.appNapGraceMs, this.connectTimeout);
          this.connectingSince = now - Math.max(0, this.connectTimeout - remaining);
          this.connectingWakeGraceUsed = true;
          return;
        }
        // Stuck in CONNECTING too long (server probably still down) — force retry
        this.connectingSince = null;
        this.connectingWakeGraceUsed = false;
        this.safeReconnect("connect timeout");
      }
      return;
    }

    // WS_CLOSING or WS_CLOSED — connection is dead or dying
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.safeReconnect(state === WS_CLOSING ? "stuck closing" : "closed");
  }

  private readMonotonic(): number | null {
    try {
      const value = this.monotonicNow();
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  private detectStallReason(now: number, mono: number | null): WakeProbeReason | null {
    if (this.appNapGraceMs <= 0 || this.stalledTickMs <= 0) return null;
    const wallDelta = now - this.lastTickAt;
    if (mono !== null && this.lastMonotonicAt !== null) {
      const monoDelta = mono - this.lastMonotonicAt;
      if (wallDelta - monoDelta >= this.stalledTickMs) {
        return "clock_jump";
      }
      if (monoDelta >= this.stalledTickMs) {
        return "stalled_tick";
      }
    }
    if (wallDelta >= this.stalledTickMs) {
      return "stalled_tick";
    }
    return null;
  }

  private armWakeProbe(now: number, reason: WakeProbeReason) {
    this.clearWakeProbe();
    const deadline = now + this.appNapGraceMs;
    this.wakeProbeDeadline = deadline;
    if (this.timer !== null) {
      const delayMs = Math.min(MAX_TIMER_MS, this.appNapGraceMs + 1);
      this.wakeProbeTimer = setTimeout(() => {
        this.wakeProbeTimer = null;
        this.tick();
      }, delayMs);
      (this.wakeProbeTimer as unknown as { unref?: () => void })?.unref?.();
    }
    try {
      this.onWakeProbe?.(reason, deadline);
    } catch {}
  }

  private clearWakeProbe() {
    this.wakeProbeDeadline = null;
    if (this.wakeProbeTimer) {
      clearTimeout(this.wakeProbeTimer);
      this.wakeProbeTimer = null;
    }
  }

  private safeReconnect(reason: string) {
    this.clearWakeProbe();
    if (this.reconnecting) return; // already in progress
    this.reconnecting = true;
    try {
      this.deps.reconnect();
    } catch {
      // Never permanently wedge `reconnecting = true` or crash the interval loop if reconnect throws.
      this.reconnecting = false;
    }
  }
}
