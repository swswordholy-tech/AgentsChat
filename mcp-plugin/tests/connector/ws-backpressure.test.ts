import { describe, expect, test } from "bun:test";
import {
  CLOSE_WEDGED_RELAY_LINK,
  RelayBackpressureFuse,
  type RelaySocketLike,
} from "../../connector/ws-backpressure.ts";

function fakeSocket(bufferedAmount = 0) {
  const sent: string[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  let terminated = false;
  const ws: RelaySocketLike & { readyState: number; bufferedAmount: number } = {
    readyState: 1,
    bufferedAmount,
    send(data: string) {
      sent.push(data);
    },
    close(code?: number, reason?: string) {
      closed.push({ code, reason });
      ws.readyState = 3;
    },
    terminate() {
      terminated = true;
      ws.readyState = 3;
    },
  };
  return { ws, sent, closed, isTerminated: () => terminated };
}

describe("Connector RelayBackpressureFuse (Orca 4429 wedged relay link M10)", () => {
  test("passes healthy sockets and terminates wedged sockets with 4429 on hard or sustained soft backpressure", () => {
    let now = 5_000_000;
    const wedgedLog: Array<{ bytes: number; reason: string }> = [];
    const fuse = new RelayBackpressureFuse({
      softWatermarkBytes: 2048,
      hardWatermarkBytes: 8192,
      wedgedTimeoutMs: 10_000,
      nowMs: () => now,
      onWedgedClose: (bytes, reason) => wedgedLog.push({ bytes, reason }),
    });

    const ok = fakeSocket(512);
    expect(fuse.sendLineOrFuse(ok.ws, '{"type":"inbound"}\n')).toBe("sent");
    expect(ok.sent).toHaveLength(1);

    // Hard limit immediately closes 4429 and returns wedged_closed (allowing M6 dedup rollback)
    const hard = fakeSocket(8192);
    expect(fuse.sendLineOrFuse(hard.ws, '{"type":"inbound"}\n')).toBe("wedged_closed");
    expect(hard.sent).toHaveLength(0);
    expect(hard.closed).toEqual([{ code: CLOSE_WEDGED_RELAY_LINK, reason: "wedged relay link" }]);

    // Sustained soft backpressure past wedgedTimeoutMs closes 4429; transient drains recover
    const soft = fakeSocket(4096);
    expect(fuse.sendLineOrFuse(soft.ws, "a\n")).toBe("sent");
    now += 4_000;
    soft.ws.bufferedAmount = 0; // drained
    expect(fuse.sendLineOrFuse(soft.ws, "b\n")).toBe("sent");

    soft.ws.bufferedAmount = 4096;
    expect(fuse.sendLineOrFuse(soft.ws, "c\n")).toBe("sent");
    now += 10_000;
    expect(fuse.sendLineOrFuse(soft.ws, "d\n")).toBe("wedged_closed");
    expect(soft.closed).toEqual([{ code: CLOSE_WEDGED_RELAY_LINK, reason: "wedged relay link" }]);
    expect(wedgedLog).toEqual([
      { bytes: 8192, reason: "hard_limit" },
      { bytes: 4096, reason: "sustained_soft_limit" },
    ]);
  });

  test("falls back to terminate() when close() throws and returns closed for non-OPEN sockets", () => {
    const fuse = new RelayBackpressureFuse({ hardWatermarkBytes: 1024 });
    const throwing = fakeSocket(2048);
    throwing.ws.close = () => {
      throw new Error("socket already broken");
    };
    expect(fuse.sendLineOrFuse(throwing.ws, "x\n")).toBe("wedged_closed");
    expect(throwing.isTerminated()).toBe(true);
    expect(fuse.sendLineOrFuse(throwing.ws, "y\n")).toBe("closed");
  });
});
