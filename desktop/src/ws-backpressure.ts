/**
 * Three-Tier WebSocket & SSE Backpressure Fuse (`4429 wedged client link`).
 *
 * Absorbed from Orca's `cloud/apps/relay/src/connections/splice-forwarder.ts`
 * (`wireSplice` backpressure watermarks + `4429 wedged relay link` fuse):
 * - Prevents a single slow/stalled LAN or remote client from accumulating
 *   unbounded `ws.bufferedAmount` or SSE `res.writableLength` buffers in host memory.
 * - Uses `WeakMap` per-socket timestamps so closed sockets GC cleanly with zero leaks.
 * - Closes ONLY the wedged peer with close code `4429` without disturbing healthy peers.
 *
 * Pure TypeScript — zero runtime `"electron"` imports.
 */

export const CLOSE_WEDGED_LINK = 4429;
export const DEFAULT_SOFT_WATERMARK_BYTES = 512 * 1024; // 512 KiB
export const DEFAULT_HARD_WATERMARK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_WEDGED_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface BackpressureSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
}

export interface BackpressureSseLike {
  readonly writableEnded?: boolean;
  readonly destroyed?: boolean;
  readonly writableLength?: number;
  write(chunk: string): boolean;
  end?(): void;
  destroy?(): void;
}

export interface WsBackpressureOptions {
  readonly softWatermarkBytes?: number;
  readonly hardWatermarkBytes?: number;
  readonly wedgedTimeoutMs?: number;
  readonly maxSseBufferBytes?: number;
  readonly nowMs?: () => number;
  readonly onWedgedClose?: (bufferedBytes: number, reason: "hard_limit" | "sustained_soft_limit") => void;
}

export type BackpressureSendOutcome = "sent" | "closed" | "wedged_closed" | "error";

const WS_OPEN = 1;

function clampBytes(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

export class WsBackpressureFuse {
  public readonly softWatermarkBytes: number;
  public readonly hardWatermarkBytes: number;
  public readonly wedgedTimeoutMs: number;
  public readonly maxSseBufferBytes: number;
  private readonly nowMs: () => number;
  private readonly onWedgedClose?: WsBackpressureOptions["onWedgedClose"];
  private readonly backpressuredSince = new WeakMap<object, number>();

  constructor(options: WsBackpressureOptions = {}) {
    this.hardWatermarkBytes = clampBytes(options.hardWatermarkBytes, DEFAULT_HARD_WATERMARK_BYTES, 1024);
    this.softWatermarkBytes = Math.min(
      this.hardWatermarkBytes,
      clampBytes(options.softWatermarkBytes, DEFAULT_SOFT_WATERMARK_BYTES, 1024),
    );
    this.wedgedTimeoutMs = clampBytes(options.wedgedTimeoutMs, DEFAULT_WEDGED_TIMEOUT_MS, 50);
    this.maxSseBufferBytes = clampBytes(options.maxSseBufferBytes, DEFAULT_MAX_SSE_BUFFER_BYTES, 1024);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onWedgedClose = options.onWedgedClose;
  }

  /** Send a serialized frame if healthy, or fuse-close (4429) a wedged peer. */
  sendOrFuse(ws: BackpressureSocketLike, payload: string): BackpressureSendOutcome {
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
      ws.send(payload);
      return "sent";
    } catch {
      return "error";
    }
  }

  /** Write an SSE chunk unless the subscriber is ended or wedged past `maxSseBufferBytes`. */
  writeSseOrDrop(res: BackpressureSseLike, chunk: string): boolean {
    if (res.writableEnded || res.destroyed) return false;
    const queued = typeof res.writableLength === "number" && Number.isFinite(res.writableLength) ? res.writableLength : 0;
    if (queued >= this.maxSseBufferBytes) {
      try {
        res.end?.();
      } catch {
        try {
          res.destroy?.();
        } catch {}
      }
      return false;
    }
    try {
      res.write(chunk);
      return true;
    } catch {
      return false;
    }
  }

  private closeWedged(
    ws: BackpressureSocketLike,
    bufferedBytes: number,
    reason: "hard_limit" | "sustained_soft_limit",
  ): void {
    this.backpressuredSince.delete(ws);
    try {
      ws.close(CLOSE_WEDGED_LINK, "wedged client link");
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
