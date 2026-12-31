/**
 * amendment-outcomes.test.ts — every way an amendment can fail to move a close, with the exact reason, and
 * the edges of the date and freshness comparisons. PURE (no DB).
 *
 * `ambiguous` has about a dozen causes and all of them leave the window alone, so a test that only checks
 * the kind can pass for the wrong reason. These compare the whole outcome.
 */
import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { FrDocumentNumber, ObservationId, OcdId } from "@yokel/contracts";
import {
  amendmentChangedSince,
  amendmentEffect,
  amendmentsAsOf,
  correctionClose,
  corroborateAmendedClose,
  extensionClose,
  resolveAmendedClose,
  type AmendmentEvidence,
  type AmendmentOutcome,
} from "../src/reconcile/amendment.js";

const doc = (n: string) => FrDocumentNumber.parse(`2026-${n}`);
const obs = (id: string) => ObservationId.parse(id);
const due = (date: string) => `Comments must be received by ${date}.`;

/** An extension published September 20 whose DATES text and FR value both say November 2. */
function extension(over: Partial<AmendmentEvidence> = {}): AmendmentEvidence {
  return {
    ocd_id: OcdId.parse("ocd-participation-window/federal/2026-20001"),
    fr_document_number: doc("20001"),
    fr_observation_id: obs("fr-20001"),
    govinfo_observation_id: obs("gov-20001"),
    publication_date: "2026-09-20",
    is_extension: true,
    is_correction: false,
    is_reopening: false,
    is_withdrawal: false,
    fr_comments_close_on: "2026-11-02",
    fr_dates_text: due("November 2, 2026"),
    govinfo_text: due("November 2, 2026"),
    basis: "citation",
    fr_fetched_at: "2026-09-21T00:00:00.000Z",
    govinfo_fetched_at: "2026-09-21T00:00:00.000Z",
    ...over,
  };
}

const reads = (from: string, to: string) =>
  `In the DATES section, \`\`${from}'' should read \`\`${to}''.`;

/** A correction published September 20 that changes October 16 to October 26. */
const correction = (over: Partial<AmendmentEvidence> = {}) =>
  extension({
    is_extension: false,
    is_correction: true,
    fr_comments_close_on: null,
    fr_dates_text: null,
    govinfo_text: reads("October 16, 2026", "October 26, 2026"),
    basis: "correction_of",
    ...over,
  });

const inForce = { fr_close: "2026-10-16" };
const ORIGINAL = {
  fr_close: "2026-10-16",
  publication_date: "2026-08-17",
  fr_document_number: doc("10000"),
};
const none = (...reasons: string[]) => ({ kind: "none", reasons });
const ambiguous = (...reasons: string[]) => ({ kind: "ambiguous", reasons });

// ── one extension ───────────────────────────────────────────────────────────────────────────────────

const extensionDate = (over: Partial<Record<string, unknown>> = {}) => ({
  kind: "date",
  date: "2026-11-02",
  change: "extension",
  usedGovinfo: true,
  reasons: [],
  ...over,
});

test("an extension its own FR value agrees with moves the close", () => {
  deepEqual(extensionClose(extension(), inForce), extensionDate());
  deepEqual(
    extensionClose(extension({ govinfo_text: null }), inForce),
    extensionDate({ usedGovinfo: false }),
  );
});

test("an FR close that is missing or not after publication is ignored, and noted", () => {
  const ignored = (value: string) =>
    extensionDate({
      reasons: [
        `2026-20001: FR comments_close_on ${value} ignored (not after publication 2026-09-20; FR extraction error)`,
      ],
    });
  deepEqual(
    extensionClose(extension({ fr_comments_close_on: null }), inForce),
    ignored("null"),
  );
  // On the publication date itself counts as not after it.
  for (const value of ["2026-09-20", "2026-09-11"])
    deepEqual(
      extensionClose(extension({ fr_comments_close_on: value }), inForce),
      ignored(value),
    );
});

test("an extension that is not understood says why", () => {
  const cases: [string, Partial<AmendmentEvidence>, unknown][] = [
    [
      "two deadlines",
      {
        govinfo_text: `${due("November 2, 2026")} ${due("November 20, 2026")} ${due("November 30, 2026")}`,
      },
      ambiguous(
        "2026-20001: several comment deadlines in published DATES text (2026-11-02, 2026-11-20, 2026-11-30)",
      ),
    ],
    [
      "dates but no deadline wording",
      {
        govinfo_text:
          "Comments should reach us November 20, 2026 or November 30, 2026.",
      },
      ambiguous(
        "2026-20001: published DATES text has comment date(s) 2026-11-20, 2026-11-30 but no recognized deadline",
      ),
    ],
    [
      "no date in the published text",
      { govinfo_text: "The comment period is extended." },
      none("2026-20001: no comment deadline in published DATES text"),
    ],
    [
      "no date in the FR text",
      { govinfo_text: null, fr_dates_text: null },
      none("2026-20001: no comment deadline in FR dates text"),
    ],
    [
      "other comment dates",
      {
        govinfo_text: `${due("November 2, 2026")} Letters are due November 20, 2026 or November 30, 2026.`,
      },
      ambiguous(
        "2026-20001: published DATES text has another comment date (2026-11-20, 2026-11-30) besides 2026-11-02",
      ),
    ],
    [
      "FR text against a plausible FR value",
      { govinfo_text: null, fr_comments_close_on: "2026-11-20" },
      ambiguous(
        "2026-20001: FR dates text says 2026-11-02 but comments_close_on says 2026-11-20",
      ),
    ],
    [
      "FR text alone",
      { govinfo_text: null, fr_comments_close_on: null },
      none(
        "2026-20001: FR dates text not corroborated by comments_close_on and no published text",
      ),
    ],
    [
      "published after the close",
      { publication_date: "2026-10-17" },
      ambiguous(
        "2026-20001: published 2026-10-17, after the close in force 2026-10-16 (a reopening in substance)",
      ),
    ],
    [
      "published text against a plausible FR value",
      { fr_comments_close_on: "2026-11-20" },
      ambiguous(
        "2026-20001: published text says 2026-11-02 but FR comments_close_on says 2026-11-20",
      ),
    ],
    [
      "restates the original close",
      {
        govinfo_text: due("October 16, 2026"),
        fr_comments_close_on: "2026-10-16",
      },
      ambiguous(
        "2026-20001: extension date 2026-10-16 does not move the close in force 2026-10-16 later",
      ),
    ],
  ];
  for (const [name, over, expected] of cases)
    deepEqual(extensionClose(extension(over), inForce), expected, name);
});

test("an extension published on the closing day is still in time", () => {
  deepEqual(
    extensionClose(extension({ publication_date: "2026-10-16" }), inForce),
    extensionDate(),
  );
});

test("restating a close an earlier amendment set confirms it", () => {
  deepEqual(
    extensionClose(extension(), {
      fr_close: "2026-11-02",
      fromAmendment: true,
    }),
    none(
      "2026-20001: restates the close in force 2026-11-02 set by an earlier amendment",
    ),
  );
});

// ── one correction ──────────────────────────────────────────────────────────────────────────────────

test("a correction of the close in the DATES section yields the new date", () => {
  deepEqual(correctionClose(correction(), inForce), {
    kind: "date",
    date: "2026-10-26",
    change: "correction",
    usedGovinfo: true,
    reasons: [],
  });
});

test("a correction that does not name a new close yields none", () => {
  deepEqual(
    correctionClose(correction({ govinfo_text: null }), inForce),
    none("2026-20001: correction without published text"),
  );
  for (const text of [
    reads("October 17, 2026", "October 26, 2026"), // not the close in force
    reads("October 16, 2026", "October 16, 2026"), // changes nothing
    reads("October 16, 2026", "the date above"), // not a date
    reads("the date above", "October 26, 2026"),
    reads("October 16, 2026", "October 26, 2026").replace("DATES", "first"),
    reads("October 16, 2026", "October 26, 2026").replace(
      "DATES",
      "DATES hearing",
    ),
  ])
    deepEqual(
      correctionClose(correction({ govinfo_text: text }), inForce),
      none("2026-20001: no DATES-section correction of the close 2026-10-16"),
      text,
    );
});

test("a correction that names several new closes is ambiguous", () => {
  deepEqual(
    correctionClose(
      correction({
        govinfo_text: `${reads("October 16, 2026", "October 26, 2026")} ${reads("October 16, 2026", "October 27, 2026")}`,
      }),
      inForce,
    ),
    ambiguous(
      "2026-20001: correction names several new closes (2026-10-26, 2026-10-27)",
    ),
  );
});

test("only an instruction's own sentence decides whether it applies", () => {
  const change = reads("October 16, 2026", "October 26, 2026");
  const outside = change.replace("DATES", "last");
  const date = (text: string) =>
    correctionClose(correction({ govinfo_text: text }), inForce).kind;
  // Neighbouring sentences neither block an instruction …
  equal(
    date(`The public hearing is unchanged. ${change} The hearing room moved.`),
    "date",
  );
  equal(
    date(`The hearing is unchanged. 12. ${change} 13. The room moved.`),
    "date",
  );
  // … nor lend it the DATES section.
  equal(date(`See DATES. ${outside}`), "none");
  equal(date(`${outside} See DATES.`), "none");
  // Two pairs in one sentence share its DATES section.
  equal(
    date(
      "In DATES, ``9 a.m.'' should read ``10 a.m.''; ``October 16, 2026'' should read ``October 26, 2026''.",
    ),
    "date",
  );
  // A quoted date that ends its sentence does not pull in the next one.
  equal(
    date(
      'In DATES, "October 16, 2026" should read "October 26, 2026." The hearing is unchanged.',
    ),
    "date",
  );
  // A sentence break inside the pair does not cut the instruction short.
  equal(
    date('In DATES, "October 16, 2026." Should read "October 26, 2026."'),
    "date",
  );
});

// ── the chain ───────────────────────────────────────────────────────────────────────────────────────

const amended = (over: Partial<Record<string, unknown>> = {}) => ({
  kind: "amended",
  date: "2026-11-02",
  amendment: extension(),
  change: "extension",
  observation_ids: ["fr-20001", "gov-20001"],
  ...over,
});

test("nothing to apply is none", () => {
  deepEqual(resolveAmendedClose(ORIGINAL, []), { kind: "none" });
  // An original without a close has nothing to amend, even when an extension carries a date.
  deepEqual(
    resolveAmendedClose({ ...ORIGINAL, fr_close: null }, [extension()]),
    { kind: "none" },
  );
  deepEqual(
    resolveAmendedClose({ ...ORIGINAL, fr_close: "2026-02-30" }, [extension()]),
    {
      kind: "none",
    },
  );
  // Neither an extension nor a correction.
  deepEqual(
    resolveAmendedClose(ORIGINAL, [extension({ is_extension: false })]),
    { kind: "none" },
  );
  deepEqual(
    resolveAmendedClose(ORIGINAL, [correction({ is_correction: false })]),
    { kind: "none" },
  );
  deepEqual(
    resolveAmendedClose(ORIGINAL, [correction({ govinfo_text: null })]),
    { kind: "none" },
  );
});

test("a document never amends itself", () => {
  deepEqual(
    resolveAmendedClose({ ...ORIGINAL, fr_document_number: doc("20001") }, [
      extension(),
    ]),
    { kind: "none" },
  );
  deepEqual(
    resolveAmendedClose({ ...ORIGINAL, fr_document_number: null }, [
      extension(),
    ]),
    amended(),
  );
});

test("a reopening or a withdrawal parks the window and is named", () => {
  deepEqual(
    resolveAmendedClose(ORIGINAL, [
      extension(),
      extension({ fr_document_number: doc("20002"), is_reopening: true }),
      extension({ fr_document_number: doc("20003"), is_withdrawal: true }),
    ]),
    ambiguous(
      "2026-20002: reopening never moves a close",
      "2026-20003: withdrawal never moves a close",
    ),
  );
});

test("a correction published after the close is ambiguous", () => {
  deepEqual(
    resolveAmendedClose(ORIGINAL, [
      correction({ publication_date: "2026-10-17" }),
    ]),
    ambiguous(
      "2026-20001: correction published 2026-10-17, after the close in force 2026-10-16",
    ),
  );
  equal(
    resolveAmendedClose(ORIGINAL, [
      correction({ publication_date: "2026-10-16" }),
    ]).kind,
    "amended",
  );
});

test("an amendment that is both an extension and a correction needs both readings", () => {
  const both = { is_extension: true, is_correction: true };
  // The correction reads as nothing; the extension supplies the date.
  deepEqual(
    resolveAmendedClose(ORIGINAL, [extension(both)]),
    amended({ amendment: extension(both) }),
  );
  // One unsafe reading is enough to stop, whatever the other says.
  deepEqual(
    resolveAmendedClose(ORIGINAL, [correction(both)]),
    ambiguous(
      "2026-20001: published DATES text has comment date(s) 2026-10-16, 2026-10-26 but no recognized deadline",
    ),
  );
  deepEqual(
    resolveAmendedClose(ORIGINAL, [
      correction({ ...both, publication_date: "2026-10-17" }),
    ]),
    ambiguous(
      "2026-20001: published DATES text has comment date(s) 2026-10-16, 2026-10-26 but no recognized deadline",
      "2026-20001: correction published 2026-10-17, after the close in force 2026-10-16",
    ),
  );
});

test("amendments published the same day must agree", () => {
  const other = (date: string, close: string) =>
    extension({
      fr_document_number: doc("20002"),
      fr_observation_id: obs("fr-20002"),
      govinfo_observation_id: obs("gov-20002"),
      govinfo_text: due(date),
      fr_comments_close_on: close,
    });
  deepEqual(
    resolveAmendedClose(ORIGINAL, [
      other("November 20, 2026", "2026-11-20"),
      extension(),
    ]),
    ambiguous(
      "amendments published 2026-09-20 disagree (2026-20001=2026-11-02, 2026-20002=2026-11-20)",
    ),
  );
  const same = other("November 2, 2026", "2026-11-02");
  deepEqual(
    resolveAmendedClose(ORIGINAL, [same, extension()]),
    amended({
      amendment: same,
      observation_ids: ["fr-20001", "gov-20001", "fr-20002", "gov-20002"],
    }),
  );
});

test("published text is cited only when it was read", () => {
  // A GovInfo row whose page had no DATES text: the date came from the FR fields.
  const e = extension({ govinfo_text: null });
  deepEqual(
    resolveAmendedClose(ORIGINAL, [e]),
    amended({ amendment: e, observation_ids: ["fr-20001"] }),
  );
  const unnumbered = extension({ govinfo_observation_id: null });
  deepEqual(
    resolveAmendedClose(ORIGINAL, [unnumbered]),
    amended({ amendment: unnumbered, observation_ids: ["fr-20001"] }),
  );
});

// ── corroboration ───────────────────────────────────────────────────────────────────────────────────

const outcomeOf = (
  e: AmendmentEvidence,
  over: { date?: string; reasons?: string[] } = {},
) =>
  ({
    kind: "amended",
    date: "2026-11-02",
    amendment: e,
    change: "extension",
    observation_ids: [e.fr_observation_id],
    ...over,
  }) satisfies AmendmentOutcome;

test("an amended close needs the portal or the amendment's own FR value to agree", () => {
  const silent = outcomeOf(extension({ fr_comments_close_on: null }));
  equal(corroborateAmendedClose(silent, "2026-11-02"), silent);
  const own = outcomeOf(extension());
  equal(corroborateAmendedClose(own, null), own);
  equal(corroborateAmendedClose(own, "2026-10-16"), own);

  deepEqual(
    corroborateAmendedClose(silent, null),
    ambiguous(
      "uncorroborated: 2026-11-02 (read from 2026-20001's text) matches neither the portal close (none) nor 2026-20001's own FR comments_close_on (none plausible)",
    ),
  );
  deepEqual(
    corroborateAmendedClose(
      outcomeOf(extension({ fr_comments_close_on: "2026-11-20" }), {
        reasons: ["a note"],
      }),
      "2026-10-16",
    ),
    ambiguous(
      "a note",
      "uncorroborated: 2026-11-02 (read from 2026-20001's text) matches neither the portal close (2026-10-16) nor 2026-20001's own FR comments_close_on (2026-11-20)",
    ),
  );
});

test("an FR value on or before the publication date corroborates nothing", () => {
  for (const date of ["2026-09-20", "2026-09-11"])
    deepEqual(
      corroborateAmendedClose(
        outcomeOf(extension({ fr_comments_close_on: date }), { date }),
        null,
      ),
      ambiguous(
        `uncorroborated: ${date} (read from 2026-20001's text) matches neither the portal close (none) nor 2026-20001's own FR comments_close_on (none plausible)`,
      ),
      date,
    );
});

test("only an amended outcome has an effect", () => {
  equal(
    amendmentEffect(outcomeOf(extension())),
    "amended:2026-11-02:extension",
  );
  equal(amendmentEffect(undefined), "unchanged");
  equal(amendmentEffect({ kind: "none" }), "unchanged");
  equal(amendmentEffect({ kind: "ambiguous", reasons: ["x"] }), "unchanged");
});

// ── freshness against a human verdict ───────────────────────────────────────────────────────────────

const AT = "2026-10-01T00:00:00.000Z";
const BEFORE = "2026-09-30T23:59:59.999Z";
const AFTER = "2026-10-01T00:00:00.001Z";
const cutoff = new Date(AT).getTime();

test("evidence fetched exactly at the verdict was known to it", () => {
  const known = extension({ fr_fetched_at: AT, govinfo_fetched_at: AT });
  const [same] = amendmentsAsOf([known], cutoff);
  equal(same, known);
  deepEqual(amendmentsAsOf([extension({ fr_fetched_at: AFTER })], cutoff), []);
  deepEqual(amendmentsAsOf([extension({ fr_fetched_at: null })], cutoff), []);
});

test("published text fetched after the verdict is set aside, the amendment kept", () => {
  for (const when of [AFTER, null, undefined]) {
    const e = extension({ govinfo_fetched_at: when });
    deepEqual(amendmentsAsOf([e], cutoff), [
      {
        ...e,
        govinfo_text: null,
        govinfo_observation_id: null,
        govinfo_fetched_at: null,
      },
    ]);
  }
  // Without text there is nothing to set aside.
  const textless = extension({ govinfo_text: null, govinfo_fetched_at: AFTER });
  equal(amendmentsAsOf([textless], cutoff)[0], textless);
});

test("with a history, the state at the verdict must hold through every later one", () => {
  const changed = (...timeline: [string, AmendmentEvidence[]][]) =>
    amendmentChangedSince(cutoff, undefined, {
      original: ORIGINAL,
      amendments: [],
      timeline: timeline.map(([at, amendments]) => ({ at, amendments })),
    });
  equal(changed(), false);
  equal(changed([AT, [extension()]]), false);
  equal(changed([AFTER, [extension()]]), true);
  // The state fetched exactly at the verdict is the one the verdict saw.
  equal(changed([BEFORE, []], [AT, [extension()]]), false);
  equal(
    changed([BEFORE, []], [AT, [extension()]], [AFTER, [extension()]]),
    false,
  );
  equal(
    changed([BEFORE, [extension()]], [AT, []], [AFTER, [extension()]]),
    true,
  );
  // A change that was later undone still counts.
  equal(
    changed(
      [AT, [extension()]],
      [AFTER, []],
      ["2026-10-02T00:00:00.000Z", [extension()]],
    ),
    true,
  );
});

test("without a history, today's evidence is compared with what was known", () => {
  const since = (e: AmendmentEvidence, outcome?: AmendmentOutcome) =>
    amendmentChangedSince(cutoff, outcome, {
      original: ORIGINAL,
      amendments: [e],
    });
  equal(since(extension()), false);
  equal(since(extension({ fr_fetched_at: AFTER })), true);
  // The caller's outcome (here: not corroborated) wins over a fresh reading.
  equal(since(extension(), { kind: "ambiguous", reasons: [] }), true);
});

test("with only an outcome, the fetch times of the rows it used decide", () => {
  const changed = (over: Partial<AmendmentEvidence>, used: string[]) => {
    const e = extension({ fr_fetched_at: AT, govinfo_fetched_at: AT, ...over });
    return amendmentChangedSince(
      cutoff,
      { ...outcomeOf(e), observation_ids: used.map(obs) },
      undefined,
    );
  };
  const both = ["fr-20001", "gov-20001"];
  equal(changed({}, both), false);
  equal(changed({ fr_fetched_at: AFTER }, both), true);
  equal(changed({ fr_fetched_at: null }, both), true);
  equal(changed({ govinfo_fetched_at: AFTER }, both), true);
  // Published text the outcome did not read cannot make it new.
  equal(changed({ govinfo_fetched_at: AFTER }, ["fr-20001"]), false);
  equal(
    changed({ govinfo_observation_id: null, govinfo_fetched_at: null }, [
      "fr-20001",
    ]),
    false,
  );
  equal(amendmentChangedSince(cutoff, { kind: "none" }, undefined), false);
  equal(amendmentChangedSince(cutoff, undefined, undefined), false);
});
