/**
 * Path-Aware Incremental Preflight Planner (absorbed from Orca's `check-changed.mjs`).
 *
 * Maps changed repo paths to the minimal, fail-safe set of typecheck + test +
 * smoke commands so routine edits verify in seconds instead of running every
 * 5-minute end-to-end suite unnecessarily, while shared/core edits widen
 * automatically to all dependent suites.
 *
 * Pure zero-dependency ESM module.
 */

export function normalizeRepoPath(raw) {
  if (typeof raw !== "string") return "";
  let p = raw.trim();
  if (!p) return "";
  if (p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
  }
  p = p.replace(/\\/g, "/").replace(/^\.\//, "");
  return p;
}

/** Parse `git status --porcelain` lines into repo-relative changed paths. */
export function parseGitStatusPorcelain(output) {
  const files = new Set();
  for (const rawLine of String(output ?? "").split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let rest = rawLine.slice(3).trim();
    if (rest.includes(" -> ")) {
      rest = rest.split(" -> ").pop().trim();
    }
    const norm = normalizeRepoPath(rest);
    if (norm) files.add(norm);
  }
  return [...files].sort();
}

const MCP_SHARED_WIDE_FILES = new Set([
  "mcp-plugin/package.json",
  "mcp-plugin/tsconfig.json",
  "mcp-plugin/scripts/build.mjs",
  "mcp-plugin/src/heartbeat.ts",
  "mcp-plugin/src/dedup.ts",
  "mcp-plugin/src/redact.ts",
]);

const MCP_DOC_FILES = [
  "mcp-plugin/README.md",
  "mcp-plugin/CHANGELOG.md",
  "mcp-plugin/skills/",
];

const DESKTOP_SMOKE_TRIGGERS = new Set([
  "desktop/src/main.ts",
  "desktop/src/activation-policy.ts",
  "desktop/src/smoke-runner.ts",
  "desktop/scripts/smoke-electron.mjs",
]);

function isMarkdownOrPureDoc(file) {
  return (
    file.startsWith("docs/") ||
    file === "README.md" ||
    file === "README_zh.md" ||
    file === "SECURITY.md" ||
    file === "LICENSE" ||
    file === ".gitignore"
  );
}

/**
 * Plan the minimal fail-safe verification pipeline for a set of changed files.
 * @param {readonly string[]} rawFiles
 * @param {{ includeSmoke?: boolean }} [opts]
 */
export function planChangedChecks(rawFiles, opts = {}) {
  const files = [...new Set((rawFiles ?? []).map(normalizeRepoPath).filter(Boolean))].sort();
  if (files.length === 0) {
    return { files: [], scopes: [], steps: [], skippedReason: "no changed files" };
  }

  const scopes = new Set();
  const targetedMcpTests = new Set();
  let needsMcpTypecheck = false;
  let needsMcpBuild = false;
  let needsMcpDocs = false;
  let needsMcpPackaging = false;
  let needsMcpFull = false;
  let needsDesktop = false;
  let needsDesktopSmoke = false;
  let smokeRecommended = false;
  let needsRepoScripts = false;

  for (const file of files) {
    if (isMarkdownOrPureDoc(file)) {
      scopes.add("docs");
      continue;
    }

    if (file.startsWith("scripts/")) {
      scopes.add("repo-scripts");
      needsRepoScripts = true;
      continue;
    }

    if (file.startsWith("desktop/")) {
      scopes.add("desktop");
      needsDesktop = true;
      if (DESKTOP_SMOKE_TRIGGERS.has(file)) smokeRecommended = true;
      if (opts.includeSmoke) needsDesktopSmoke = true;
      continue;
    }

    if (file.startsWith("mcp-plugin/")) {
      if (MCP_SHARED_WIDE_FILES.has(file)) {
        scopes.add("mcp-shared-wide");
        needsMcpTypecheck = true;
        needsMcpBuild = true;
        needsMcpDocs = true;
        needsMcpPackaging = true;
        needsMcpFull = true;
        continue;
      }
      if (MCP_DOC_FILES.some((prefix) => file === prefix || file.startsWith(prefix))) {
        scopes.add("mcp-docs");
        needsMcpDocs = true;
        targetedMcpTests.add("tests/doc-versions.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/connector/") || file.startsWith("mcp-plugin/tests/connector/")) {
        scopes.add("mcp-connector");
        needsMcpTypecheck = true;
        needsMcpPackaging = true;
        targetedMcpTests.add("tests/connector/");
        targetedMcpTests.add("tests/engineering-guardrails.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/codex/") || /^mcp-plugin\/tests\/codex.*\.test\.ts$/.test(file)) {
        scopes.add("mcp-codex");
        needsMcpTypecheck = true;
        targetedMcpTests.add("tests/codex-bots.test.ts");
        targetedMcpTests.add("tests/codex-model.test.ts");
        targetedMcpTests.add("tests/codex-loop-grants.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/dsh/")) {
        scopes.add("mcp-dsh");
        needsMcpTypecheck = true;
        targetedMcpTests.add("dsh/tests/");
        continue;
      }
      if (file.startsWith("mcp-plugin/muse/")) {
        scopes.add("mcp-muse");
        continue;
      }
      if (file.startsWith("mcp-plugin/dist/")) {
        scopes.add("mcp-dist");
        needsMcpPackaging = true;
        continue;
      }
      if (file.startsWith("mcp-plugin/src/lock-ownership.ts") || file.startsWith("mcp-plugin/tests/lock-ownership.test.ts")) {
        scopes.add("mcp-lock-ownership");
        needsMcpTypecheck = true;
        needsMcpPackaging = true;
        targetedMcpTests.add("tests/lock-ownership.test.ts");
        targetedMcpTests.add("tests/engineering-guardrails.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/src/credential-relay.ts") || file.startsWith("mcp-plugin/tests/credential-relay.test.ts")) {
        scopes.add("mcp-credential-relay");
        needsMcpTypecheck = true;
        needsMcpPackaging = true;
        targetedMcpTests.add("tests/credential-relay.test.ts");
        targetedMcpTests.add("tests/engineering-guardrails.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/src/circuit-breaker.ts") || file.startsWith("mcp-plugin/tests/circuit-breaker.test.ts")) {
        scopes.add("mcp-circuit-breaker");
        needsMcpTypecheck = true;
        needsMcpPackaging = true;
        targetedMcpTests.add("tests/circuit-breaker.test.ts");
        targetedMcpTests.add("tests/engineering-guardrails.test.ts");
        continue;
      }
      if (file.startsWith("mcp-plugin/tests/engineering-guardrails.test.ts")) {
        scopes.add("mcp-guardrails");
        needsMcpTypecheck = true;
        targetedMcpTests.add("tests/engineering-guardrails.test.ts");
        continue;
      }
      // Any other mcp-plugin source/test change widens safely to full mcp-plugin verification.
      scopes.add("mcp-core");
      needsMcpTypecheck = true;
      needsMcpBuild = true;
      needsMcpPackaging = true;
      needsMcpFull = true;
      continue;
    }

    scopes.add("other");
  }

  const steps = [];
  const pushStep = (step) => {
    if (!steps.some((s) => s.id === step.id)) steps.push(step);
  };

  if (needsRepoScripts) {
    pushStep({
      id: "repo-scripts:test",
      label: "Repo preflight planner tests",
      cwd: ".",
      cmd: "bun",
      args: ["test", "./scripts/tests/"],
    });
  }

  if (needsDesktop) {
    pushStep({
      id: "desktop:typecheck",
      label: "Desktop TypeScript check",
      cwd: "desktop",
      cmd: "npm",
      args: ["run", "typecheck"],
    });
    pushStep({
      id: "desktop:test",
      label: "Desktop unit & guardrail tests",
      cwd: "desktop",
      cmd: "bun",
      args: ["test", "./tests/"],
    });
    if (needsDesktopSmoke) {
      pushStep({
        id: "desktop:smoke",
        label: "Desktop hidden-window Electron smoke",
        cwd: "desktop",
        cmd: "npm",
        args: ["run", "smoke:electron"],
      });
    }
  }

  if (needsMcpFull) {
    pushStep({
      id: "mcp:verify",
      label: "MCP plugin full verify",
      cwd: "mcp-plugin",
      cmd: "bun",
      args: ["run", "verify"],
    });
  } else {
    if (needsMcpBuild) {
      pushStep({
        id: "mcp:build",
        label: "MCP plugin bundle build",
        cwd: "mcp-plugin",
        cmd: "bun",
        args: ["run", "build"],
      });
    }
    if (needsMcpDocs) {
      pushStep({
        id: "mcp:check-docs",
        label: "MCP plugin version & doc sync",
        cwd: "mcp-plugin",
        cmd: "bun",
        args: ["run", "check:docs"],
      });
    }
    if (needsMcpTypecheck) {
      pushStep({
        id: "mcp:typecheck",
        label: "MCP plugin TypeScript check",
        cwd: "mcp-plugin",
        cmd: "bun",
        args: ["run", "typecheck"],
      });
    }
    if (needsMcpPackaging) {
      targetedMcpTests.add("tests/packaging.test.ts");
    }
    if (targetedMcpTests.size > 0) {
      pushStep({
        id: "mcp:targeted-tests",
        label: "MCP plugin targeted tests",
        cwd: "mcp-plugin",
        cmd: "bun",
        args: ["test", ...[...targetedMcpTests].sort()],
      });
    }
    if (scopes.has("mcp-connector")) {
      pushStep({
        id: "mcp:connector-node-compat",
        label: "Connector Node bundle close-code test",
        cwd: "mcp-plugin",
        cmd: "node",
        args: ["--test", "tests/connector/close-code.node.test.mjs"],
      });
    }
    if (scopes.has("mcp-muse")) {
      pushStep({
        id: "mcp:muse-tests",
        label: "Muse Node test suite",
        cwd: "mcp-plugin",
        cmd: "node",
        args: ["--experimental-strip-types", "--test", "muse/tests/*.test.mjs"],
      });
    }
  }

  return {
    files,
    scopes: [...scopes].sort(),
    steps,
    ...(smokeRecommended ? { smokeRecommended: true } : {}),
    ...(steps.length === 0 ? { skippedReason: "docs/non-code changes only" } : {}),
  };
}
