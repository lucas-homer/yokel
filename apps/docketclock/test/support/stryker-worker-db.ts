/**
 * Preloaded into every test process that StrykerJS starts (see stryker.config.json).
 *
 * The database suites drop and recreate the `public` schema, so two Stryker workers sharing one database
 * would wreck each other's runs. Stryker numbers its workers in STRYKER_MUTATOR_WORKER; this gives worker N
 * its own database, `<base>_w<N>`, creating it on first use. Without a DATABASE_URL it does nothing, and the
 * database suites skip or fail exactly as they do in a plain `pnpm test`.
 */
import postgres from "postgres";

const base = process.env.DATABASE_URL;
const worker = process.env.STRYKER_MUTATOR_WORKER;

if (base && worker !== undefined) {
  const url = new URL(base);
  const name = `${url.pathname.slice(1)}_w${worker}`;
  const admin = postgres(base, { max: 1, onnotice: () => {} });
  try {
    const [exists] =
      await admin`select 1 from pg_database where datname = ${name}`;
    if (!exists) await admin.unsafe(`create database "${name}"`);
  } catch (err) {
    // Two processes of the same worker can't race (a worker runs one test file at a time), but tolerate a
    // leftover "already exists" from an interrupted run.
    if (!String(err).includes("already exists")) throw err;
  } finally {
    await admin.end();
  }
  url.pathname = `/${name}`;
  process.env.DATABASE_URL = url.toString();
}
