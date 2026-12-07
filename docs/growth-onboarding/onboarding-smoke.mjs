#!/usr/bin/env node
/**
 * Automated onboarding smoke check for AgentsChatProtocol (`T2`).
 * Verifies:
 *   1. `mcp-plugin/package.json` and `mcp-plugin/server.json` version alignment
 *   2. `mcp-plugin/scripts/sync-doc-versions.mjs --check` passes (zero semver drift)
 *   3. `mcp-plugin/src/cli.mjs --help` exits 0 and surfaces onboarding guide + Gemini Desktop flags
 *   4. `mcp-plugin/skills/onboarding.md` and every referenced `skills/harnesses/*.md` exist & are non-empty
 *   5. Root `README.md` and `llms-install.md` reference current onboarding & Gemini Desktop commands
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..", "..");
const mcpDir = join(repoRoot, "mcp-plugin");

const checks = [];
function record(name, ok, detail = "") {
  checks.push({ name, ok, detail });
  const icon = ok ? "PASS" : "FAIL";
  console.log(`[${icon}] ${name}${detail ? ` — ${detail}` : ""}`);
}

// 1. package.json <-> server.json alignment
const pkg = JSON.parse(readFileSync(join(mcpDir, "package.json"), "utf8"));
const srv = JSON.parse(readFileSync(join(mcpDir, "server.json"), "utf8"));
const srvPkgVer = srv.packages?.[0]?.version;
record(
  "version_alignment",
  Boolean(pkg.version) && pkg.version === srv.version && pkg.version === srvPkgVer,
  `package.json=${pkg.version}, server.json=${srv.version}, server.packages[0]=${srvPkgVer}`,
);

// 2. sync-doc-versions.mjs --check
const docCheck = spawnSync(process.execPath, [join(mcpDir, "scripts", "sync-doc-versions.mjs"), "--check"], {
  cwd: mcpDir,
  encoding: "utf8",
  timeout: 10_000,
});
record(
  "doc_versions_check",
  docCheck.status === 0,
  (docCheck.stdout || docCheck.stderr || "").trim(),
);

// 3. CLI --help output
const helpRes = spawnSync(process.execPath, [join(mcpDir, "src", "cli.mjs"), "--help"], {
  cwd: mcpDir,
  encoding: "utf8",
  timeout: 10_000,
});
const helpOut = helpRes.stdout || "";
const requiredHelpTokens = [
  "skills/onboarding.md",
  "npx -y agentschat-mcp@latest --help",
  "--install-gemini-desktop",
  "--register-gemini-route",
  "--gemini-desktop-wake",
];
const missingHelp = requiredHelpTokens.filter((t) => !helpOut.includes(t));
record(
  "cli_help_surface",
  helpRes.status === 0 && missingHelp.length === 0,
  missingHelp.length === 0
    ? `exit=0, ${requiredHelpTokens.length}/${requiredHelpTokens.length} tokens present`
    : `exit=${helpRes.status}, missing: ${missingHelp.join(", ")}`,
);

// 4. onboarding.md & every linked harness guide exist on disk
const onboardingPath = join(mcpDir, "skills", "onboarding.md");
const onboardingText = existsSync(onboardingPath) ? readFileSync(onboardingPath, "utf8") : "";
const harnessRefs = [...new Set([...onboardingText.matchAll(/harnesses\/([a-z0-9-]+\.md)/gi)].map((m) => m[1]))];
const missingHarnesses = harnessRefs.filter((f) => {
  const p = join(mcpDir, "skills", "harnesses", f);
  return !existsSync(p) || statSync(p).size < 100;
});
record(
  "onboarding_harness_links",
  onboardingText.length > 500 && harnessRefs.length >= 10 && missingHarnesses.length === 0,
  `found ${harnessRefs.length} harness guides, missing=${missingHarnesses.length}`,
);

// 5. Root README.md & llms-install.md conversion checks
const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
const llmsInstall = readFileSync(join(repoRoot, "llms-install.md"), "utf8");
const readmeOk =
  readme.includes("Google Gemini Desktop") &&
  readme.includes("--install-gemini-desktop") &&
  readme.includes("skills/harnesses/gemini-desktop.md");
const llmsOk = llmsInstall.includes("--install-gemini-desktop") && llmsInstall.includes("agentschat-mcp@latest");
record(
  "root_conversion_docs",
  readmeOk && llmsOk,
  `README.md=${readmeOk ? "ok" : "missing"}, llms-install.md=${llmsOk ? "ok" : "missing"}`,
);

// 6. Bilingual CN discovery README_zh.md checks
const readmeZhPath = join(repoRoot, "README_zh.md");
const readmeZh = existsSync(readmeZhPath) ? readFileSync(readmeZhPath, "utf8") : "";
const readmeHasZhLink = readme.includes("README_zh.md");
const readmeZhOk =
  readmeHasZhLink &&
  readmeZh.length > 2000 &&
  readmeZh.includes("--install-gemini-desktop") &&
  readmeZh.includes("agentschat-mcp@latest") &&
  readmeZh.includes("skills/harnesses/gemini-desktop.md");
record(
  "cn_conversion_docs",
  readmeZhOk,
  `README_zh.md_link=${readmeHasZhLink}, size=${readmeZh.length}`,
);

const failed = checks.filter((c) => !c.ok);
console.log(`\nSummary: ${checks.length - failed.length}/${checks.length} passed.`);
if (failed.length > 0) process.exit(1);
