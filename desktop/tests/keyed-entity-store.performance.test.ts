import { describe, expect, test } from "bun:test";
import { KeyedEntityStore } from "../src/shared/keyed-entity-store.js";

/**
 * Orca PR #65512-style logical-operation-count performance contract.
 * Never asserts brittle wall-clock milliseconds — counts exact subscriber
 * invocations and snapshot allocations so O(changed) holds deterministically
 * on every CI host.
 */
describe("KeyedEntityStore<T> O(changed) & provenance performance contract (Orca M7)", () => {
  test("mutating 1 key with 500 active per-key subscribers invokes exactly 1 listener (0 untouched wakeups)", () => {
    const store = new KeyedEntityStore<{ unread: number; title: string }>();
    const counts = new Map<string, number>();
    const unsubs: Array<() => void> = [];

    for (let i = 0; i < 500; i++) {
      const key = `room-${i}`;
      store.set(key, { unread: 0, title: `Room ${i}` });
      counts.set(key, 0);
      unsubs.push(
        store.subscribeKey(key, () => {
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }),
      );
    }

    expect(store.subscribedKeyCount).toBe(500);
    store.set("room-250", { unread: 1, title: "Room 250" });

    let totalInvocations = 0;
    for (const [key, count] of counts) {
      totalInvocations += count;
      expect(count).toBe(key === "room-250" ? 1 : 0);
    }
    expect(totalInvocations).toBe(1);

    // Unsubscribing cleans all listener sets (zero retained key entries)
    for (const unsub of unsubs) unsub();
    expect(store.subscribedKeyCount).toBe(0);
  });

  test("Object.is no-op writes trigger 0 notifications and preserve cached snapshot identity", () => {
    const store = new KeyedEntityStore<string>();
    store.set("k1", "alpha");
    const snap1 = store.snapshot();

    let keyHits = 0;
    let batchHits = 0;
    store.subscribeKey("k1", () => keyHits++);
    store.subscribeAll(() => batchHits++);

    expect(store.set("k1", "alpha")).toBe(false);
    expect(store.update("k1", (cur) => cur)).toBe(false);
    expect(store.delete("non-existent")).toBe(false);
    expect(keyHits).toBe(0);
    expect(batchHits).toBe(0);
    expect(store.snapshot()).toBe(snap1);

    // Real mutation invalidates snapshot lazily
    expect(store.set("k1", "beta")).toBe(true);
    const snap2 = store.snapshot();
    expect(snap2).not.toBe(snap1);
    expect(snap1.get("k1")).toBe("alpha");
    expect(snap2.get("k1")).toBe("beta");
    expect(keyHits).toBe(1);
    expect(batchHits).toBe(1);
  });

  test("nested batch() coalesces 100 writes into 1 notification and suppresses set-then-revert net no-ops", () => {
    const store = new KeyedEntityStore<number>();
    store.set("counter", 0);
    store.set("revertible", 42);

    const counterEvents: Array<{ next: number | undefined; prev: number | undefined }> = [];
    let revertibleHits = 0;
    const batches: string[][] = [];

    store.subscribeKey("counter", (next, prev) => counterEvents.push({ next, prev }));
    store.subscribeKey("revertible", () => revertibleHits++);
    store.subscribeAll((keys) => batches.push([...keys].sort()));

    store.batch(() => {
      for (let i = 1; i <= 100; i++) {
        store.set("counter", i);
      }
      // Nested batch mutates and reverts `revertible`, plus creates & deletes a temp key
      store.batch(() => {
        store.set("revertible", 999);
        store.set("revertible", 42);
        store.set("ephemeral", 1);
        store.delete("ephemeral");
      });
      // Outer batch not finished yet -> zero notifications emitted mid-batch
      expect(counterEvents).toHaveLength(0);
      expect(batches).toHaveLength(0);
    });

    expect(counterEvents).toEqual([{ next: 100, prev: 0 }]);
    expect(revertibleHits).toBe(0);
    expect(batches).toEqual([["counter"]]);
  });

  test("createPausedView suppresses updates while hidden, tracks only dirty keys, and flushes once on resume", () => {
    const store = new KeyedEntityStore<string>();
    const delivered: string[][] = [];

    const view = store.createPausedView((keys) => {
      delivered.push([...keys].sort());
    });

    store.set("room-1", "live");
    expect(delivered).toEqual([["room-1"]]);

    view.pause();
    expect(view.isPaused).toBe(true);

    // 50 updates across 2 keys while view is hidden -> 0 callbacks delivered
    for (let i = 0; i < 25; i++) {
      store.set("room-1", `msg-${i}`);
      store.set("room-2", `msg-${i}`);
    }
    expect(delivered).toHaveLength(1);
    expect(view.dirtyKeyCount).toBe(2);

    view.resume();
    expect(view.isPaused).toBe(false);
    expect(view.dirtyKeyCount).toBe(0);
    expect(delivered).toEqual([["room-1"], ["room-1", "room-2"]]);

    // Dispose detaches cleanly
    view.dispose();
    store.set("room-3", "after-dispose");
    expect(delivered).toHaveLength(2);
  });
});
