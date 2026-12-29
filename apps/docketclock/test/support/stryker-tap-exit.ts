/**
 * Preloaded into every test process that StrykerJS starts (see stryker.config.json).
 *
 * Most suites here are plain scripts: they print PASS/FAIL lines and exit non-zero on a broken expectation.
 * Stryker's tap runner reads TAP, and treats a non-zero exit without TAP as an error in the run rather than
 * a test that caught the mutant. So when a file prints no TAP of its own, this reports the whole file as one
 * TAP test whose result is its exit code. Files written with node:test print their own TAP and are left alone.
 */
import { writeSync } from "node:fs";
import { basename } from "node:path";

let printedTap = false;
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...rest: never[]) => {
  if (!printedTap && String(chunk).includes("TAP version")) printedTap = true;
  return write(chunk, ...rest);
}) as typeof process.stdout.write;

process.on("exit", (code) => {
  if (printedTap) return;
  const name = basename(process.argv[1] ?? "test file");
  // Synchronous: asynchronous writes to a pipe may be dropped once the process is exiting.
  writeSync(
    1,
    `\nTAP version 13\n1..1\n${code === 0 ? "ok" : "not ok"} 1 - ${name}\n`,
  );
});
