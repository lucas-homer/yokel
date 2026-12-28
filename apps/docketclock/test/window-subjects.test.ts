/**
 * window-subjects.test.ts — the subject projection (migrations/0020) and the API search built on it.
 *
 * Proves, against a throwaway Postgres seeded through the REAL ingest + reconcile path:
 *   • ingest alone fills window_subjects (statement trigger on observation_targets), before any reconcile;
 *   • FR wins for title/abstract; Regs.gov fills in when FR is absent (regs-only window);
 *   • agencies (FR names) and agency_ids (Regs.gov agencyId) are separate vocabularies;
 *   • topics merge FR ∪ Regs.gov, de-duplicated case-insensitively with FR's casing kept;
 *   • cfr_parts merge FR's structured refs with Regs.gov free text ("40 CFR Parts 131 and 132");
 *   • a later observation re-derives the row; an extension notice that ALSO targets the window never
 *     replaces the window's own title;
 *   • docketclock_refresh_window_subjects() rebuilds from scratch and returns the row count;
 *   • GET /v1/windows ?q (stemmed, relevance-ordered, total honest), ?agency (name or id), ?topic, the
 *     `subject` block on list + detail, and null subject when nothing carried one.
 */
import { makeOcdId } from "@yokel/contracts";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { parseFrObservation } from "../src/sources/federal-register.js";
import { parseRegsObservation } from "../src/sources/regulations-gov.js";
import { ingestObservation } from "../src/ingest/observe.js";
import { reconcileOcdId } from "../src/reconcile/persist.js";
import { buildServer } from "../src/api/server.js";

let failures = 0;
const out: string[] = [];
function assert(name: string, cond: boolean, detail = "") {
  out.push(
    `  ${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`,
  );
  if (!cond) failures++;
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const HERE = dirname(fileURLToPath(import.meta.url));
const frFixture = JSON.parse(
  await readFile(join(HERE, "fixtures", "fr-2025-02910.json"), "utf8"),
) as Record<string, unknown>;
const regsFixture = JSON.parse(
  await readFile(
    join(HERE, "fixtures", "regs-FAA-2025-5396-0001.json"),
    "utf8",
  ),
) as { data: { id: string; attributes: Record<string, unknown> } };

const NOW = new Date("2026-06-01T00:00:00Z");
const ocd = (n: string) => makeOcdId({ frDocNum: n });
const cloneRegs = () =>
  JSON.parse(JSON.stringify(regsFixture)) as typeof regsFixture;

const sql = createClient();
const app = buildServer(sql, { apiKeys: ["k"] });
await app.ready();

interface SubjectRow {
  title: string | null;
  abstract: string | null;
  agencies: string[];
  agency_ids: string[];
  topics: string[];
  cfr_parts: string[];
}
async function subject(ocdId: string): Promise<SubjectRow | undefined> {
  const [r] = await sql<SubjectRow[]>`
    select title, abstract, agencies, agency_ids, topics, cfr_parts
    from window_subjects where ocd_id = ${ocdId}
  `;
  return r;
}

try {
  await sql.unsafe(
    "drop schema if exists public cascade; create schema public;",
  );
  await runMigrations(sql);

  // ── WATER: an EPA water-quality rule on both sources ────────────────────────────────────────────────
  const WATER = "2026-10001";
  const waterFr = {
    ...frFixture,
    document_number: WATER,
    title: "Water Quality Standards for the State of Example",
    abstract:
      "EPA proposes federal water quality criteria to protect aquatic life.",
    docket_ids: ["EPA-HQ-OW-2026-0001"],
    comments_close_on: "2026-07-01",
    agencies: [
      {
        name: "Environmental Protection Agency",
        raw_name: "ENVIRONMENTAL PROTECTION AGENCY",
      },
    ],
    topics: ["Environmental protection", "Water pollution control"],
    cfr_references: [{ title: 40, part: "131", chapter: null }],
    toc_subject: "Water Quality Standards",
  };
  await ingestObservation(sql, {
    ...parseFrObservation(waterFr),
    fetched_at: "2026-05-20T00:00:00Z",
  });

  let s = await subject(ocd(WATER));
  assert("ingest alone (no reconcile yet) fills window_subjects", !!s);
  assert(
    "FR title + abstract",
    s?.title === waterFr.title && s?.abstract === waterFr.abstract,
  );
  assert(
    "FR agency names",
    eq(s?.agencies, ["Environmental Protection Agency"]),
    JSON.stringify(s?.agencies),
  );
  assert("no Regs.gov yet → no agency ids", eq(s?.agency_ids, []));
  assert(
    "FR structured CFR ref normalised",
    eq(s?.cfr_parts, ["40 CFR 131"]),
    JSON.stringify(s?.cfr_parts),
  );

  const waterRegs = cloneRegs();
  Object.assign(waterRegs.data.attributes, {
    frDocNum: WATER,
    agencyId: "EPA",
    title: "Regs.gov title that must NOT replace FR's",
    docAbstract: "Regs.gov abstract that must NOT replace FR's",
    topics: ["WATER POLLUTION CONTROL", "Indians-lands"],
    cfrPart: "40 CFR Parts 131 and 132",
    commentEndDate: "2026-07-02T03:59:59Z",
    withdrawn: false,
    openForComment: true,
  });
  await ingestObservation(sql, {
    ...parseRegsObservation(waterRegs),
    fetched_at: "2026-05-21T00:00:00Z",
  });
  await reconcileOcdId(sql, ocd(WATER), NOW);

  s = await subject(ocd(WATER));
  assert(
    "a later observation re-derives the row (Regs.gov agency id now present)",
    eq(s?.agency_ids, ["EPA"]),
    JSON.stringify(s?.agency_ids),
  );
  assert("FR still wins the title", s?.title === waterFr.title);
  assert(
    "topics: FR ∪ Regs.gov, case-insensitive de-dupe, FR casing kept",
    eq(s?.topics, [
      "Environmental protection",
      "Water pollution control",
      "Indians-lands",
    ]),
    JSON.stringify(s?.topics),
  );
  assert(
    "cfr_parts: FR refs ∪ parsed Regs.gov free text",
    eq(s?.cfr_parts, ["40 CFR 131", "40 CFR 132"]),
    JSON.stringify(s?.cfr_parts),
  );

  // An extension notice that ALSO targets WATER (the M:N fan-out) must not take over its title.
  const EXT = "2026-10009";
  const ext = await ingestObservation(sql, {
    ...parseFrObservation({
      ...frFixture,
      document_number: EXT,
      title: "Notice of comment period extension",
      comments_close_on: "2026-08-01",
      agencies: [{ name: "Environmental Protection Agency" }],
    }),
    fetched_at: "2026-05-25T00:00:00Z",
  });
  await sql`
    insert into observation_targets (observation_id, ocd_id)
    values (${ext.observationId!}, ${ocd(WATER)})
  `;
  s = await subject(ocd(WATER));
  assert(
    "a newer extension notice targeting the window does not replace its own title",
    s?.title === waterFr.title,
    s?.title ?? "null",
  );
  assert(
    "the extension's own window gets its own subject",
    (await subject(ocd(EXT)))?.title === "Notice of comment period extension",
  );

  // ── AIR: an FAA airspace rule, FR only ──────────────────────────────────────────────────────────────
  const AIR = "2026-20002";
  await ingestObservation(sql, {
    ...parseFrObservation({
      ...frFixture,
      document_number: AIR,
      title: "Amendment of Class E Airspace; Example, VA",
      abstract: "This action amends Class E airspace.",
      docket_ids: ["FAA-2026-0002"],
      comments_close_on: "2026-06-20",
      agencies: [
        { name: "Transportation Department" },
        { name: "Federal Aviation Administration" },
      ],
      topics: ["Airspace", "Navigation (air)"],
      cfr_references: [{ title: 14, part: "71" }],
    }),
    fetched_at: "2026-05-20T00:00:00Z",
  });
  await reconcileOcdId(sql, ocd(AIR), NOW);

  // ── REGS-ONLY: no FR document; title/abstract come from Regs.gov ────────────────────────────────────
  const regsOnly = cloneRegs();
  Object.assign(regsOnly.data.attributes, {
    frDocNum: null,
    agencyId: "NOAA",
    title: "Drinking water intake permits near marine sanctuaries",
    docAbstract: null,
    topics: null,
    cfrPart: "0",
    commentEndDate: "2026-06-30T03:59:59Z",
    withdrawn: false,
    openForComment: true,
  });
  const ro = await ingestObservation(sql, {
    ...parseRegsObservation(regsOnly),
    fetched_at: "2026-05-20T00:00:00Z",
  });
  await reconcileOcdId(sql, ro.ocdId, NOW);
  s = await subject(ro.ocdId);
  assert(
    "regs-only window: title from Regs.gov, agency id kept, junk cfrPart ignored",
    s?.title === regsOnly.data.attributes.title &&
      eq(s?.agency_ids, ["NOAA"]) &&
      eq(s?.agencies, []) &&
      eq(s?.cfr_parts, []),
    JSON.stringify(s),
  );

  // ── parser edge cases ───────────────────────────────────────────────────────────────────────────────
  const [p] = await sql<
    { a: string[]; b: string[]; c: string[]; d: string[] }[]
  >`
    select docketclock_parse_cfr_text('12 CFR Parts 3, 6, and 32') as a,
           docketclock_parse_cfr_text('41 CFR Parts 51-3.5 and 51-4.4') as b,
           docketclock_parse_cfr_text('91 FR 30774') as c,
           docketclock_parse_cfr_text('25 CFR 273; 40 CFR Part 180') as d
  `;
  assert(
    "cfr text: list with Oxford 'and'",
    eq([...p!.a].sort(), ["12 CFR 3", "12 CFR 32", "12 CFR 6"]),
    JSON.stringify(p!.a),
  );
  assert(
    "cfr text: sections cut to their part",
    eq([...p!.b].sort(), ["41 CFR 51-3", "41 CFR 51-4"]),
    JSON.stringify(p!.b),
  );
  assert("cfr text: an FR citation is not a CFR part", eq(p!.c, []));
  assert(
    "cfr text: two titles in one string",
    eq([...p!.d].sort(), ["25 CFR 273", "40 CFR 180"]),
    JSON.stringify(p!.d),
  );

  // ── full rebuild ───────────────────────────────────────────────────────────────────────────────────
  await sql`delete from window_subjects`;
  const [rb] = await sql<{ n: number }[]>`
    select docketclock_refresh_window_subjects() as n
  `;
  assert(
    "full rebuild re-derives every window (4)",
    rb!.n === 4,
    String(rb!.n),
  );
  assert(
    "rebuild reproduces the merged topics",
    (await subject(ocd(WATER)))?.topics.length === 3,
  );

  // ── API ─────────────────────────────────────────────────────────────────────────────────────────────
  type ListBody = {
    data: Array<{ ocd_id: string; subject: SubjectRow | null }>;
    pagination: { total: number };
  };
  async function list(qs: string): Promise<ListBody> {
    const res = await app.inject({
      method: "GET",
      url: `/v1/windows${qs}`,
      headers: { "x-api-key": "k" },
    });
    if (res.statusCode !== 200)
      throw new Error(`${qs} → ${res.statusCode} ${res.body}`);
    return res.json() as ListBody;
  }

  let body = await list("?q=water");
  assert(
    "?q=water finds the water rule and the regs-only drinking-water item, not airspace",
    eq(body.data.map((w) => w.ocd_id).sort(), [ocd(WATER), ro.ocdId].sort()) &&
      body.pagination.total === 2,
    JSON.stringify(body.data.map((w) => w.ocd_id)),
  );
  assert(
    "?q=water ranks the title+topic+abstract match first",
    body.data[0]?.ocd_id === ocd(WATER),
  );
  assert(
    "list items carry the subject block",
    body.data[0]?.subject?.title === waterFr.title &&
      eq(body.data[0]?.subject?.agency_ids, ["EPA"]),
  );

  body = await list("?q=" + encodeURIComponent("airspaces"));
  assert(
    "?q is stemmed (airspaces → airspace)",
    eq(
      body.data.map((w) => w.ocd_id),
      [ocd(AIR)],
    ),
  );

  body = await list("?q=" + encodeURIComponent("water -drinking"));
  assert(
    "?q websearch syntax: exclusion",
    eq(
      body.data.map((w) => w.ocd_id),
      [ocd(WATER)],
    ),
  );

  body = await list("?agency=epa");
  assert(
    "?agency matches a Regs.gov id case-insensitively",
    body.data.some((w) => w.ocd_id === ocd(WATER)) &&
      !body.data.some((w) => w.ocd_id === ocd(AIR)),
  );
  body = await list(
    "?agency=" + encodeURIComponent("Federal Aviation Administration"),
  );
  assert(
    "?agency matches an FR agency name",
    eq(
      body.data.map((w) => w.ocd_id),
      [ocd(AIR)],
    ),
  );
  body = await list("?topic=" + encodeURIComponent("water pollution control"));
  assert(
    "?topic matches one topic term case-insensitively",
    eq(
      body.data.map((w) => w.ocd_id),
      [ocd(WATER)],
    ),
  );
  body = await list("?q=water&agency=NOAA");
  assert(
    "filters combine (AND)",
    eq(
      body.data.map((w) => w.ocd_id),
      [ro.ocdId],
    ) && body.pagination.total === 1,
  );
  body = await list("?q=");
  const [wc] = await sql<{ n: number }[]>`
    select count(*)::int as n from participation_windows
  `;
  assert(
    "empty ?q is no filter",
    body.pagination.total === wc!.n,
    `${body.pagination.total} vs ${wc!.n}`,
  );

  // A window with no subject row → subject: null (honest, not an empty object).
  await sql`delete from window_subjects where ocd_id = ${ocd(AIR)}`;
  const det = await app.inject({
    method: "GET",
    url: `/v1/windows/${ocd(AIR)}`,
    headers: { "x-api-key": "k" },
  });
  assert(
    "detail: subject is null when no row exists",
    det.statusCode === 200 &&
      (det.json() as { data: { subject: unknown } }).data.subject === null,
    det.body.slice(0, 200),
  );
  const det2 = await app.inject({
    method: "GET",
    url: `/v1/windows/${ocd(WATER)}`,
    headers: { "x-api-key": "k" },
  });
  assert(
    "detail: subject block present",
    (det2.json() as { data: { subject: SubjectRow } }).data.subject?.title ===
      waterFr.title,
  );

  const spec = (
    await app.inject({ method: "GET", url: "/openapi.json" })
  ).json() as {
    paths: Record<string, { get: { parameters?: Array<{ name: string }> } }>;
  };
  const params = (spec.paths["/v1/windows"]?.get.parameters ?? []).map(
    (x) => x.name,
  );
  assert(
    "OpenAPI documents q / agency / topic",
    ["q", "agency", "topic"].every((n) => params.includes(n)),
    JSON.stringify(params),
  );
} catch (err) {
  failures++;
  out.push(`  FAIL  threw: ${(err as Error).stack ?? String(err)}`);
} finally {
  await app.close();
  await sql.end();
}

console.log("window-subjects.test.ts");
console.log(out.join("\n"));
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL EXPECTATIONS MET");
process.exit(failures ? 1 : 0);
