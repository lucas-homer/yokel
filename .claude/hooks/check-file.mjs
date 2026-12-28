#!/usr/bin/env node
/**
 * Fast per-file check, run after every agent edit (Claude Code PostToolUse hook, see .claude/settings.json).
 * Any other agent or a person can run it the same way: `pnpm check:file <path> [...]`.
 *
 * For each edited file:
 *   1. prettier --write (formatting is never worth a round trip, so it is fixed, not reported);
 *   2. for TypeScript/JavaScript under apps/, packages/ or infra/: oxlint with type-aware rules AND
 *      TypeScript compiler diagnostics (--type-check), about 1 s. Findings are reported, never auto-fixed:
 *      an autofix in a test can weaken an assertion (docs/plans/quality-ladder.md).
 *
 * As a hook it reads the tool call as JSON on stdin and exits 2 with the findings on stderr, which Claude
 * Code shows to the agent so it fixes them in the same turn. This only sees errors in the edited file;
 * breakage in other files (a changed signature) is caught by check-all.mjs when the agent stops.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = resolve(ROOT, "node_modules/.bin");
const MAX_LINES = 60;

const LINTED_DIRS = ["apps/", "packages/", "infra/"];
const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const FORMATTED = /\.(?:[cm]?[jt]s|tsx|jsx|json|md|ya?ml|css|html)$/;

function filesFromStdin() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return [];
  }
  const ti = input?.tool_input ?? {};
  const paths = [ti.file_path, ti.notebook_path].filter(
    (p) => typeof p === "string",
  );
  return paths;
}

function run(bin, args) {
  const r = spawnSync(resolve(BIN, bin), args, { cwd: ROOT, encoding: "utf8" });
  return { status: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

const fromArgs = process.argv.slice(2);
const asHook = fromArgs.length === 0;
const files = (asHook ? filesFromStdin() : fromArgs)
  .map((p) => (isAbsolute(p) ? p : resolve(process.cwd(), p)))
  .map((abs) => relative(ROOT, abs))
  .filter((rel) => !rel.startsWith("..") && existsSync(resolve(ROOT, rel)))
  .filter((rel) => !rel.split("/").includes("node_modules"));

if (files.length === 0) process.exit(0);
if (!existsSync(resolve(BIN, "oxlint"))) {
  // No install here (e.g. a fresh clone): say so once, never block the edit.
  console.error(
    "check-file: node_modules missing; run pnpm install to enable edit checks",
  );
  process.exit(0);
}

const toFormat = files.filter((f) => FORMATTED.test(f));
if (toFormat.length > 0)
  run("prettier", ["--write", "--log-level=silent", ...toFormat]);

const toLint = files.filter(
  (f) => CODE.test(f) && LINTED_DIRS.some((d) => f.startsWith(d)),
);
if (toLint.length === 0) process.exit(0);

const lint = run("oxlint", [
  "--type-aware",
  "--type-check",
  "--deny-warnings",
  "--format=unix",
  ...toLint,
]);
if (lint.status === 0) process.exit(0);

const findings = lint.out.split("\n").filter((l) => /^\S+:\d+:\d+:/.test(l));
const shown = findings.slice(0, MAX_LINES);
const more =
  findings.length > shown.length
    ? `\n…and ${findings.length - shown.length} more`
    : "";
const body = shown.length > 0 ? shown.join("\n") : lint.out.trim();
console.error(
  `Lint/type errors in ${toLint.join(", ")} (fix them now; do not disable the rule):\n${body}${more}`,
);
process.exit(2);
