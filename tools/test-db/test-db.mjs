#!/usr/bin/env node
/**
 * A throwaway Postgres 18 for the database tests, the same major version as CI and production (Neon).
 *
 * The server comes from the @embedded-postgres/<platform> npm packages, pinned in tools/test-db/package.json
 * and the lockfile, so every machine that runs `pnpm install` (a Mac, a cloud agent's container) gets the same
 * Postgres without Docker, Homebrew or apt. CI keeps its own postgres:18 service.
 *
 *   pnpm db:test          start it (if needed) and print the DATABASE_URL to use
 *   pnpm db:test url      print the DATABASE_URL
 *   pnpm db:test stop     stop it (the data stays in .pgdata/; delete that folder to start clean)
 *   pnpm test:db          start it, then run the DocketClock test suite against it
 *   pnpm mutate:changed   start it, then run the mutation gate on the lines this branch changes
 *
 * The database suites drop and recreate the public schema, so this server holds nothing worth keeping.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const DATA = join(ROOT, ".pgdata", "18");
const PORT = 54318; // off 5432, so it never collides with a Postgres already on the machine
const DATABASE = "docketclock_test";
const URL = `postgres://postgres:postgres@localhost:${PORT}/${DATABASE}`;
const MAJOR = "18";

const pkg = `@embedded-postgres/${process.platform}-${process.arch}`;
let bin;
try {
  bin = await import(pkg);
} catch {
  fail(
    `${pkg} is not installed. Run \`pnpm install\`; if this platform has no package, use a Postgres ${MAJOR} you install yourself and set DATABASE_URL.`,
  );
}
const pkgRoot = dirname(dirname(dirname(bin.pg_ctl))); // <pkg>/native/bin/pg_ctl
hydrateSymlinks();

// initdb and postgres refuse to run as root. In a container where we are root, run them as the
// "postgres" OS user, which the distro's Postgres packages (and most CI images) create.
const asRoot = process.getuid?.() === 0;

const cmd = process.argv[2] ?? "start";
if (cmd === "url") {
  console.log(URL);
} else if (cmd === "stop") {
  if (running()) run(bin.pg_ctl, ["-D", DATA, "-m", "fast", "stop"]);
  console.log("Postgres 18 test server stopped.");
} else if (cmd === "start" || cmd === "run" || cmd === "mutate") {
  start();
  if (cmd === "start") {
    console.log(`Postgres ${MAJOR} test server is up.\nDATABASE_URL=${URL}`);
  } else {
    const script = cmd === "run" ? "test" : "mutate:changed";
    const r = spawnSync(
      "pnpm",
      ["--filter", "@yokel/docketclock", script, ...process.argv.slice(3)],
      {
        cwd: ROOT,
        stdio: "inherit",
        env: { ...process.env, DATABASE_URL: URL },
      },
    );
    process.exit(r.status ?? 1);
  }
} else {
  fail(`unknown command "${cmd}" (use start, url, stop, run or mutate)`);
}

function start() {
  if (!existsSync(join(DATA, "PG_VERSION"))) init();
  const version = readFileSync(join(DATA, "PG_VERSION"), "utf8").trim();
  if (version !== MAJOR)
    fail(
      `${DATA} holds a Postgres ${version} cluster. Delete it and run again.`,
    );
  if (running()) return;
  const log = join(DATA, "server.log");
  run(bin.pg_ctl, [
    "-D",
    DATA,
    "-l",
    log,
    "-w",
    "-o",
    `-p ${PORT} -c listen_addresses=localhost -k ${DATA}`,
    "start",
  ]);
}

function init() {
  mkdirSync(DATA, { recursive: true });
  const pwfile = join(tmpdir(), `yokel-pg-pw-${process.pid}`);
  writeFileSync(pwfile, "postgres\n");
  chmodSync(pwfile, 0o644);
  if (asRoot) run("chown", ["-R", "postgres", DATA], { root: true });
  try {
    run(bin.initdb, [
      "-D",
      DATA,
      "-U",
      "postgres",
      `--pwfile=${pwfile}`,
      "-A",
      "scram-sha-256",
      "-E",
      "UTF8",
      "--no-instructions",
    ]);
  } finally {
    rmSync(pwfile, { force: true });
  }
  // Create the test database in single-user mode, before the server ever starts (no client needed).
  run(bin.postgres, ["--single", "-D", DATA, "postgres"], {
    input: `CREATE DATABASE ${DATABASE};\n`,
  });
}

function running() {
  if (!existsSync(join(DATA, "PG_VERSION"))) return false;
  return run(bin.pg_ctl, ["-D", DATA, "status"], { check: false }).status === 0;
}

function run(file, args, opts = {}) {
  const [f, a] =
    asRoot && !opts.root
      ? ["runuser", ["-u", "postgres", "--", file, ...args]]
      : [file, args];
  const r = spawnSync(f, a, {
    input: opts.input,
    stdio: [opts.input ? "pipe" : "ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (opts.check !== false && r.status !== 0)
    fail(`${basename(file)} failed:\n${r.stderr || r.stdout || r.error}`);
  return r;
}

/** The packages ship their shared-library symlinks as a list; pnpm doesn't run their postinstall. */
function hydrateSymlinks() {
  const list = join(pkgRoot, "native", "pg-symlinks.json");
  if (!existsSync(list)) return;
  for (const { source, target } of JSON.parse(readFileSync(list, "utf8"))) {
    const link = join(pkgRoot, target);
    if (!existsSync(link)) symlinkSync(basename(source), link);
  }
}

function fail(msg) {
  console.error(`db:test: ${msg}`);
  process.exit(1);
}
