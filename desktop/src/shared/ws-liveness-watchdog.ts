/**
 * Orca #5049 WebSocket Resume Liveness Watchdog with Unfair-Window Skip.
 *
 * Absorbed from Orca's `mobile/src/transport/rpc/rpc-session-liveness-watchdog.ts`:
 * - Solves half-open zombie WebSocket connections after OS sleep / Wi-Fi switch
 *   where `ws.readyState` still reports `OPEN` (`1`) even though the TCP peer is dead.
 * - On wake/resume (`probeOnResume()`), sends an immediate ping and waits a short
 *   bounded `resumeProbeTimeoutMs` (default 4s). If no pong/frame arrives within
 *   a *fair* window, triggers `onReconnect("resume_probe_timeout")`.
 * - **Unfair-Window Skip**: if the renderer/event-loop itself was suspended during
 *   the probe (`elapsed > resumeProbeTimeoutMs + unfairWindowMarginMs`), skips
 *   the unfair expiry and grants at most ONE fresh probe rather than falsely
 *   tearing down a live connection.
 *
 * Pure TypeScript — zero runtime `"electron"` imports.
 */

export const WS_OPEN = 1;
export const DEFAULT_PING_INTERVAL_MS = 25_000;
export const DEFAULT_PONG_TIMEOUT_MS = 65_000;
export const DEFAULT_RESUME_PROBE_TIMEOUT_MS = 4_000;
export const DEFAULT_UNFAIR_WINDOW_MARGIN_MS = 3_000;

export type WatchdogReconnectReason =
  | "resume_closed"
  | "resume_probe_timeout"
  | "pong_timeout"
  | "ping_send_failed";

export interface WsLivenessWatchdogOptions {
  readonly getReadyState: () => number;
  readonly sendPing: () => void;
  readonly onReconnect: (reason: WatchdogReconnectReason) => void;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly resumeProbeTimeoutMs?: number;
  readonly unfairWindowMarginMs?: number;
  readonly nowMs?: () => number;
}

export class WsLivenessWatchdog {
  public readonly pingIntervalMs: number;
  public readonly pongTimeoutMs: number;
  public readonly resumeProbeTimeoutMs: number;
  public readonly unfairWindowMarginMs: number;

  private readonly getReadyState: () => number;
  private readonly sendPing: () => void;
  private readonly onReconnect: (reason: WatchdogReconnectReason) => void;
  private readonly nowMs: () => number;

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastAliveAt: number;
  private lastTickAt: number;
  private probeArmedAt: number | null = null;
  private unfairRetryUsed = false;

  constructor(options: WsLivenessWatchdogOptions) {
    this.getReadyState = options.getReadyState;
    this.sendPing = options.sendPing;
    this.onReconnect = options.onReconnect;
    this.pingIntervalMs = Math.max(100, Math.floor(options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS));
    this.pongTimeoutMs = Math.max(this.pingIntervalMs + 100, Math.floor(options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS));
    this.resumeProbeTimeoutMs = Math.max(50, Math.floor(options.resumeProbeTimeoutMs ?? DEFAULT_RESUME_PROBE_TIMEOUT_MS));
    this.unfairWindowMarginMs = Math.max(50, Math.floor(options.unfairWindowMarginMs ?? DEFAULT_UNFAIR_WINDOW_MARGIN_MS));
    this.nowMs = options.nowMs ?? (() => Date.now());
    const now = this.nowMs();
    this.lastAliveAt = now;
    this.lastTickAt = now;
  }

  get isProbeActive(): boolean {
    return this.probeArmedAt !== null;
  }

  start(): void {
    this.stop();
    const now = this.nowMs();
    this.lastAliveAt = now;
    this.lastTickAt = now;
    this.pingTimer = setInterval(() => this.tickPeriodic(), this.pingIntervalMs);
    (this.pingTimer as unknown as { unref?: () => void })?.unref?.();
  }

  stop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.clearProbe();
  }

  /** Record any inbound server traffic (`pong`, `auth_ok`, `message`, etc.). */
  recordAlive(): void {
    const now = this.nowMs();
    this.lastAliveAt = now;
    this.lastTickAt = now;
    this.clearProbe();
  }

  /** Called on OS `online`, `visibilitychange`, or desktop wake events (Orca #5049). */
  probeOnResume(): boolean {
    const state = this.safeReadyState();
    if (state !== WS_OPEN) {
      this.stop();
      this.onReconnect("resume_closed");
      return false;
    }
    if (this.probeArmedAt !== null) return false;
    return this.armProbe(false);
  }

  /** Exposed for deterministic unit testing of periodic heartbeat ticks. */
  tickPeriodic(): void {
    const now = this.nowMs();
    const gap = now - this.lastTickAt;
    this.lastTickAt = now;

    if (this.safeReadyState() !== WS_OPEN) {
      this.stop();
      this.onReconnect("resume_closed");
      return;
    }

    if (this.lastAliveAt > now) this.lastAliveAt = now;

    if (now - this.lastAliveAt > this.pongTimeoutMs) {
      // Unfair event-loop suspension: grant ONE bounded wake probe instead of instant kill.
      if (gap >= this.pingIntervalMs + this.unfairWindowMarginMs && this.probeArmedAt === null) {
        this.armProbe(false);
        return;
      }
      if (this.probeArmedAt === null) {
        this.stop();
        this.onReconnect("pong_timeout");
      }
      return;
    }

    try {
      this.sendPing();
    } catch {
      this.stop();
      this.onReconnect("ping_send_failed");
    }
  }

  /** Exposed for deterministic unit testing of probe timer expiry. */
  evaluateProbeTimeout(): void {
    if (this.probeArmedAt === null) return;
    const now = this.nowMs();
    const armedAt = this.probeArmedAt;
    this.probeTimer = null;

    const elapsed = now - armedAt;
    // Unfair suspension window (renderer/JS thread froze): skip once and re-probe cleanly.
    if (elapsed > this.resumeProbeTimeoutMs + this.unfairWindowMarginMs && !this.unfairRetryUsed) {
      this.probeArmedAt = null;
      this.armProbe(true);
      return;
    }

    this.stop();
    this.onReconnect("resume_probe_timeout");
  }

  private armProbe(isUnfairRetry: boolean): boolean {
    this.clearProbe();
    const now = this.nowMs();
    this.probeArmedAt = now;
    this.unfairRetryUsed = isUnfairRetry;
    try {
      this.sendPing();
    } catch {
      this.stop();
      this.onReconnect("ping_send_failed");
      return false;
    }
    this.probeTimer = setTimeout(() => this.evaluateProbeTimeout(), this.resumeProbeTimeoutMs);
    (this.probeTimer as unknown as { unref?: () => void })?.unref?.();
    return true;
  }

  private clearProbe(): void {
    this.probeArmedAt = null;
    this.unfairRetryUsed = false;
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private safeReadyState(): number {
    try {
      return this.getReadyState();
    } catch {
      return 3;
    }
  }
}
