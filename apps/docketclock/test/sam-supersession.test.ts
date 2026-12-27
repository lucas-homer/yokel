/**
 * sam-supersession.test.ts — linking SAM.gov notice versions (migration 0019, relinkNotices in
 * src/sam/sync.ts). SAM amends by posting a NEW noticeId under the same solicitation number; the old
 * notice must stop reading as current, without collapsing notices that only share a number:
 *   - a same-type re-post, a converted notice (baseType) and a stage progression each supersede;
 *   - an award closes a solicitation whose deadline had passed, but not a long-open one;
 *   - awards never supersede each other (multi-award schedules), Justifications are left alone;
 *   - a Special Notice (or any type off the procurement line) never hides a solicitation's deadline;
 *   - same posted date + same stage is a tie (fetch order is not evidence), and no chain can cycle;
 *   - a notice that moves to another chain un-hides the one it had superseded;
 *   - the chain is number + department.sub-tier, so a moved office still links and another sub-tier doesn't;
 *   - the link is recomputed: re-running changes nothing, and a newer version moves it.
 *
 * Needs a THROWAWAY Postgres (the schema is dropped and re-migrated):
 *   DATABASE_URL=postgres://... pnpm --filter @yokel/docketclock test
 */
import { createClient } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { parseOpportunity } from "../src/sources/sam-gov.js";
import {
  ingestSamObservation,
  relinkNotices,
  upsertContractDeadline,
} from "../src/sam/sync.js";

let failures = 0;
const out: string[] = [];
function assert(name: string, cond: boolean, detail = "") {
  out.push(
    `  ${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`,
  );
  if (!cond) failures++;
}

const sql = createClient();

interface N {
  id: string;
  sol: string | null;
  type: string;
  base?: string;
  posted: string;
  rdl?: string | null;
  path?: string;
}

/** Ingest notices as one fetch at `seen`, then relink their chains. Returns rows changed. */
async function see(seen: string, notices: N[]): Promise<number> {
  const now = new Date(seen);
  return sql.begin(async (tx) => {
    for (const n of notices) {
      const raw = {
        noticeId: n.id,
        title: `Notice ${n.id}`,
        solicitationNumber: n.sol,
        type: n.type,
        baseType: n.base ?? n.type,
        active: "Yes",
        postedDate: n.posted,
        responseDeadLine:
          n.rdl === undefined ? "2027-01-15T14:00:00-05:00" : n.rdl,
        fullParentPathCode: n.path ?? "036.3600.36C249",
      };
      const opp = parseOpportunity(raw)!;
      const r = await ingestSamObservation(tx, {
        source: "sam_opportunities",
        entityId: n.id,
        subjectId: `ocd-contract-opportunity/federal/${n.id}`,
        raw,
        sourceModifiedAt: opp.postedAt,
        fetchedAt: now,
      });
      await upsertContractDeadline(tx, opp, r.observationId, now);
    }
    return relinkNotices(
      tx,
      notices.map((n) => n.id),
    );
  });
}

async function link(id: string) {
  const [r] = await sql<
    { by: string | null; rule: string | null; at: Date | null }[]
  >`select superseded_by_notice_id by, supersession_rule rule, superseded_at at
    from contract_deadlines where notice_id = ${id}`;
  return r ?? { by: null, rule: null, at: null };
}

try {
  await sql.unsafe(
    "drop schema if exists public cascade; create schema public;",
  );
  const applied = await runMigrations(sql);
  assert(
    "migration 0019 applies",
    applied.includes("0019_sam_superseded_notices.sql"),
  );

  // Amendment: same solicitation re-posted later with a new deadline.
  await see("2026-12-16T12:00:00Z", [
    { id: "a1", sol: "PR523153", type: "Solicitation", posted: "2026-12-15" },
  ]);
  assert("a lone notice is current", (await link("a1")).by === null);
  const changed = await see("2026-12-23T12:00:00Z", [
    {
      id: "a2",
      sol: " pr523153 ",
      type: "Solicitation",
      posted: "2026-12-22",
      rdl: "2027-01-26T15:00:00-05:00",
    },
  ]);
  {
    const l = await link("a1");
    assert(
      "a re-posted solicitation supersedes the old one (number trimmed, case-folded)",
      l.by === "a2" && l.rule === "reposted",
      JSON.stringify(l),
    );
    assert(
      "superseded_at is when we saw the new version",
      l.at?.toISOString() === "2026-12-23T12:00:00.000Z",
    );
    assert("the new version is current", (await link("a2")).by === null);
    assert("one row changed", changed === 1, String(changed));
    const cur = await sql<{ notice_id: string }[]>`
      select notice_id from current_contract_deadlines where chain_key = 'PR523153|036.3600'`;
    assert(
      "current_contract_deadlines shows only the new version",
      cur.length === 1 && cur[0]!.notice_id === "a2",
    );
    const again = await sql<{ n: number }[]>`
      select sam_relink_chains(array['PR523153|036.3600']) n`;
    assert("relinking again changes nothing", again[0]!.n === 0);
  }

  // A third version moves the link of BOTH older ones to the newest.
  await see("2026-12-24T12:00:00Z", [
    { id: "a3", sol: "PR523153", type: "Solicitation", posted: "2026-12-23" },
  ]);
  assert(
    "a newer version takes over the link",
    (await link("a1")).by === "a3" && (await link("a2")).by === "a3",
  );

  // Presolicitation → Solicitation the same day: converted (baseType) and plain progression.
  await see("2026-12-17T12:00:00Z", [
    {
      id: "p1",
      sol: "36C24927Q0037",
      type: "Presolicitation",
      posted: "2026-12-07",
    },
    {
      id: "p2",
      sol: "36C24927Q0037",
      type: "Solicitation",
      base: "Presolicitation",
      posted: "2026-12-07",
    },
  ]);
  assert(
    "a notice converted from the presolicitation supersedes it",
    (await link("p1")).by === "p2" && (await link("p1")).rule === "converted",
    JSON.stringify(await link("p1")),
  );
  await see("2026-12-17T12:00:00Z", [
    {
      id: "g1",
      sol: "N0010427QUA47",
      type: "Presolicitation",
      posted: "2026-11-21",
    },
    {
      id: "g2",
      sol: "N0010427QUA47",
      type: "Solicitation",
      posted: "2026-11-30",
    },
  ]);
  assert(
    "a later solicitation supersedes the presolicitation (progressed)",
    (await link("g1")).rule === "progressed",
  );
  await see("2026-12-17T12:00:00Z", [
    {
      id: "s1",
      sol: "19SF7527Q0003",
      type: "Solicitation",
      posted: "2026-12-22",
    },
    {
      id: "s2",
      sol: "19SF7527Q0003",
      type: "Special Notice",
      base: "Solicitation",
      posted: "2026-12-22",
    },
  ]);
  assert(
    "a same-day special notice converted from a solicitation leaves both current",
    (await link("s1")).by === null && (await link("s2")).by === null,
  );
  await see("2026-12-18T12:00:00Z", [
    {
      id: "sp1",
      sol: "75N98026R00143",
      type: "Solicitation",
      posted: "2026-12-01",
    },
    {
      id: "sp2",
      sol: "75N98026R00143",
      type: "Special Notice",
      base: "Solicitation",
      posted: "2026-12-10",
    },
    {
      id: "sp3",
      sol: "75N98026R00143",
      type: "Special Notice",
      posted: "2026-12-12",
    },
  ]);
  assert(
    "a LATER special notice, even one converted from it, never hides an open solicitation",
    (await link("sp1")).by === null,
    JSON.stringify(await link("sp1")),
  );
  assert(
    "a later special notice still supersedes an earlier special notice",
    (await link("sp2")).by === "sp3" && (await link("sp2")).rule === "reposted",
    JSON.stringify(await link("sp2")),
  );

  // Awards.
  await see("2026-12-17T12:00:00Z", [
    {
      id: "d1",
      sol: "SPE7L427U0267",
      type: "Combined Synopsis/Solicitation",
      posted: "2026-12-02",
      rdl: "2026-12-17T00:00:00-05:00",
      path: "097.97AS.DLA LAND.DLA LAND COLUMBUS.SPE7L4",
    },
    {
      id: "d2",
      sol: "SPE7L427U0267",
      type: "Award Notice",
      posted: "2026-12-17",
      rdl: null,
      path: "097.97AS.DLA LAND.DLA LAND COLUMBUS.SPE7L3",
    },
  ]);
  assert(
    "an award closes a solicitation whose deadline passed, across a moved office",
    (await link("d1")).by === "d2" && (await link("d1")).rule === "award",
  );
  await see("2026-12-18T12:00:00Z", [
    {
      id: "m0",
      sol: "47QSMD20R0001",
      type: "Solicitation",
      posted: "2026-11-01",
      rdl: "2027-12-31",
    },
    {
      id: "m1",
      sol: "47QSMD20R0001",
      type: "Award Notice",
      posted: "2026-12-14",
      rdl: null,
    },
    {
      id: "m2",
      sol: "47QSMD20R0001",
      type: "Award Notice",
      posted: "2026-12-15",
      rdl: null,
    },
  ]);
  assert(
    "an award before the deadline leaves a long-open solicitation current",
    (await link("m0")).by === null,
  );
  assert(
    "awards on one number never supersede each other",
    (await link("m1")).by === null && (await link("m2")).by === null,
  );
  await see("2026-12-18T12:00:00Z", [
    {
      id: "j0",
      sol: "W911QX27R0001",
      type: "Solicitation",
      posted: "2026-12-01",
    },
    {
      id: "j1",
      sol: "W911QX27R0001",
      type: "Justification",
      posted: "2026-12-10",
    },
  ]);
  assert(
    "a justification is left alone",
    (await link("j0")).by === null && (await link("j1")).by === null,
  );

  // Ties and keys.
  await see("2026-12-15T12:00:00Z", [
    {
      id: "t1",
      sol: "36C24227Q0207",
      type: "Sources Sought",
      posted: "2026-12-15",
    },
    {
      id: "t2",
      sol: "36C24227Q0207",
      type: "Sources Sought",
      posted: "2026-12-15",
    },
  ]);
  assert(
    "same-day same-type notices seen together both stay current",
    (await link("t1")).by === null && (await link("t2")).by === null,
  );
  await see("2026-12-16T12:00:00Z", [
    {
      id: "t3",
      sol: "36C24227Q0207",
      type: "Sources Sought",
      posted: "2026-12-15",
    },
  ]);
  assert(
    "fetch order is not evidence: a same-day re-post seen a day later is still a tie",
    (await link("t1")).by === null &&
      (await link("t2")).by === null &&
      (await link("t3")).by === null,
  );

  // Review finding: converted (same day) and progressed used to point opposite ways and cycle.
  await see("2026-12-16T12:00:00Z", [
    { id: "c1", sol: "CYCLE1", type: "Solicitation", posted: "2026-12-10" },
  ]);
  await see("2026-12-17T12:00:00Z", [
    {
      id: "c2",
      sol: "CYCLE1",
      type: "Presolicitation",
      base: "Solicitation",
      posted: "2026-12-10",
    },
  ]);
  assert(
    "no cycle: the solicitation stays current over a same-day presolicitation",
    (await link("c1")).by === null && (await link("c2")).by === "c1",
    JSON.stringify([await link("c1"), await link("c2")]),
  );

  // A notice that leaves its chain (new solicitation number) un-hides the one it had superseded.
  await see("2026-12-16T12:00:00Z", [
    { id: "v1", sol: "MOVE1", type: "Solicitation", posted: "2026-12-01" },
    { id: "v2", sol: "MOVE1", type: "Solicitation", posted: "2026-12-05" },
  ]);
  assert("before the move, v2 supersedes v1", (await link("v1")).by === "v2");
  await see("2026-12-17T12:00:00Z", [
    { id: "v2", sol: "MOVE2", type: "Solicitation", posted: "2026-12-05" },
  ]);
  assert(
    "after v2 moves to another number, v1 is current again",
    (await link("v1")).by === null,
    JSON.stringify(await link("v1")),
  );

  // A department-only path is too coarse a key.
  await see("2026-12-16T12:00:00Z", [
    {
      id: "k1",
      sol: "SHORT1",
      type: "Solicitation",
      posted: "2026-12-01",
      path: "097",
    },
    {
      id: "k2",
      sol: "SHORT1",
      type: "Solicitation",
      posted: "2026-12-05",
      path: "097",
    },
  ]);
  const [k] = await sql<{ chain_key: string | null }[]>`
    select chain_key from contract_deadlines where notice_id = 'k1'`;
  assert(
    "a path without a sub-tier has no chain and is never linked",
    k?.chain_key === null && (await link("k1")).by === null,
  );
  await see("2026-12-16T12:00:00Z", [
    {
      id: "x1",
      sol: "1",
      type: "Solicitation",
      posted: "2026-12-01",
      path: "012.12C2.AG",
    },
    {
      id: "x2",
      sol: "1",
      type: "Solicitation",
      posted: "2026-12-05",
      path: "012.1234.AG",
    },
    { id: "x3", sol: null, type: "Solicitation", posted: "2026-12-01" },
    { id: "x4", sol: "  ", type: "Solicitation", posted: "2026-12-05" },
  ]);
  assert(
    "another sub-tier with the same number is a separate chain",
    (await link("x1")).by === null,
  );
  assert(
    "notices without a solicitation number are never linked",
    (await link("x3")).by === null && (await link("x4")).by === null,
  );
  const orphaned = await sql<{ chain_key: string }[]>`
    select chain_key from contract_deadlines where chain_key is not null
    group by 1 having bool_and(superseded_by_notice_id is not null)`;
  assert(
    "every chain keeps at least one current row",
    orphaned.length === 0,
    JSON.stringify(orphaned),
  );
} catch (err) {
  assert("unexpected error", false, String(err));
} finally {
  await sql.end({ timeout: 5 });
}

console.log("sam-supersession.test.ts");
console.log(out.join("\n"));
console.log(failures ? `${failures} FAILURE(S)` : "ALL PASS");
process.exit(failures ? 1 : 0);
