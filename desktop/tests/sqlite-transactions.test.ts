import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStore } from "../src/local-store.js";
import { openSqlite, runImmediateWriteTransaction } from "../src/sqlite-adapter.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("SQLite WAL PRAGMAs & BEGIN IMMEDIATE / Nested SAVEPOINT Transactions (Orca M12)", () => {
  test("LocalStore configures WAL, synchronous=NORMAL, busy_timeout=5000, and foreign_keys=ON", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-sqlite-"));
    tempDirs.push(dir);
    const store = new LocalStore(join(dir, "hub.sqlite"));
    try {
      expect(String(store.db.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase()).toBe("wal");
      expect(Number(store.db.prepare("PRAGMA synchronous").get()?.synchronous)).toBe(1); // NORMAL = 1
      expect(Number(store.db.prepare("PRAGMA busy_timeout").get()?.timeout)).toBe(5000);
      expect(Number(store.db.prepare("PRAGMA foreign_keys").get()?.foreign_keys)).toBe(1);
    } finally {
      store.close();
    }
  });

  test("runImmediateWriteTransaction rolls back atomically on failure and supports nested SAVEPOINT rollback", () => {
    const db = openSqlite(":memory:");
    try {
      db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, val INTEGER NOT NULL)");

      // Outer transaction rolls back completely when inner throws
      expect(() =>
        runImmediateWriteTransaction(db, () => {
          db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("outer", 1);
          throw new Error("abort-outer");
        }),
      ).toThrow("abort-outer");
      expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()?.n).toBe(0);

      // Nested SAVEPOINT failure caught by caller preserves outer work while rolling back inner
      runImmediateWriteTransaction(db, () => {
        db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("keep", 10);
        try {
          runImmediateWriteTransaction(
            db,
            () => {
              db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("discard", 20);
              throw new Error("inner-fail");
            },
            "inner_sp",
          );
        } catch {}
        db.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("also-keep", 30);
      });

      const rows = db.prepare("SELECT id, val FROM items ORDER BY val ASC").all();
      expect(rows).toEqual([
        { id: "keep", val: 10 },
        { id: "also-keep", val: 30 },
      ]);
    } finally {
      db.close();
    }
  });

  test("LocalStore createChannel and appendMessage commit atomically via BEGIN IMMEDIATE", () => {
    const store = new LocalStore(":memory:");
    try {
      const ch = store.createChannel({
        id: "tx-room",
        name: "TX Room",
        creatorId: "agent-a",
        memberIds: ["agent-b"],
      });
      expect(ch.id).toBe("tx-room");
      expect(store.listChannelMembers("tx-room").map((m) => m.principal_id).sort()).toEqual(["agent-a", "agent-b"]);

      const msg = store.appendMessage({
        channelId: "tx-room",
        senderId: "agent-a",
        senderName: "Agent A",
        senderType: "agent",
        content: "hello @agent-b",
      });
      expect(msg.mentioned_ids).toEqual(["agent-b"]);
      expect(store.getChannel("tx-room")?.updated_at).toBe(msg.timestamp);
    } finally {
      store.close();
    }
  });
});
