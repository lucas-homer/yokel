/**
 * What a branch changes, as mutation testing sees it (docs/plans/quality-ladder.md, rung 6). Used by
 * mutation-gate.ts, which tests only the changed lines of the core files and leaves the rest of the core
 * to the weekly full run.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The app's path from the repo root, as git and GitHub name its files. */
export const APP_PREFIX = "apps/docketclock/";

// Changes to any of these alter how every mutant is judged, so CI re-runs the whole core.
const SETUP = new Set([
  `${APP_PREFIX}stryker.config.json`,
  `${APP_PREFIX}test/support/stryker-worker-db.ts`,
  `${APP_PREFIX}test/support/stryker-tap-exit.ts`,
  `${APP_PREFIX}scripts/mutation-gate.ts`,
  `${APP_PREFIX}scripts/mutation-report.ts`,
  `${APP_PREFIX}scripts/mutation-scope.ts`,
  ".github/workflows/mutation.yml",
]);

export interface Scope {
  /** Changed line ranges in the core files, as Stryker's --mutate takes them: `src/a.ts:40-52`. */
  ranges: string[];
  /** The mutation setup itself changed. */
  setupChanged: boolean;
}

/** Compares the working tree (tracked files, committed or not) with where the branch left `base`. */
export function changedSince(base: string): Scope {
  const forkPoint = git("merge-base", base, "HEAD").trim();
  return parseDiff(
    git("diff", "--unified=0", "--no-color", "--no-ext-diff", forkPoint),
    mutateGlobs(),
  );
}

export function parseDiff(diff: string, globs: string[]): Scope {
  const ranges: string[] = [];
  let setupChanged = false;
  let file = "";
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/.* b\/(.*)$/.exec(line);
    if (header) {
      file = header[1]!;
      setupChanged ||= SETUP.has(file);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunk || !file.startsWith(APP_PREFIX)) continue;
    const appFile = file.slice(APP_PREFIX.length);
    if (!globs.some((glob) => matches(appFile, glob))) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count === 0) continue; // a pure deletion leaves no line to mutate
    ranges.push(`${appFile}:${start}-${start + count - 1}`);
  }
  return { ranges, setupChanged };
}

/** Every core file, by path from the app folder. */
export function coreFiles(): string[] {
  const globs = mutateGlobs();
  return git("ls-files", "src")
    .split("\n")
    .filter((f) => globs.some((glob) => matches(f, glob)));
}

function mutateGlobs(): string[] {
  const config = JSON.parse(
    readFileSync(join(APP, "stryker.config.json"), "utf8"),
  ) as { mutate: string[] };
  return config.mutate;
}

/** The two glob shapes stryker.config.json uses: an exact path, or `dir/*.ts`. */
function matches(path: string, glob: string): boolean {
  if (!glob.includes("*")) return path === glob;
  const [dir, ext] = glob.split("*") as [string, string];
  return (
    path.startsWith(dir) &&
    path.endsWith(ext) &&
    !path.slice(dir.length).includes("/")
  );
}

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: APP,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}
