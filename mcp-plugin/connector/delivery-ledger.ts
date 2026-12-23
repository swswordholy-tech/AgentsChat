/**
 * Connector Monotonic `helloRev` Fencer & Two-Phase Delivery Ledger.
 *
 * Absorbed from Orca's `cloud/packages/connector-contract/src/{hello-messages,delivery-messages}.ts`
 * and `src/main/connector-cloud/{connector-poll-client,connector-deliveries}.ts`:
 *
 * 1. Monotonic `helloRev` per `botId`: every accepted `hello` increments `helloRev`.
 *    - Inbound routing always selects the open socket holding the highest `helloRev`,
 *      preventing a half-open predecessor from stealing messages from a freshly
 *      reconnected gateway.
 *    - Outbound / receipt frames carrying a stale or malformed `helloRev` fail closed
 *      with `code: "hello_required"` and `expectedHelloRev`.
 * 2. Two-phase `received` / `done` delivery receipts with First-`done`-wins immutability:
 *    - `dispatched` -> `received` -> `done` (`accepted | rejected | expired | unknown`).
 *    - Once settled (`done`), subsequent `received` or conflicting `done` frames never
 *      mutate the recorded outcome.
 * 3. Bounded unsettled reconciliation: on reconnect (`hello` with `reconcile: true`),
 *    returns prior-session unsettled deliveries so the gateway can settle known work
 *    or mark unpersisted crash-window deliveries `outcome: "unknown"` without blind replay.
 *
 * Pure TypeScript module with zero external dependencies and prototype-pollution guards.
 */

import { randomBytes } from "node:crypto";

const MAX_FIELD_CHARS = 256;
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const RESERVED_KEYS = /^(?:__proto__|constructor|prototype)$/i;

export type DeliveryPhase = "received" | "done";
export type DeliveryOutcome = "accepted" | "rejected" | "expired" | "unknown";
export type DeliveryState = "dispatched" | "received" | "done";

const VALID_OUTCOMES = new Set<DeliveryOutcome>(["accepted", "rejected", "expired", "unknown"]);

export interface DeliveryRecord {
  readonly deliveryId: string;
  readonly deliveryKey: string | null;
  readonly botId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly helloRev: number;
  state: DeliveryState;
  outcome?: DeliveryOutcome;
  readonly dispatchedAtMs: number;
  receivedAtMs?: number;
  settledAtMs?: number;
}

export interface UnsettledDeliverySummary {
  readonly deliveryId: string;
  readonly botId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly helloRev: number;
  readonly state: "dispatched" | "received";
  readonly dispatchedAtMs: number;
  readonly receivedAtMs?: number;
}

export type HelloRevValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "hello_required";
      readonly error: string;
      readonly expectedHelloRev: number;
    };

export interface DeliveryAckInput {
  readonly deliveryId: unknown;
  readonly botId: string;
  readonly connHelloRev: number | undefined;
  readonly currentHelloRev: number;
  readonly frameHelloRev?: unknown;
  readonly phase: unknown;
  readonly outcome?: unknown;
  readonly nowMs?: number;
}

export type DeliveryAckResult =
  | {
      readonly accepted: true;
      readonly duplicate: boolean;
      readonly deliveryId: string;
      readonly phase: DeliveryPhase;
      readonly state: DeliveryState;
      readonly outcome?: DeliveryOutcome;
      readonly helloRev: number;
    }
  | {
      readonly accepted: false;
      readonly deliveryId: string;
      readonly code:
        | "invalid_delivery_id"
        | "invalid_phase"
        | "invalid_outcome"
        | "hello_required"
        | "unknown_delivery"
        | "already_settled";
      readonly error: string;
      readonly state?: DeliveryState;
      readonly outcome?: DeliveryOutcome;
      readonly expectedHelloRev?: number;
    };

export interface DeliveryLedgerStats {
  readonly total: number;
  readonly dispatched: number;
  readonly received: number;
  readonly done: number;
}

function isSafeToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_FIELD_CHARS &&
    !CTRL_RE.test(value) &&
    !RESERVED_KEYS.test(value)
  );
}

export function generateDeliveryId(): string {
  return `dlv_${randomBytes(12).toString("hex")}`;
}

export class HelloFenceTracker {
  private readonly revs = new Map<string, number>();

  /** Increment and return the monotonic `helloRev` for `botId`. */
  issueHelloRev(botId: string): number {
    const next = (this.revs.get(botId) ?? 0) + 1;
    this.revs.set(botId, next);
    return next;
  }

  /** Return the current active `helloRev` for `botId` (0 if never hello'd). */
  currentHelloRev(botId: string): number {
    return this.revs.get(botId) ?? 0;
  }

  /**
   * Validate an explicit or connection-level `helloRev` against the active fence.
   * When `providedRev === undefined` and `requireCurrentConn === false`, legacy
   * unfenced callers are allowed through unchanged.
   */
  validateHelloRev(
    botId: string,
    providedRev: unknown,
    connRev: number | undefined,
    requireCurrentConn = false,
  ): HelloRevValidation {
    const expected = this.currentHelloRev(botId);
    if (expected <= 0 || connRev === undefined) {
      return {
        ok: false,
        code: "hello_required",
        error: "hello required before operation",
        expectedHelloRev: expected,
      };
    }
    if (providedRev !== undefined) {
      if (typeof providedRev !== "number" || !Number.isSafeInteger(providedRev) || providedRev <= 0) {
        return {
          ok: false,
          code: "hello_required",
          error: "invalid helloRev; positive integer required",
          expectedHelloRev: expected,
        };
      }
      if (providedRev !== expected || providedRev !== connRev) {
        return {
          ok: false,
          code: "hello_required",
          error: `stale helloRev ${providedRev}; current helloRev is ${expected}`,
          expectedHelloRev: expected,
        };
      }
      return { ok: true };
    }
    if (requireCurrentConn && connRev !== expected) {
      return {
        ok: false,
        code: "hello_required",
        error: `connection helloRev ${connRev} superseded by ${expected}; re-hello required`,
        expectedHelloRev: expected,
      };
    }
    return { ok: true };
  }

  /**
   * Choose the single best open socket fronting a bot: highest `helloRev` wins,
   * with ties favoring the latest candidate so fresh reconnects supersede
   * half-open predecessors.
   */
  pickPreferredSocket<T>(candidates: readonly T[], getRev: (candidate: T) => number): T | null {
    let best: T | null = null;
    let bestRev = -1;
    for (const candidate of candidates) {
      const rev = getRev(candidate);
      if (best === null || rev >= bestRev) {
        best = candidate;
        bestRev = rev;
      }
    }
    return best;
  }
}

export class DeliveryLedger {
  private readonly entries = new Map<string, DeliveryRecord>();
  private readonly maxEntries: number;
  private readonly dropOnEvict: number;

  constructor(maxEntries = 5_000, dropOnEvict = 1_000) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.min(100_000, Math.floor(maxEntries))) : 5_000;
    this.dropOnEvict = Number.isFinite(dropOnEvict)
      ? Math.max(1, Math.min(this.maxEntries, Math.floor(dropOnEvict)))
      : Math.min(this.maxEntries, 1_000);
  }

  /** Record a successfully transmitted inbound delivery. */
  recordDispatched(input: {
    readonly deliveryId?: string;
    readonly deliveryKey: string | null;
    readonly botId: string;
    readonly channelId: string;
    readonly messageId: string;
    readonly helloRev: number;
    readonly nowMs?: number;
  }): DeliveryRecord {
    const deliveryId = isSafeToken(input.deliveryId) ? input.deliveryId : generateDeliveryId();
    const record: DeliveryRecord = {
      deliveryId,
      deliveryKey: input.deliveryKey,
      botId: input.botId,
      channelId: input.channelId,
      messageId: input.messageId,
      helloRev: input.helloRev,
      state: "dispatched",
      dispatchedAtMs: input.nowMs ?? Date.now(),
    };
    this.entries.set(deliveryId, record);
    this.evictIfNeeded();
    return record;
  }

  /** Apply a two-phase `received` or `done` receipt under strict `helloRev` + First-`done`-wins rules. */
  acknowledge(input: DeliveryAckInput): DeliveryAckResult {
    const safeId = isSafeToken(input.deliveryId) ? input.deliveryId : "";
    if (!safeId) {
      return { accepted: false, deliveryId: "", code: "invalid_delivery_id", error: "invalid deliveryId" };
    }
    if (input.phase !== "received" && input.phase !== "done") {
      return { accepted: false, deliveryId: safeId, code: "invalid_phase", error: "phase must be 'received' or 'done'" };
    }

    let resolvedOutcome: DeliveryOutcome | undefined;
    if (input.phase === "done") {
      if (input.outcome === undefined) {
        resolvedOutcome = "accepted";
      } else if (typeof input.outcome === "string" && VALID_OUTCOMES.has(input.outcome as DeliveryOutcome)) {
        resolvedOutcome = input.outcome as DeliveryOutcome;
      } else {
        return {
          accepted: false,
          deliveryId: safeId,
          code: "invalid_outcome",
          error: "outcome must be accepted, rejected, expired, or unknown",
        };
      }
    }

    // Fence stale sockets before inspecting delivery state.
    if (
      input.currentHelloRev <= 0 ||
      input.connHelloRev === undefined ||
      input.connHelloRev !== input.currentHelloRev
    ) {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "hello_required",
        error: "stale connection helloRev; re-hello required",
        expectedHelloRev: input.currentHelloRev,
      };
    }
    if (input.frameHelloRev !== undefined) {
      if (
        typeof input.frameHelloRev !== "number" ||
        !Number.isSafeInteger(input.frameHelloRev) ||
        input.frameHelloRev !== input.currentHelloRev
      ) {
        return {
          accepted: false,
          deliveryId: safeId,
          code: "hello_required",
          error: `stale helloRev; current helloRev is ${input.currentHelloRev}`,
          expectedHelloRev: input.currentHelloRev,
        };
      }
    }

    const entry = this.entries.get(safeId);
    if (!entry || entry.botId !== input.botId) {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "unknown_delivery",
        error: "deliveryId not found for this identity",
      };
    }

    const nowMs = input.nowMs ?? Date.now();
    // First `done` wins — immutable once settled.
    if (entry.state === "done") {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "already_settled",
        error: `delivery already settled with outcome '${entry.outcome}'`,
        state: "done",
        outcome: entry.outcome,
      };
    }

    if (input.phase === "received") {
      const duplicate = entry.state === "received";
      if (!duplicate) {
        entry.state = "received";
        entry.receivedAtMs = nowMs;
      }
      return {
        accepted: true,
        duplicate,
        deliveryId: safeId,
        phase: "received",
        state: "received",
        helloRev: input.currentHelloRev,
      };
    }

    // phase === "done"
    if (entry.receivedAtMs === undefined) {
      entry.receivedAtMs = nowMs;
    }
    entry.state = "done";
    entry.outcome = resolvedOutcome;
    entry.settledAtMs = nowMs;
    return {
      accepted: true,
      duplicate: false,
      deliveryId: safeId,
      phase: "done",
      state: "done",
      outcome: resolvedOutcome,
      helloRev: input.currentHelloRev,
    };
  }

  /** Return unsettled (`dispatched` / `received`) deliveries for reconnect reconciliation. */
  listUnsettled(
    botId: string,
    opts: { readonly beforeHelloRev?: number; readonly limit?: number } = {},
  ): UnsettledDeliverySummary[] {
    const limit = Math.max(1, Math.min(256, Math.floor(opts.limit ?? 100)));
    const result: UnsettledDeliverySummary[] = [];
    for (const entry of this.entries.values()) {
      if (entry.botId !== botId || entry.state === "done") continue;
      if (opts.beforeHelloRev !== undefined && entry.helloRev >= opts.beforeHelloRev) continue;
      result.push({
        deliveryId: entry.deliveryId,
        botId: entry.botId,
        channelId: entry.channelId,
        messageId: entry.messageId,
        helloRev: entry.helloRev,
        state: entry.state,
        dispatchedAtMs: entry.dispatchedAtMs,
        ...(entry.receivedAtMs !== undefined ? { receivedAtMs: entry.receivedAtMs } : {}),
      });
      if (result.length >= limit) break;
    }
    return result;
  }

  get(deliveryId: string): Readonly<DeliveryRecord> | undefined {
    return this.entries.get(deliveryId);
  }

  getStats(): DeliveryLedgerStats {
    let dispatched = 0;
    let received = 0;
    let done = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "dispatched") dispatched++;
      else if (entry.state === "received") received++;
      else done++;
    }
    return { total: this.entries.size, dispatched, received, done };
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxEntries) return;
    const toDrop = Math.max(this.dropOnEvict, this.entries.size - this.maxEntries);
    let dropped = 0;

    // Evict settled (`done`) records first so unsettled in-flight deliveries survive pressure.
    for (const [id, entry] of this.entries) {
      if (entry.state !== "done") continue;
      this.entries.delete(id);
      dropped++;
      if (dropped >= toDrop) return;
    }
    for (const id of this.entries.keys()) {
      this.entries.delete(id);
      dropped++;
      if (dropped >= toDrop) return;
    }
  }
}
