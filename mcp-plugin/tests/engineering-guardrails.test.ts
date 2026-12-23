import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const MCP_ROOT = join(import.meta.dir, "..");

function countLines(relPath: string): number {
  const content = readFileSync(join(MCP_ROOT, relPath), "utf8");
  if (!content) return 0;
  return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

describe("Orca-inspired MCP Plugin Engineering & Security Guardrails (M7)", () => {
  test("Guardrail 1: Orca-absorbed modules stay within strict non-increasing monotonic line ceilings", () => {
    const ceilings: Record<string, number> = {
      "src/lock-ownership.ts": 700,
      "src/heartbeat.ts": 385,
      "src/dedup.ts": 100,
      "src/credential-relay.ts": 540,
      "src/circuit-breaker.ts": 195,
      "connector/delivery-ledger.ts": 425,
      "connector/ws-backpressure.ts": 135,
      "codex/lock.ts": 160,
    };

    for (const [rel, maxLines] of Object.entries(ceilings)) {
      const actual = countLines(rel);
      expect(
        actual,
        `Module line ratchet exceeded in ${rel}: ${actual} lines > limit ${maxLines}`,
      ).toBeLessThanOrEqual(maxLines);
    }
  });

  test("Guardrail 2: security-sensitive identity, lock, auth, and delivery modules never use Math.random()", () => {
    const securityModules = [
      "src/lock-ownership.ts",
      "src/credential-relay.ts",
      "src/circuit-breaker.ts",
      "connector/delivery-ledger.ts",
      "connector/ws-backpressure.ts",
      "codex/lock.ts",
      "connector/auth.ts",
      "src/wake.ts",
    ];
    for (const rel of securityModules) {
      const src = readFileSync(join(MCP_ROOT, rel), "utf8");
      const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect(
        /\bMath\.random\s*\(/.test(stripped),
        `${rel} must use node:crypto rather than Math.random() for security-sensitive tokens/nonces/IDs.`,
      ).toBe(false);
    }
  });

  test("Guardrail 3: lock, heartbeat, dedup, and relay server helpers never depend on process.cwd() (Orca path-poisoning rule)", () => {
    const processModules = [
      "src/lock-ownership.ts",
      "src/credential-relay.ts",
      "src/circuit-breaker.ts",
      "src/heartbeat.ts",
      "src/dedup.ts",
      "connector/delivery-ledger.ts",
      "connector/ws-backpressure.ts",
      "codex/lock.ts",
      "connector/server.ts",
    ];
    for (const rel of processModules) {
      const src = readFileSync(join(MCP_ROOT, rel), "utf8");
      const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect(
        /\bprocess\.cwd\s*\(/.test(stripped),
        `${rel} must not depend on process.cwd() (prevents CWD binary/file path poisoning).`,
      ).toBe(false);
    }
  });
});
