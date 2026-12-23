/**
 * Consecutive-Failure Circuit Breaker with Single-Probe Half-Open Recovery.
 *
 * Absorbed from Orca's `src/main/runtime/orchestration/db/dispatch-context/dispatch-circuit-breaker.ts`
 * (`DISPATCH_CIRCUIT_BREAK_FAILURES = 3`):
 * - Trips open after `failureThreshold` (default 3) consecutive failures so a dead
 *   outbound wake receiver stops stalling every incoming message on 5-10s HTTP timeouts.
 * - After `cooldownMs`, admits strictly ONE half-open recovery probe (preventing
 *   thundering-herd bursts when a busy channel resumes).
 * - First probe success closes the circuit and resets consecutive failures;
 *   probe failure immediately re-opens for another cooldown window.
 *
 * Pure TypeScript — zero external dependencies, zero `Math.random()`, zero `process.cwd()`.
 */

export const DISPATCH_CIRCUIT_BREAK_FAILURES = 3;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;

export type CircuitBreakerState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  /** Consecutive failures before tripping open (default 3, matching Orca). */
  readonly failureThreshold?: number;
  /** Cooldown (ms) before admitting a single half-open recovery probe (default 60s). */
  readonly cooldownMs?: number;
  /** Injectable wall clock for deterministic unit tests (defaults to `Date.now`). */
  readonly nowMs?: () => number;
}

export interface CircuitAcquireResult {
  readonly allowed: boolean;
  readonly probe: boolean;
  readonly state: CircuitBreakerState;
  readonly retryAfterMs: number;
}

export interface CircuitFailureResult {
  readonly tripped: boolean;
  readonly state: CircuitBreakerState;
  readonly consecutiveFailures: number;
  readonly retryAfterMs: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export class ConsecutiveFailureCircuitBreaker {
  public readonly failureThreshold: number;
  public readonly cooldownMs: number;
  private readonly nowMs: () => number;

  private _state: CircuitBreakerState = "closed";
  private _consecutiveFailures = 0;
  private openedUntilMs = 0;
  private probeInFlight = false;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = clampInt(options.failureThreshold, DISPATCH_CIRCUIT_BREAK_FAILURES, 1, 100);
    this.cooldownMs = clampInt(options.cooldownMs, DEFAULT_CIRCUIT_COOLDOWN_MS, 50, 2_147_483_647);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get state(): CircuitBreakerState {
    return this._state;
  }

  get consecutiveFailures(): number {
    return this._consecutiveFailures;
  }

  /** Attempt to acquire execution permission; admits at most 1 probe when half-open. */
  tryAcquire(): CircuitAcquireResult {
    const now = this.nowMs();

    if (this._state === "closed") {
      return { allowed: true, probe: false, state: "closed", retryAfterMs: 0 };
    }

    if (this._state === "open") {
      // Clamp against backward NTP clock steps so the breaker never stays stuck open for hours.
      if (this.openedUntilMs - now > this.cooldownMs) {
        this.openedUntilMs = now + this.cooldownMs;
      }
      if (now < this.openedUntilMs) {
        return {
          allowed: false,
          probe: false,
          state: "open",
          retryAfterMs: Math.max(1, this.openedUntilMs - now),
        };
      }
      this._state = "half_open";
      this.probeInFlight = true;
      return { allowed: true, probe: true, state: "half_open", retryAfterMs: 0 };
    }

    // half_open: allow only the single active probe
    if (this.probeInFlight) {
      return { allowed: false, probe: false, state: "half_open", retryAfterMs: this.cooldownMs };
    }
    this.probeInFlight = true;
    return { allowed: true, probe: true, state: "half_open", retryAfterMs: 0 };
  }

  /** Record a successful call, closing the circuit and clearing failure history. */
  recordSuccess(): void {
    this._state = "closed";
    this._consecutiveFailures = 0;
    this.openedUntilMs = 0;
    this.probeInFlight = false;
  }

  /** Record a failure; trips or re-opens the circuit once threshold is reached. */
  recordFailure(): CircuitFailureResult {
    const now = this.nowMs();
    this._consecutiveFailures++;

    if (this._state === "half_open" || this._consecutiveFailures >= this.failureThreshold) {
      const wasOpen = this._state === "open";
      this._state = "open";
      this.probeInFlight = false;
      this.openedUntilMs = now + this.cooldownMs;
      return {
        tripped: !wasOpen,
        state: "open",
        consecutiveFailures: this._consecutiveFailures,
        retryAfterMs: this.cooldownMs,
      };
    }

    return {
      tripped: false,
      state: "closed",
      consecutiveFailures: this._consecutiveFailures,
      retryAfterMs: 0,
    };
  }

  /** Release an aborted half-open probe without mutating failure count. */
  releaseProbe(): void {
    if (this._state === "half_open" && this.probeInFlight) {
      this.probeInFlight = false;
      this._state = "open";
      this.openedUntilMs = this.nowMs() + this.cooldownMs;
    }
  }
}

/** Bounded per-target circuit breaker pool (prevents unbounded growth on dynamic wake URLs). */
export class KeyedCircuitBreakerPool {
  private readonly breakers = new Map<string, ConsecutiveFailureCircuitBreaker>();
  private readonly maxKeys: number;
  private readonly options: CircuitBreakerOptions;

  constructor(options: CircuitBreakerOptions & { readonly maxKeys?: number } = {}) {
    this.maxKeys = clampInt(options.maxKeys, 128, 1, 4096);
    this.options = options;
  }

  forKey(key: string): ConsecutiveFailureCircuitBreaker {
    const normalized = String(key || "default").slice(0, 512);
    const existing = this.breakers.get(normalized);
    if (existing) {
      // Refresh LRU insertion order
      this.breakers.delete(normalized);
      this.breakers.set(normalized, existing);
      return existing;
    }
    const created = new ConsecutiveFailureCircuitBreaker(this.options);
    this.breakers.set(normalized, created);
    if (this.breakers.size > this.maxKeys) {
      const oldest = this.breakers.keys().next().value;
      if (oldest !== undefined) this.breakers.delete(oldest);
    }
    return created;
  }

  get size(): number {
    return this.breakers.size;
  }
}
