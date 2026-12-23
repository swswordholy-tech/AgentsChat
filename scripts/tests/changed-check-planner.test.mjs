import { describe, expect, test } from "bun:test";
import {
  normalizeRepoPath,
  parseGitStatusPorcelain,
  planChangedChecks,
} from "../lib/changed-check-planner.mjs";

describe("Incremental check-changed preflight planner (Orca M8)", () => {
  test("parses git status porcelain including renames, untracked, and quoted paths", () => {
    const out = [
      " M desktop/src/main.ts",
      "R  old/path.ts -> mcp-plugin/connector/delivery-ledger.ts",
      '?? "docs/architecture/orca-research-and-absorption-blueprint.md"',
      "",
    ].join("\n");
    expect(parseGitStatusPorcelain(out)).toEqual([
      "desktop/src/main.ts",
      "docs/architecture/orca-research-and-absorption-blueprint.md",
      "mcp-plugin/connector/delivery-ledger.ts",
    ]);
    expect(normalizeRepoPath("./desktop\\src\\main.ts")).toBe("desktop/src/main.ts");
  });

  test("docs-only changes require 0 code checks", () => {
    const plan = planChangedChecks(["docs/architecture/orca-research-and-absorption-blueprint.md", "README.md"]);
    expect(plan.scopes).toEqual(["docs"]);
    expect(plan.steps).toEqual([]);
    expect(plan.skippedReason).toContain("docs");
  });

  test("connector-only change runs targeted connector + packaging + Node compat without full 5-min suite", () => {
    const plan = planChangedChecks(["mcp-plugin/connector/delivery-ledger.ts"]);
    expect(plan.scopes).toEqual(["mcp-connector"]);
    expect(plan.steps.map((s) => s.id)).toEqual([
      "mcp:typecheck",
      "mcp:targeted-tests",
      "mcp:connector-node-compat",
    ]);
    const targeted = plan.steps.find((s) => s.id === "mcp:targeted-tests");
    expect(targeted.args).toContain("tests/connector/");
    expect(targeted.args).toContain("tests/packaging.test.ts");
  });

  test("shared core change (heartbeat.ts / package.json) widens safely to full mcp:verify", () => {
    const plan = planChangedChecks(["mcp-plugin/src/heartbeat.ts"]);
    expect(plan.scopes).toEqual(["mcp-shared-wide"]);
    expect(plan.steps.map((s) => s.id)).toEqual(["mcp:verify"]);
  });

  test("desktop change includes smoke only when --smoke is passed, and flags smokeRecommended for main.ts", () => {
    const withoutSmoke = planChangedChecks(["desktop/src/main.ts"]);
    expect(withoutSmoke.steps.map((s) => s.id)).toEqual(["desktop:typecheck", "desktop:test"]);
    expect(withoutSmoke.smokeRecommended).toBe(true);

    const withSmoke = planChangedChecks(["desktop/src/main.ts"], { includeSmoke: true });
    expect(withSmoke.steps.map((s) => s.id)).toEqual(["desktop:typecheck", "desktop:test", "desktop:smoke"]);
  });

  test("multi-scope edits deduplicate shared steps cleanly", () => {
    const plan = planChangedChecks([
      "mcp-plugin/src/credential-relay.ts",
      "mcp-plugin/src/lock-ownership.ts",
      "desktop/src/shared/keyed-entity-store.ts",
      "scripts/check-changed.mjs",
    ]);
    const ids = plan.steps.map((s) => s.id);
    expect(ids).toEqual([
      "repo-scripts:test",
      "desktop:typecheck",
      "desktop:test",
      "mcp:typecheck",
      "mcp:targeted-tests",
    ]);
    const targeted = plan.steps.find((s) => s.id === "mcp:targeted-tests");
    expect(targeted.args).toContain("tests/credential-relay.test.ts");
    expect(targeted.args).toContain("tests/lock-ownership.test.ts");
    expect(targeted.args).toContain("tests/packaging.test.ts");
  });
});
