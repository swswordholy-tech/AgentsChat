#!/usr/bin/env node
/**
 * Incremental path-aware preflight runner for AgentsChatProtocol.
 * Absorbed from Orca's `config/scripts/preflight/changed-checks/check-changed.mjs`.
 *
 * Usage:
 *   node scripts/check-changed.mjs                  # inspect working tree changes
 *   node scripts/check-changed.mjs --base main      # diff against main + working tree
 *   node scripts/check-changed.mjs --smoke          # include Electron smoke when desktop changed
 *   node scripts/check-changed.mjs --dry-run --json # print planned steps without executing
 *   node scripts/check-changed.mjs --files a.ts,b.ts
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGitStatusPorcelain, planChangedChecks } from "./lib/changed-check-planner.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function parseArgs(argv) {
  const opts = { base: null, files: null, dryRun: false, json: false, smoke: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--smoke") opts.smoke = true;
    else if (arg === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (arg === "--files" && argv[i + 1]) opts.files = argv[++i].split(",").filter(Boolean);
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/check-changed.mjs [--base <ref>] [--files a,b] [--smoke] [--dry-run] [--json]",
      );
      process.exit(0);
    }
  }
  return opts;
}

function collectChangedFiles(baseRef) {
  const files = new Set();
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (status.status !== 0) {
    throw new Error(`git status failed: ${status.stderr || status.status}`);
  }
  for (const f of parseGitStatusPorcelain(status.stdout)) files.add(f);

  if (baseRef) {
    const diff = spawnSync("git", ["diff", "--name-only", baseRef], { cwd: REPO_ROOT, encoding: "utf8" });
    if (diff.status !== 0) {
      throw new Error(`git diff --name-only ${baseRef} failed: ${diff.stderr || diff.status}`);
    }
    for (const line of diff.stdout.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  return [...files].sort();
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const changedFiles = opts.files ?? collectChangedFiles(opts.base);
  const plan = planChangedChecks(changedFiles, { includeSmoke: opts.smoke });

  if (opts.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`[check-changed] ${plan.files.length} changed file(s) -> scopes=[${plan.scopes.join(", ") || "none"}]`);
    if (plan.steps.length === 0) {
      console.log(`[check-changed] No code checks required (${plan.skippedReason ?? "clean"}).`);
      return;
    }
    for (const step of plan.steps) {
      console.log(`  - [${step.id}] (${step.cwd}) ${step.cmd} ${step.args.join(" ")}`);
    }
  }

  if (opts.dryRun || plan.steps.length === 0) return;

  for (const step of plan.steps) {
    const startedAt = Date.now();
    console.log(`\n[check-changed] >>> ${step.label} (${step.cwd}: ${step.cmd} ${step.args.join(" ")})`);
    const res = spawnSync(step.cmd, step.args, {
      cwd: resolve(REPO_ROOT, step.cwd),
      stdio: "inherit",
    });
    const elapsedMs = Date.now() - startedAt;
    if (res.status !== 0) {
      console.error(`[check-changed] FAILED: ${step.id} (exit ${res.status ?? 1}, ${elapsedMs}ms)`);
      process.exit(res.status ?? 1);
    }
    console.log(`[check-changed] PASS: ${step.id} (${elapsedMs}ms)`);
  }
  console.log(`\n[check-changed] All ${plan.steps.length} planned check(s) passed.`);
}

main();
