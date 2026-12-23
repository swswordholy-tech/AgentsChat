import { createRequire } from "node:module";

export interface SqliteStatement {
  get(...params: any[]): any;
  all(...params: any[]): any[];
  run(...params: any[]): { changes: number | bigint };
}

export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

const requireMod = createRequire(import.meta.url);

/**
 * Cross-runtime zero-native-addon SQLite adapter:
 * - In Electron / Node >= 22.5 (macOS & Windows): uses built-in `node:sqlite` (`DatabaseSync`)
 * - In Bun (`bun test`): uses built-in `bun:sqlite` (`Database`)
 */
export function openSqlite(dbPath: string): SqliteDb {
  if (typeof (globalThis as any).Bun !== "undefined") {
    const { Database } = requireMod("bun:sqlite");
    const db = new Database(dbPath, { create: true });
    return {
      exec(sql: string) {
        db.exec(sql);
      },
      prepare(sql: string): SqliteStatement {
        const stmt = db.query(sql);
        return {
          get(...params: any[]) {
            return stmt.get(...params) ?? undefined;
          },
          all(...params: any[]) {
            return stmt.all(...params);
          },
          run(...params: any[]) {
            const res = stmt.run(...params);
            return { changes: res?.changes ?? 0 };
          },
        };
      },
      close() {
        db.close();
      },
    };
  }

  const { DatabaseSync } = requireMod("node:sqlite");
  const db = new DatabaseSync(dbPath);
  return {
    exec(sql: string) {
      db.exec(sql);
    },
    prepare(sql: string): SqliteStatement {
      const stmt = db.prepare(sql);
      return {
        get(...params: any[]) {
          return stmt.get(...params) ?? undefined;
        },
        all(...params: any[]) {
          return stmt.all(...params);
        },
        run(...params: any[]) {
          const res = stmt.run(...params);
          return { changes: res?.changes ?? 0 };
        },
      };
    },
    close() {
      db.close();
    },
  };
}

/**
 * Orca-absorbed SQLite WAL Immediate Write Transaction with Nested SAVEPOINT Support.
 *
 * Absorbed from Orca's `dispatch-completion.ts` (`beginLifecycleWriteTransaction`):
 * - Uses `BEGIN IMMEDIATE` on the outermost write transaction so SQLite acquires the
 *   WAL write lock upfront (preventing `SQLITE_BUSY_SNAPSHOT` mid-transaction failures).
 * - Automatically nests inner calls using `SAVEPOINT` / `RELEASE SAVEPOINT` /
 *   `ROLLBACK TO SAVEPOINT` tracked in a `WeakMap<SqliteDb, number>` (zero leaks).
 */
const txDepthByDb = new WeakMap<SqliteDb, number>();
const SAFE_SAVEPOINT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function runImmediateWriteTransaction<T>(
  db: SqliteDb,
  fn: () => T,
  savepointPrefix = "ac_tx",
): T {
  const depth = txDepthByDb.get(db) ?? 0;
  const safePrefix = SAFE_SAVEPOINT_RE.test(savepointPrefix) ? savepointPrefix : "ac_tx";

  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    txDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    } finally {
      txDepthByDb.delete(db);
    }
  }

  const sp = `${safePrefix}_${depth}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {}
    throw err;
  } finally {
    txDepthByDb.set(db, depth);
  }
}
