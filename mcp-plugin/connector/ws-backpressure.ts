/**
 * Connector WebSocket Backpressure & Wedged-Link Fuse (`4429 wedged relay link`).
 *
 * Absorbed from Orca's `cloud/apps/relay/src/connections/splice-forwarder.ts`
 * (`wireSplice` 3-tier backpressure watermarks + `4429 wedged relay link`):
 * - Protects the standalone Hermes Relay connector from OOM and silent message
 *   black-holing when a gateway socket stops reading TCP ACKs.
 * - Uses `WeakMap` per-socket backpressure timestamps (zero memory leak).
 * - Returning `"wedged_closed"` lets `connector/server.ts` roll back the
 *   delivery reservation (M6) so the message is never lost into a dead buffer.
 *
 * Pure TypeScript — zero external dependencies, zero `Math.random()`, zero `process.cwd()`.
 */

export const CLOSE_WEDGED_RELAY_LINK = 4429;
export const DEFAULT_CONNECTOR_SOFT_WATERMARK_BYTES = 512 * 1024; // 512 KiB
export const DEFAULT_CONNECTOR_HARD_WATERMARK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_CONNECTOR_WEDGED_TIMEOUT_MS = 15_000;

export interface RelaySocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export interface ConnectorBackpressureOptions {
  readonly softWatermarkBytes?: number;
  readonly hardWatermarkBytes?: number;
  readonly wedgedTimeoutMs?: number;
  readonly nowMs?: () => number;
  readonly onWedgedClose?: (bufferedBytes: number, reason: "hard_limit" | "sustained_soft_limit") => void;
}

export type RelaySendOutcome = "sent" | "closed" | "wedged_closed" | "error";

const WS_OPEN = 1;

function clampPositive(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

export class RelayBackpressureFuse {
  public readonly softWatermarkBytes: number;
  public readonly hardWatermarkBytes: number;
  public readonly wedgedTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly onWedgedClose?: ConnectorBackpressureOptions["onWedgedClose"];
  private readonly backpressuredSince = new WeakMap<object, number>();

  constructor(options: ConnectorBackpressureOptions = {}) {
    this.hardWatermarkBytes = clampPositive(options.hardWatermarkBytes, DEFAULT_CONNECTOR_HARD_WATERMARK_BYTES, 1024);
    this.softWatermarkBytes = Math.min(
      this.hardWatermarkBytes,
      clampPositive(options.softWatermarkBytes, DEFAULT_CONNECTOR_SOFT_WATERMARK_BYTES, 1024),
    );
    this.wedgedTimeoutMs = clampPositive(options.wedgedTimeoutMs, DEFAULT_CONNECTOR_WEDGED_TIMEOUT_MS, 50);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onWedgedClose = options.onWedgedClose;
  }

  sendLineOrFuse(ws: RelaySocketLike, line: string): RelaySendOutcome {
    if (ws.readyState !== WS_OPEN) {
      this.backpressuredSince.delete(ws);
      return "closed";
    }

    const buffered = typeof ws.bufferedAmount === "number" && Number.isFinite(ws.bufferedAmount) ? ws.bufferedAmount : 0;
    const now = this.nowMs();

    if (buffered >= this.hardWatermarkBytes) {
      this.closeWedged(ws, buffered, "hard_limit");
      return "wedged_closed";
    }

    if (buffered >= this.softWatermarkBytes) {
      const since = this.backpressuredSince.get(ws);
      if (since === undefined || since > now) {
        this.backpressuredSince.set(ws, now);
      } else if (now - since >= this.wedgedTimeoutMs) {
        this.closeWedged(ws, buffered, "sustained_soft_limit");
        return "wedged_closed";
      }
    } else {
      this.backpressuredSince.delete(ws);
    }

    try {
      ws.send(line);
      return "sent";
    } catch {
      return "error";
    }
  }

  private closeWedged(
    ws: RelaySocketLike,
    bufferedBytes: number,
    reason: "hard_limit" | "sustained_soft_limit",
  ): void {
    this.backpressuredSince.delete(ws);
    try {
      ws.close(CLOSE_WEDGED_RELAY_LINK, "wedged relay link");
    } catch {
      try {
        ws.terminate?.();
      } catch {}
    }
    try {
      this.onWedgedClose?.(bufferedBytes, reason);
    } catch {}
  }
}
