/**
 * Turns StrykerJS's JSON report into what a pull request shows (docs/plans/quality-ladder.md, rung 6).
 *
 *   node --import tsx scripts/mutation-report.ts [--notes]
 *
 * Writes a score table to the job summary ($GITHUB_STEP_SUMMARY, or stdout outside Actions). With --notes
 * it also lists every uncaught change in the summary and prints one GitHub warning per source line, which
 * GitHub shows on that line in the PR's "Files changed" tab. The workflow passes --notes only when the run
 * covered just the PR's changed lines, so a full run doesn't annotate code the PR never touched.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

interface Position {
  line: number;
  column: number;
}
interface Mutant {
  mutatorName: string;
  replacement?: string;
  status: string;
  location: { start: Position; end: Position };
}
export interface Report {
  files: Record<string, { source: string; mutants: Mutant[] }>;
}

/** GitHub keeps only the first 10 warnings a step prints; the summary holds the full list. */
export const MAX_NOTES = 10;
const CHANGES_PER_NOTE = 3;
const PATH_PREFIX = "apps/docketclock/";

interface UncaughtLine {
  file: string;
  line: number;
  changes: string[];
}

/** Lines with at least one change no test caught, the lines with the most such changes first. */
export function uncaughtLines(report: Report): UncaughtLine[] {
  const byLine = new Map<string, UncaughtLine>();
  for (const [file, { source, mutants }] of Object.entries(report.files)) {
    const lines = source.split("\n");
    for (const m of mutants) {
      if (m.status !== "Survived" && m.status !== "NoCoverage") continue;
      const { line } = m.location.start;
      const key = `${file}:${line}`;
      const entry = byLine.get(key) ?? { file, line, changes: [] };
      const why = m.status === "NoCoverage" ? " (no test runs this line)" : "";
      entry.changes.push(
        `${oneLine(original(lines, m.location))} → ${oneLine(m.replacement ?? m.mutatorName)}${why}`,
      );
      byLine.set(key, entry);
    }
  }
  return [...byLine.values()].sort(
    (a, b) =>
      b.changes.length - a.changes.length ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
}

export function notes(report: Report): string[] {
  return uncaughtLines(report)
    .slice(0, MAX_NOTES)
    .map(({ file, line, changes }) => {
      const shown = changes.slice(0, CHANGES_PER_NOTE);
      const more = changes.length - shown.length;
      const message = [
        "Every test still passes with this line changed:",
        ...shown.map((c) => `  ${c}`),
        ...(more > 0 ? [`  and ${more} more (see the job summary)`] : []),
        "Add a test that fails on the change, or simplify the code if the change makes no difference.",
      ].join("\n");
      return `::warning file=${escapeProperty(PATH_PREFIX + file)},line=${line},title=No test catches a change here::${escapeData(message)}`;
    });
}

export function summary(report: Report, listUncaught: boolean): string {
  const rows = Object.entries(report.files).map(([file, { mutants }]) => {
    const count = (...statuses: string[]) =>
      mutants.filter((m) => statuses.includes(m.status)).length;
    const caught = count("Killed", "Timeout");
    const survived = count("Survived");
    const uncovered = count("NoCoverage");
    const total = caught + survived + uncovered;
    const score = total ? `${((100 * caught) / total).toFixed(1)}%` : "-";
    return `| ${file} | ${score} | ${caught} | ${survived} | ${uncovered} |`;
  });
  const out = [
    "| File | Score | Caught | Survived | No test runs it |",
    "|---|---|---|---|---|",
    ...rows,
  ];
  const uncaught = listUncaught ? uncaughtLines(report) : [];
  if (uncaught.length > 0) {
    out.push("", "### Changes no test caught", "");
    for (const { file, line, changes } of uncaught) {
      out.push(`**${file}:${line}**`, "", "```", ...changes, "```", "");
    }
  }
  return `${out.join("\n")}\n`;
}

/** The source text a mutant replaced. Stryker's lines and columns both start at 1. */
function original(lines: string[], { start, end }: Mutant["location"]): string {
  const picked = lines.slice(start.line - 1, end.line);
  const last = picked.length - 1;
  return picked
    .map((text, i) =>
      text.slice(
        i === 0 ? start.column - 1 : 0,
        i === last ? end.column - 1 : undefined,
      ),
    )
    .join("\n");
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? `${flat.slice(0, 159)}…` : flat;
}

// https://docs.github.com/actions/reference/workflow-commands-for-github-actions
function escapeData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const withNotes = process.argv.includes("--notes");
  const report = JSON.parse(
    readFileSync("reports/mutation/mutation.json", "utf8"),
  ) as Report;
  const text = summary(report, withNotes);
  const summaryFile = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryFile) appendFileSync(summaryFile, text);
  else console.log(text);
  if (withNotes) for (const note of notes(report)) console.log(note);
}
