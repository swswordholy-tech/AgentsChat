/**
 * Zero-Dependency Per-Key Reactive Entity Store (`KeyedEntityStore<T>`).
 *
 * Absorbed from Orca's `src/renderer/src/store/keyed-subscriptions/keyed-entity-store.ts`,
 * `record-transitions/keyed-record-transitions.ts`, and `retained-views/app-state-view.ts`:
 *
 * - `O(changed)` notification fan-out: subscribing to key `K` NEVER wakes when
 *   any other key changes (0 invocations across untouched keys).
 * - Copy-on-write cached `snapshot()` map rebuilt lazily only after real changes.
 * - Nested `batch(fn)` coalescing with pre-batch value provenance: mutating a key
 *   multiple times fires at most once, and mutating then reverting to its
 *   pre-batch `Object.is` value fires 0 notifications.
 * - `createPausedView()` for background tabs/views: freezes delivery while hidden
 *   and accumulates ONLY dirty key IDs (never pinning stale snapshots/objects),
 *   replaying a single coalesced notification upon `resume()`.
 *
 * Pure TypeScript — zero framework and zero `"electron"` runtime imports.
 */

export type KeyedEntityKeyListener<T> = (next: T | undefined, prev: T | undefined, key: string) => void;
export type KeyedEntityBatchListener = (changedKeys: ReadonlySet<string>) => void;

export interface PausedKeyedEntityView {
  readonly isPaused: boolean;
  readonly dirtyKeyCount: number;
  pause(): void;
  resume(): void;
  dispose(): void;
}

export class KeyedEntityStore<T> {
  private readonly items = new Map<string, T>();
  private readonly keyListeners = new Map<string, Set<KeyedEntityKeyListener<T>>>();
  private readonly batchListeners = new Set<KeyedEntityBatchListener>();
  private cachedSnapshot: ReadonlyMap<string, T> | null = null;

  private batchDepth = 0;
  /** Maps mutated key -> its pre-batch value (or MISSING sentinel if absent before batch). */
  private readonly pendingBatchPrev = new Map<string, T | typeof MISSING>();

  get size(): number {
    return this.items.size;
  }

  has(key: string): boolean {
    return this.items.has(key);
  }

  get(key: string): T | undefined {
    return this.items.get(key);
  }

  keys(): IterableIterator<string> {
    return this.items.keys();
  }

  entries(): IterableIterator<[string, T]> {
    return this.items.entries();
  }

  /** Lazily materialized copy-on-write snapshot; identical reference while unchanged. */
  snapshot(): ReadonlyMap<string, T> {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = new Map(this.items);
    }
    return this.cachedSnapshot;
  }

  set(key: string, value: T): boolean {
    const hadPrev = this.items.has(key);
    const prev = this.items.get(key);
    if (hadPrev && Object.is(prev, value)) return false;

    this.recordPreBatch(key, hadPrev ? (prev as T) : MISSING);
    this.items.set(key, value);
    this.cachedSnapshot = null;

    if (this.batchDepth === 0) {
      this.emitChanges(new Map([[key, hadPrev ? (prev as T) : MISSING]]));
    }
    return true;
  }

  update(key: string, updater: (current: T | undefined) => T | undefined): boolean {
    const current = this.items.get(key);
    const next = updater(current);
    if (next === undefined) {
      return this.delete(key);
    }
    return this.set(key, next);
  }

  delete(key: string): boolean {
    if (!this.items.has(key)) return false;
    const prev = this.items.get(key) as T;
    this.recordPreBatch(key, prev);
    this.items.delete(key);
    this.cachedSnapshot = null;

    if (this.batchDepth === 0) {
      this.emitChanges(new Map([[key, prev]]));
    }
    return true;
  }

  clear(): boolean {
    if (this.items.size === 0) return false;
    return this.batch(() => {
      for (const key of [...this.items.keys()]) {
        this.delete(key);
      }
      return true;
    });
  }

  /** Coalesce mutations inside `fn`, firing each genuinely changed key at most once. */
  batch<R>(fn: () => R): R {
    this.batchDepth++;
    try {
      return fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.pendingBatchPrev.size > 0) {
        const flushed = new Map(this.pendingBatchPrev);
        this.pendingBatchPrev.clear();
        this.emitChanges(flushed);
      }
    }
  }

  /** Subscribe strictly to updates for `key`. Automatically prunes empty listener sets. */
  subscribeKey(key: string, listener: KeyedEntityKeyListener<T>): () => void {
    let set = this.keyListeners.get(key);
    if (!set) {
      set = new Set();
      this.keyListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.keyListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.keyListeners.delete(key);
      }
    };
  }

  /** Subscribe to coalesced batches of changed key IDs. */
  subscribeAll(listener: KeyedEntityBatchListener): () => void {
    this.batchListeners.add(listener);
    return () => {
      this.batchListeners.delete(listener);
    };
  }

  /** Number of keys currently having active per-key subscribers (for diagnostics/leak tests). */
  get subscribedKeyCount(): number {
    return this.keyListeners.size;
  }

  /**
   * Create a background/retained view handle that suppresses notifications while
   * paused, retaining ONLY dirty key IDs (never pinning intermediate values).
   */
  createPausedView(onKeysChanged: KeyedEntityBatchListener): PausedKeyedEntityView {
    let paused = false;
    let disposed = false;
    const dirtyKeys = new Set<string>();

    const unsubscribe = this.subscribeAll((changedKeys) => {
      if (disposed) return;
      if (paused) {
        for (const key of changedKeys) dirtyKeys.add(key);
        return;
      }
      onKeysChanged(changedKeys);
    });

    return {
      get isPaused() {
        return paused;
      },
      get dirtyKeyCount() {
        return dirtyKeys.size;
      },
      pause() {
        if (disposed) return;
        paused = true;
      },
      resume() {
        if (disposed || !paused) return;
        paused = false;
        if (dirtyKeys.size > 0) {
          const batch = new Set(dirtyKeys);
          dirtyKeys.clear();
          onKeysChanged(batch);
        }
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        paused = false;
        dirtyKeys.clear();
        unsubscribe();
      },
    };
  }

  private recordPreBatch(key: string, prev: T | typeof MISSING): void {
    if (this.batchDepth > 0 && !this.pendingBatchPrev.has(key)) {
      this.pendingBatchPrev.set(key, prev);
    }
  }

  private emitChanges(prevByKey: Map<string, T | typeof MISSING>): void {
    const actuallyChanged = new Set<string>();
    const transitions: Array<{ key: string; next: T | undefined; prev: T | undefined }> = [];

    for (const [key, prevToken] of prevByKey) {
      const hasNow = this.items.has(key);
      const nextVal = this.items.get(key);
      const hadBefore = prevToken !== MISSING;
      const prevVal = hadBefore ? (prevToken as T) : undefined;

      // Skip keys that were created & deleted or mutated & reverted inside the same batch.
      if (hasNow === hadBefore && (!hasNow || Object.is(prevVal, nextVal))) {
        continue;
      }
      actuallyChanged.add(key);
      transitions.push({ key, next: nextVal, prev: prevVal });
    }

    if (actuallyChanged.size === 0) return;

    for (const { key, next, prev } of transitions) {
      const listeners = this.keyListeners.get(key);
      if (!listeners || listeners.size === 0) continue;
      for (const listener of [...listeners]) {
        listener(next, prev, key);
      }
    }

    if (this.batchListeners.size > 0) {
      const frozenKeys: ReadonlySet<string> = actuallyChanged;
      for (const listener of [...this.batchListeners]) {
        listener(frozenKeys);
      }
    }
  }
}

const MISSING = Symbol("KeyedEntityStore.MISSING");
