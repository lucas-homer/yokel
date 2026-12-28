#!/usr/bin/env node
/**
 * Whole-repo check before the agent stops (Claude Code Stop hook, see .claude/settings.json).
 * Runs `pnpm typecheck` and `pnpm lint`, the same gates as CI, so cross-file breakage that the per-edit
 * check can't see (a changed signature, a removed export) is fixed before the work is called done.
 * Tests stay in CI and in the agent's own runs: they are too slow for every stop.
 *
 * Skips when nothing that the checks cover has changed in the working tree. If the checks still fail on a
 * stop that this hook already blocked once (stop_hook_active), it lets the agent stop and says so, rather
 * than looping; CI still gates the PR.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_LINES = 80;
const RELEVANT = /\.(?:[cm]?[jt]s|tsx|jsx|json|md|ya?ml)$/;

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  // run by hand: no stdin JSON
}

if (!existsSync(resolve(ROOT, "node_modules/.bin/oxlint"))) process.exit(0);

const status = spawnSync("git", ["status", "--porcelain"], {
  cwd: ROOT,
  encoding: "utf8",
});
const changed = (status.stdout ?? "")
  .split("\n")
  .map((l) => l.slice(3).trim())
  .filter((p) => p && RELEVANT.test(p));
if (changed.length === 0) process.exit(0);

const failures = [];
for (const script of ["typecheck", "lint"]) {
  const r = spawnSync("pnpm", [script], { cwd: ROOT, encoding: "utf8" });
  if (r.status !== 0) {
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`
      .split("\n")
      .filter((l) => /error|warning|\[warn\]|✗|×/i.test(l))
      .slice(0, MAX_LINES)
      .join("\n");
    failures.push(`pnpm ${script} failed:\n${out}`);
  }
}
if (failures.length === 0) process.exit(0);

const reason = `${failures.join("\n\n")}\n\nFix these before finishing (CI runs the same checks).`;
if (input.stop_hook_active === true) {
  // Already blocked once for this stop: report, don't loop.
  console.log(
    JSON.stringify({
      systemMessage: `Checks still failing after one retry:\n${reason}`,
    }),
  );
  process.exit(0);
}
console.log(JSON.stringify({ decision: "block", reason }));
process.exit(0);
