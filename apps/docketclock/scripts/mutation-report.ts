/**
 * Reads StrykerJS's JSON report (docs/plans/quality-ladder.md, rung 6). mutation-gate.ts uses it to fail a
 * branch; run directly, it writes the score table of a full run to the job summary:
 *
 *   node --import tsx scripts/mutation-report.ts
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { APP, APP_PREFIX } from "./mutation-scope.js";

interface Position {
  line: number;
  column: number;
}
interface Mutant {
  mutatorName: string;
  replacement?: string;
  status: string;
  statusReason?: string;
  location: { start: Position; end: Position };
}
export interface Report {
  files: Record<string, { source: string; mutants: Mutant[] }>;
}
/** One problem (or exception) on one source line. */
export interface Finding {
  file: string;
  line: number;
  details: string[];
}

export const REPORT_FILE = join(APP, "reports/mutation/mutation.json");
/** GitHub shows only the first 10 errors and the first 10 notices a step prints. */
export const MAX_ANNOTATIONS = 10;
const DETAILS_PER_ANNOTATION = 3;

export function readReport(): Report {
  return JSON.parse(readFileSync(REPORT_FILE, "utf8")) as Report;
}

/**
 * Lines with a change no test caught, the lines with the most such changes first. Anything that isn't
 * clearly caught or excepted counts, so a mutant whose tests crashed can't slip through as a pass.
 */
export function uncaught(report: Report): Finding[] {
  return byLine(report, (m, was) => {
    if (["Killed", "Timeout", "CompileError", "Ignored"].includes(m.status))
      return null;
    const why =
      m.status === "Survived"
        ? ""
        : m.status === "NoCoverage"
          ? " (no test runs this line)"
          : ` (${m.status}: the tests could not judge this change)`;
    return `${was} → ${oneLine(m.replacement ?? m.mutatorName) || "(removed)"}${why}`;
  });
}

/** Lines whose changes were skipped by a `// Stryker disable next-line` comment, with its reason. */
export function exceptions(report: Report): Finding[] {
  return byLine(report, (m) =>
    m.status === "Ignored"
      ? `${m.mutatorName}: ${m.statusReason ?? "no reason given"}`
      : null,
  );
}

/**
 * An exception must name the mutators it skips and say why, on the line above the code:
 *   // Stryker disable next-line EqualityOperator: equal dates were already returned above
 * `all`, a missing reason, and block or whole-file disables are findings.
 */
export function badExceptions(file: string, source: string): Finding[] {
  return source.split("\n").flatMap((text, i) => {
    if (!/Stryker\s+disable/i.test(text)) return [];
    const ok =
      /^\s*\/\/ Stryker disable next-line ([a-zA-Z]+(?:, ?[a-zA-Z]+)*): *\S.{9,}$/.exec(
        text,
      );
    if (ok && !/\ball\b/i.test(ok[1]!)) return [];
    return [{ file, line: i + 1, details: [text.trim()] }];
  });
}

export function scoreTable(report: Report): string {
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
  return [
    "| File | Score | Caught | Survived | No test runs it |",
    "|---|---|---|---|---|",
    ...rows,
    "",
  ].join("\n");
}

export function findingList(title: string, findings: Finding[]): string {
  if (findings.length === 0) return "";
  return [
    `### ${title}`,
    "",
    ...findings.flatMap(({ file, line, details }) => [
      `**${file}:${line}**`,
      "",
      "```",
      ...details,
      "```",
      "",
    ]),
  ].join("\n");
}

/** GitHub workflow commands, which GitHub shows on the line in the PR's "Files changed" tab. */
export function annotations(
  level: "error" | "notice",
  title: string,
  findings: Finding[],
  advice: string,
): string[] {
  return findings.slice(0, MAX_ANNOTATIONS).map(({ file, line, details }) => {
    const shown = details.slice(0, DETAILS_PER_ANNOTATION);
    const more = details.length - shown.length;
    const message = [
      ...shown,
      ...(more > 0 ? [`and ${more} more (see the job summary)`] : []),
      ...(advice ? [advice] : []),
    ].join("\n");
    return `::${level} file=${escapeProperty(APP_PREFIX + file)},line=${line},title=${escapeProperty(title)}::${escapeData(message)}`;
  });
}

export function writeSummary(text: string): void {
  const file = process.env["GITHUB_STEP_SUMMARY"];
  if (file) appendFileSync(file, `${text}\n`);
}

function byLine(
  report: Report,
  describe: (mutant: Mutant, original: string) => string | null,
): Finding[] {
  const found = new Map<string, Finding>();
  for (const [file, { source, mutants }] of Object.entries(report.files)) {
    const lines = source.split("\n");
    for (const m of mutants) {
      const detail = describe(m, oneLine(original(lines, m.location)));
      if (detail === null) continue;
      const { line } = m.location.start;
      const key = `${file}:${line}`;
      const finding = found.get(key) ?? { file, line, details: [] };
      if (!finding.details.includes(detail)) finding.details.push(detail);
      found.set(key, finding);
    }
  }
  return [...found.values()].sort(
    (a, b) =>
      b.details.length - a.details.length ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );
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
  const table = scoreTable(readReport());
  console.log(table);
  writeSummary(table);
}
