/**
 * reconcile-rulebook.test.ts — the whole window the engine derives in each branch, and the edges of its
 * time comparisons. PURE (no DB).
 *
 * The older suites assert a few fields per branch. Mutation testing showed what that leaves open: which
 * source supplies a value when only one has it, and what happens at exactly the closing instant.
 */
import { deepEqual, equal, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ObservationId,
  type HumanReviewVerdict,
  type Observation,
  type ParticipationWindow,
} from "@yokel/contracts";
import { reconcile, selectHonoredVerdict } from "../src/reconcile/reconcile.js";
import { parseFrObservation } from "../src/sources/federal-register.js";
import { parseRegsObservation } from "../src/sources/regulations-gov.js";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;
const FR_RAW = fixture("fr-2025-02910.json");
const REGS_RAW = fixture("regs-FAA-2025-5396-0001.json") as {
  data: { attributes: Record<string, unknown> };
};

const SEEN = "2026-05-01T00:00:00Z";
const LATER = "2026-05-02T00:00:00Z";
const NOW = new Date("2026-06-01T00:00:00Z");
const WINDOW = parseFrObservation(FR_RAW).ocd_id;

/** An FR observation closing July 20, 2026. */
function fr(
  raw: Record<string, unknown> = {},
  over: Partial<Observation> = {},
) {
  const r = {
    ...FR_RAW,
    comments_close_on: "2026-07-20",
    docket_ids: ["FR-DOCKET"],
    ...raw,
  };
  return {
    ...parseFrObservation(r),
    observation_id: ObservationId.parse("fr-1"),
    ocd_id: WINDOW,
    raw: r,
    fetched_at: SEEN,
    ...over,
  } as Observation;
}

/** A Regulations.gov observation closing at the same Eastern midnight, open for comment. */
function regs(
  attributes: Record<string, unknown> = {},
  over: Partial<Observation> = {},
) {
  const r = {
    ...REGS_RAW,
    data: {
      ...REGS_RAW.data,
      attributes: {
        ...REGS_RAW.data.attributes,
        commentEndDate: "2026-07-21T03:59:59Z",
        openForComment: true,
        withdrawn: false,
        allowLateComments: false,
        docketId: "REGS-DOCKET",
        ...attributes,
      },
    },
  };
  return {
    ...parseRegsObservation(r),
    observation_id: ObservationId.parse("regs-1"),
    ocd_id: WINDOW,
    raw: r,
    fetched_at: SEEN,
    ...over,
  } as Observation;
}

function verdict(
  of: Partial<HumanReviewVerdict> & { kind: HumanReviewVerdict["kind"] },
  reviewed: Observation[],
  over: Partial<Observation> = {},
) {
  return {
    ...reviewed[0]!,
    observation_id: ObservationId.parse("verdict-1"),
    source: "human_review",
    fetched_at: LATER,
    raw: {
      note: "checked",
      operator: "test",
      reviewed_payload_hashes: reviewed.map((o) => o.payload_hash),
      ...of,
    },
    ...over,
  } as Observation;
}

const windowOf = (observations: Observation[], now = NOW) =>
  reconcile(observations, now).window;
const CLOSE = "2026-07-21T03:59:59.000Z";

/** The outcome fields of a window. */
const verdictOf = (w: ParticipationWindow) => [
  w.confidence,
  w.conflict_flags,
  w.status,
  w.resolved_close_utc,
];

// ── which source supplies what ──────────────────────────────────────────────────────────────────────

const a = fr({}, { regs_document_id: null, regs_object_id: null });
const b = regs(
  {},
  { fr_document_number: null, regs_object_id: "0900006480000001" },
);

test("a window seen only in the Federal Register carries only its values", () => {
  const w = windowOf([a]);
  equal(w.fr_document_number, a.fr_document_number);
  equal(w.regs_document_id, null);
  equal(w.regs_object_id, null);
  deepEqual(w.docket_id, ["FR-DOCKET"]);
  deepEqual(w.tags, []);
  equal(w.raw_regs_close_datetime, null);
  deepEqual(w.current_observation_ids, ["fr-1"]);
  deepEqual(w.provenance, {
    agreeing_observation_ids: ["fr-1"],
    conflicting_observation_ids: [],
  });
});

test("a window seen only on Regulations.gov carries only its values", () => {
  const w = windowOf([b]);
  equal(w.fr_document_number, null);
  equal(w.regs_document_id, b.regs_document_id);
  equal(w.regs_object_id, "0900006480000001");
  deepEqual(w.docket_id, ["REGS-DOCKET"]);
  equal(w.govinfo_url, null);
  equal(w.raw_fr_close_date, null);
  deepEqual(w.current_observation_ids, ["regs-1"]);
});

test("a window seen in both takes each identifier from the source that has it", () => {
  const w = windowOf([a, b]);
  equal(w.fr_document_number, a.fr_document_number);
  equal(w.regs_document_id, b.regs_document_id);
  equal(w.regs_object_id, "0900006480000001");
  deepEqual(w.docket_id, ["FR-DOCKET", "REGS-DOCKET"]);
  deepEqual(w.current_observation_ids, ["fr-1", "regs-1"]);
  // Regulations.gov without a docket adds none.
  deepEqual(windowOf([a, regs({ docketId: null })]).docket_id, ["FR-DOCKET"]);
});

test("the GovInfo link uses the payload's document number, else the row's", () => {
  const url = (o: Observation) => windowOf([o]).govinfo_url;
  const link = (n: string) =>
    `https://www.govinfo.gov/content/pkg/FR-2026-05-20/html/${n}.htm`;
  const dated = { publication_date: "2026-05-20" };
  const row = { fr_document_number: a.fr_document_number };
  equal(
    url(fr({ ...dated, document_number: "2026-10000" }, row)),
    link("2026-10000"),
  );
  const o = fr(dated, row);
  equal(
    url({ ...o, raw: { ...dated, comments_close_on: "2026-07-20" } }),
    link(a.fr_document_number!),
  );
  equal(url({ ...o, raw: { comments_close_on: "2026-07-20" } }), null);
});

// ── the latest observation ──────────────────────────────────────────────────────────────────────────

test("the newest observation wins, and a tie goes to the greater id, in any order", () => {
  const at = (id: string, when: string, close: string) =>
    fr(
      { comments_close_on: close },
      { observation_id: ObservationId.parse(id), fetched_at: when },
    );
  const older = at("fr-9", SEEN, "2026-07-01");
  const tied = [
    at("fr-1", LATER, "2026-07-02"),
    at("fr-3", LATER, "2026-07-04"),
    at("fr-2", LATER, "2026-07-03"),
  ];
  for (const order of [
    [older, ...tied],
    [...tied, older],
    [...tied.toReversed(), older],
  ])
    equal(windowOf(order).raw_fr_close_date, "2026-07-04");
});

// ── the Regulations.gov close ───────────────────────────────────────────────────────────────────────

test("a Regulations.gov close is read in the offset it states", () => {
  const close = (commentEndDate: string) =>
    windowOf([regs({ commentEndDate, openForComment: false })])
      .resolved_close_utc;
  for (const [stated, utc] of [
    ["2026-07-21T03:59:59Z", CLOSE],
    ["2026-07-21T03:59:59.123Z", "2026-07-21T03:59:59.123Z"],
    ["2026-07-21T03:59Z", "2026-07-21T03:59:00.000Z"],
    ["2026-07-20T23:59:59-04:00", CLOSE],
    ["2026-07-20T23:59:59-0400", CLOSE],
    ["2026-07-21T09:29:59+05:30", CLOSE],
    ["2026-07-20T00:29:59-03:30", "2026-07-20T03:59:59.000Z"],
    ["2026-07-21", "2026-07-21T00:00:00.000Z"],
  ] as const)
    equal(close(stated), utc, stated);
});

test("a Regulations.gov close that does not exist is absent", () => {
  for (const commentEndDate of [
    "2026-02-30T00:00:00Z",
    "2026-02-30T23:59:59-05:00",
    "2026-02-30",
    "2026-06-31T12:00:00Z",
    "2026-07-21T99:00:00Z",
    "soon",
  ]) {
    const w = windowOf([regs({ commentEndDate, openForComment: false })]);
    deepEqual(verdictOf(w), ["unknown", [], "unknown", null], commentEndDate);
    equal(w.raw_regs_close_datetime, commentEndDate);
  }
});

// ── the branches ────────────────────────────────────────────────────────────────────────────────────

test("agreement is high, or medium when Regulations.gov says it is not open", () => {
  const nextDay = ["tz_normalization_only"];
  deepEqual(verdictOf(windowOf([a, b])), ["high", nextDay, "open", CLOSE]);
  deepEqual(verdictOf(windowOf([a, regs({ openForComment: false })])), [
    "medium",
    nextDay,
    "open",
    CLOSE,
  ]);
  // The same day in UTC too: nothing to explain.
  const noon = { commentEndDate: "2026-07-20T16:00:00Z" };
  for (const [openForComment, confidence] of [
    [true, "high"],
    [false, "medium"],
  ] as const)
    deepEqual(verdictOf(windowOf([a, regs({ ...noon, openForComment })])), [
      confidence,
      [],
      "open",
      "2026-07-20T16:00:00.000Z",
    ]);
});

test("a disagreement is conflicting and always leaves a record", () => {
  const later = regs({ commentEndDate: "2026-08-21T03:59:59Z" });
  const { window, conflict } = reconcile([a, later], NOW);
  deepEqual(verdictOf(window), [
    "conflicting",
    ["fr_regs_date_mismatch"],
    "open",
    "2026-08-21T03:59:59.000Z",
  ]);
  deepEqual(window.provenance, {
    agreeing_observation_ids: [],
    conflicting_observation_ids: ["fr-1", "regs-1"],
  });
  deepEqual(conflict, {
    ocd_id: WINDOW,
    observation_a_id: "fr-1",
    observation_b_id: "regs-1",
    source_a: "federal_register",
    source_b: "regulations_gov",
    conflict_scope: "cross_source",
    ocd_id_b: null,
    govinfo_url_b: null,
    conflict_flags: ["fr_regs_date_mismatch"],
    govinfo_url: window.govinfo_url,
    detected_at: "2026-06-01T00:00:00.000Z",
  });
});

test("withdrawn against an open Federal Register notice keeps the portal's close", () => {
  const withdrawn = { withdrawn: true, commentEndDate: "2026-08-21T03:59:59Z" };
  const w = windowOf([a, regs(withdrawn)]);
  deepEqual(verdictOf(w), [
    "conflicting",
    ["withdrawn_vs_open"],
    "withdrawn",
    "2026-08-21T03:59:59.000Z",
  ]);
  equal(w.resolved_close_display, "closes 2026-08-20 (per Regulations.gov)");
  const dateless = windowOf([a, regs({ ...withdrawn, commentEndDate: null })]);
  equal(dateless.resolved_close_utc, CLOSE);
  // Without an FR date there is nothing to conflict with.
  for (const chain of [
    [regs(withdrawn)],
    [fr({ comments_close_on: null }), regs(withdrawn)],
  ])
    deepEqual(verdictOf(windowOf(chain)), [
      "low",
      [],
      "withdrawn",
      "2026-08-21T03:59:59.000Z",
    ]);
  deepEqual(
    verdictOf(windowOf([regs({ withdrawn: true, commentEndDate: null })])),
    ["unknown", [], "withdrawn", null],
  );
});

test("one source with a date is medium, and says when late comments are allowed", () => {
  for (const [allowLateComments, flags] of [
    [true, ["late_comment_ambiguous"]],
    [false, []],
  ] as const) {
    deepEqual(verdictOf(windowOf([regs({ allowLateComments })])), [
      "medium",
      flags,
      "open",
      CLOSE,
    ]);
    deepEqual(
      verdictOf(
        windowOf([
          a,
          regs({
            allowLateComments,
            commentEndDate: null,
            openForComment: false,
          }),
        ]),
      ),
      ["medium", flags, "open", CLOSE],
    );
  }
  deepEqual(verdictOf(windowOf([a])), ["low", [], "open", CLOSE]);
});

test("open with no end date is low with an FR date and unknown without", () => {
  const open = regs({ commentEndDate: null });
  const flags = ["null_end_date_open_status"];
  deepEqual(verdictOf(windowOf([a, open])), ["low", flags, "open", CLOSE]);
  deepEqual(verdictOf(windowOf([open])), ["unknown", flags, "open", null]);
  // An end date that does not exist is not "no end date".
  deepEqual(
    verdictOf(windowOf([a, regs({ commentEndDate: "2026-02-30T00:00:00Z" })])),
    ["medium", [], "open", CLOSE],
  );
});

test("no date anywhere is unknown", () => {
  deepEqual(verdictOf(windowOf([fr({ comments_close_on: null })])), [
    "unknown",
    [],
    "unknown",
    null,
  ]);
});

test("a window closes at its closing instant, not after it", () => {
  const closed = regs({ openForComment: false });
  const status = (o: Observation[], at: string) =>
    windowOf(o, new Date(at)).status;
  equal(status([closed], "2026-07-21T03:59:58.999Z"), "open");
  equal(status([closed], CLOSE), "closed");
  equal(status([closed], "2026-07-22T00:00:00Z"), "closed");
  // The portal's own flag outranks the clock.
  equal(status([b], "2026-07-22T00:00:00Z"), "open");
  const pin = [
    b,
    verdict({ kind: "pin_close", pinned_close_date: "2026-07-20" }, [b]),
  ];
  equal(status(pin, "2026-07-21T03:59:58.999Z"), "open");
  equal(status(pin, CLOSE), "closed");
});

test("a window the contract refuses is an error, not a result", () => {
  throws(
    () => windowOf([fr({ comment_url: "not a link" })]),
    /^Error: reconcile: derived window failed the ParticipationWindow contract: \[.*submission_url/s,
  );
});

// ── verdicts ────────────────────────────────────────────────────────────────────────────────────────

test("reopening or dismissing lowers only a conflicting window", () => {
  const later = regs({ commentEndDate: "2026-08-21T03:59:59Z" });
  for (const kind of ["confirm_reopened", "dismiss_conflict"] as const) {
    const on = (chain: Observation[]) => {
      const r = reconcile([...chain, verdict({ kind }, chain)], NOW);
      equal(r.conflict, null);
      return r.window;
    };
    const disputed = on([a, later]);
    equal(disputed.confidence, "low", kind);
    equal(disputed.resolved_close_utc, "2026-08-21T03:59:59.000Z");
    deepEqual(disputed.conflict_flags, [
      "fr_regs_date_mismatch",
      "human_resolved",
    ]);
    equal(on([a, b]).confidence, "high", kind);
    const undated = on([fr({ comments_close_on: null })]);
    equal(undated.confidence, "unknown", kind);
    equal(undated.status, kind === "confirm_reopened" ? "open" : "unknown");
  }
});

test("a verdict survives a refresh of the page it was made on, fetched at the same moment", () => {
  const reviewed = regs({}, { fetched_at: LATER });
  const refreshed = regs(
    { modifyDate: "2026-05-03T00:00:00Z" },
    {
      observation_id: ObservationId.parse("regs-2"),
      fetched_at: "2026-05-03T00:00:00Z",
    },
  );
  const human = verdict({ kind: "confirm_withdrawn" }, [reviewed]);
  equal(selectHonoredVerdict([reviewed, refreshed, human])?.observation, human);
});

test("only a pin on the portal's own date survives the portal closing", () => {
  const closed = regs(
    { openForComment: false },
    {
      observation_id: ObservationId.parse("regs-2"),
      fetched_at: "2026-07-21T04:30:00Z",
    },
  );
  const honored = (
    v: Parameters<typeof verdict>[0],
    first: Observation = regs(),
    last: Observation = closed,
  ) => selectHonoredVerdict([first, last, verdict(v, [first])]) !== null;
  const pin = (pinned_close_date: string) =>
    ({ kind: "pin_close", pinned_close_date }) as const;
  equal(honored(pin("2026-07-20")), true);
  equal(honored(pin("2026-07-21")), false);
  equal(honored({ kind: "confirm_reopened" }), false);
  // A page with no end date predicts no close.
  const undated = { commentEndDate: null };
  equal(
    honored(
      { kind: "confirm_reopened" },
      regs(undated),
      regs(
        { ...undated, openForComment: false },
        {
          observation_id: closed.observation_id,
          fetched_at: closed.fetched_at,
        },
      ),
    ),
    false,
  );
});
