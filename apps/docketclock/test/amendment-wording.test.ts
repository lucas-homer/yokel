/**
 * amendment-wording.test.ts — the wording rules behind an amended close, one table per rule: what counts
 * as a real date, which dates are citations or replaced closes, which sentences are about comments, and
 * which words a correction may contain. PURE (no DB).
 *
 * Mutation testing showed the end-to-end amendment tests reach these rules without pinning them: a wrong
 * reading of one phrase usually still ended in the same outcome for another reason.
 */
import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import {
  commentDeadlines,
  correctionQualifiers,
  deadlineClauses,
  deadlineDates,
  parseLongDate,
  shouldReadPairs,
} from "../src/reconcile/amendment.js";
import { validCalendarDate } from "../src/reconcile/eastern-date.js";

const LIVE = "Comments must be received by October 16, 2026.";

/** The reading of the live deadline (October 16) next to one more sentence about some other date. */
const alongside = (sentence: string) => commentDeadlines(`${LIVE} ${sentence}`);
const ONLY_THE_DEADLINE = { candidates: ["2026-10-16"], others: [] };

// ── dates ───────────────────────────────────────────────────────────────────────────────────────────

test("a written date must exist on the calendar", () => {
  equal(parseLongDate("February 28, 2026"), "2026-02-28");
  equal(parseLongDate("February 29, 2028"), "2028-02-29");
  equal(parseLongDate("october 6, 2026"), "2026-10-06");
  for (const s of [
    "February 29, 2026",
    "February 30, 2026",
    "April 31, 2026",
    "October 0, 2026",
    "October 32, 2026",
    "December 32, 2026",
  ])
    equal(parseLongDate(s), null, s);
  deepEqual(deadlineDates("Comments are due by February 30, 2026."), []);
});

test("a YYYY-MM-DD value must be exactly one real date", () => {
  equal(validCalendarDate("2026-10-16"), "2026-10-16");
  equal(validCalendarDate("2028-02-29"), "2028-02-29");
  for (const s of [
    null,
    undefined,
    "",
    "soon",
    "2026-02-30",
    "2026-04-31",
    "2026-13-01",
    "2026-00-10",
    "2026-10-00",
    "x2026-10-16",
    "2026-10-16x",
    "2026-10-16T00:00:00Z",
    "October 16, 2026",
  ])
    equal(validCalendarDate(s), null, String(s));
});

// ── citations and past closes ───────────────────────────────────────────────────────────────────────

const D = "September 10, 2026";

function* cited(): Generator<string> {
  yield `The proposed rule was published ${D}.`;
  yield `The proposed rule was published on ${D}.`;
  yield `The proposed rule was published (${D}).`;
  yield `The proposed rule was published in the Federal Register of ${D}.`;
  yield `The proposed rule was published in the Federal Register (FR) on ${D}.`;
  yield `The proposed rule was published in the Federal Register (${D}).`;
  yield `The proposed rule was published at 91 FR 48210 on ${D}.`;
  yield `The proposed rule was published at 91 FR 48210, ${D}.`;
  yield `The proposed rule was published at 91 FR 48210 (${D}).`;
  yield `Dated: ${D}.`;
  yield `Dated:${D}.`;
  yield `The rule was published on September 11, 2026, dated ${D}.`;
  yield `The rule was published on September 11, 2026; dated ${D}.`;
  for (const when of ["originally", "previously"])
    for (const verb of [
      "published",
      "scheduled",
      "set",
      "announced",
      "established",
    ])
      for (const to of ["", " to close", " to end", " to expire"])
        for (const on of ["", " on", " for"])
          yield `The period was ${when} ${verb}${to}${on} ${D}.`;
  for (const was of ["was", "were", "had been"])
    for (const verb of ["scheduled", "set", "due", "expected"])
      for (const to of ["close", "end", "expire"])
        for (const on of ["", " on"])
          yield `The period ${was} ${verb} to ${to}${on} ${D}.`;
  for (const closed of ["closed", "ended", "expired"])
    for (const on of ["", " on"]) {
      yield `The period would have ${closed}${on} ${D}.`;
      for (const that of ["", " that", " which"])
        yield `The comment period${that} ${closed}${on} ${D}.`;
    }
  for (const extend of ["extend", "extends", "extended", "extending"])
    for (const what of ["", " the comment period", " the deadline"])
      yield `We are here to ${extend}${what} from ${D}.`;
}

test("a citation or a past close is not a second deadline", () => {
  for (const s of cited()) deepEqual(alongside(s), ONLY_THE_DEADLINE, s);
});

test("the date a sentence says is being replaced is not a second deadline", () => {
  for (const sep of ["", ","])
    for (const comment of ["", "comment "])
      for (const what of ["due date", "deadline", "closing date", "close date"])
        for (const verb of [
          "is",
          "are",
          "was",
          "were",
          "has been",
          "have been",
          "is being",
        ]) {
          const s = `The ${D}${sep} ${comment}${what} for this action ${verb} extended.`;
          deepEqual(alongside(s), ONLY_THE_DEADLINE, s);
        }
  deepEqual(
    deadlineDates(`The period through ${D}, closing date is extended.`),
    [],
  );
});

test("wording that only resembles a citation still counts as a live date", () => {
  for (const s of [
    "Letters must be dated November 20, 2026.",
    "Letters must be Dated: November 20, 2026.",
    "The published form must be dated November 20, 2026.",
    "The electronic docket will be closed on November 20, 2026.",
    "The period has been scheduled to close on November 20, 2026.",
    "The period is scheduled to close on November 20, 2026.",
    `The rule was published on September 11, 2026, dated ${D}, and letters are due November 20, 2026.`,
    `The comment period closed on ${D}, and now runs again, ending November 20, 2026.`,
    "Letters are due November 20, 2026, although the deadline for exhibits is extended.",
  ])
    deepEqual(
      alongside(s),
      { candidates: ["2026-10-16"], others: ["2026-11-20"] },
      s,
    );
});

test("a signature line does not hide the deadline that follows it", () => {
  deepEqual(deadlineDates(`Dated: ${D}. ${LIVE}`), ["2026-10-16"]);
});

test("capital letters and line breaks change nothing", () => {
  deepEqual(
    deadlineDates("ORIGINALLY SCHEDULED TO CLOSE ON OCTOBER 16, 2026"),
    [],
  );
  deepEqual(
    alongside(`The rule was\n  published in  the\nFederal Register  on ${D}.`),
    ONLY_THE_DEADLINE,
  );
  deepEqual(
    deadlineDates(
      `The comment period was originally  scheduled\n to close on ${D}.`,
    ),
    [],
  );
});

test("no text has no dates", () => {
  for (const s of [null, undefined, ""]) {
    deepEqual(deadlineDates(s), []);
    deepEqual(commentDeadlines(s), { candidates: [], others: [] });
  }
});

test("one deadline stated twice is still one deadline", () => {
  deepEqual(
    alongside("Again, comments must be received by October 16, 2026."),
    {
      candidates: ["2026-10-16"],
      others: [],
    },
  );
  deepEqual(
    alongside("Letters are due November 20, 2026. Again, November 20, 2026."),
    { candidates: ["2026-10-16"], others: ["2026-11-20"] },
  );
});

// ── clause roles ────────────────────────────────────────────────────────────────────────────────────

const roles = (text: string) => deadlineClauses(text).map((c) => c.role);

test("a sentence about an event is not about comments", () => {
  for (const event of [
    "hearing",
    "hearings",
    "meeting",
    "meetings",
    "meet",
    "meets",
    "register",
    "registering",
    "registration",
    "request to speak",
    "requests to present",
    "requesting to appear",
    "requested to speak",
    "request to testify",
    "request a hearing",
    "request for a public hearing",
    "speaker",
    "speakers",
    "testify",
    "testimony",
    "attend",
    "attendance",
    "webinar",
    "webinars",
    "workshop",
    "workshops",
    "listening session",
    "listening sessions",
    "conference",
    "outline",
    "outlines",
    "effective",
  ]) {
    deepEqual(
      roles(`The ${event} by November 18, 2026.`),
      ["noncomment"],
      event,
    );
    deepEqual(
      roles(`Comments and ${event} by November 18, 2026.`),
      ["unresolved"],
      event,
    );
  }
});

test("a sentence that names no role stays neutral", () => {
  for (const s of [
    "They should be sent by November 18, 2026.",
    "See the Federal Register of November 18, 2026.",
    "A request to the agency is due November 18, 2026.",
    "The information collection ends November 18, 2026.",
  ])
    deepEqual(roles(s), ["neutral"], s);
});

test("comments on an information collection are not comments on the rule", () => {
  for (const pra of [
    "information collection",
    "collection of information",
    "collections of information",
    "Paperwork Reduction Act burden",
    "form sent to OMB",
  ])
    deepEqual(
      roles(`Comments on the ${pra} are due November 20, 2026.`),
      ["unresolved"],
      pra,
    );
  deepEqual(roles("Comments on the rule are due November 20, 2026."), [
    "comment",
  ]);
});

test("a sentence that mixes comments and an event is read clause by clause", () => {
  deepEqual(
    deadlineClauses(
      "Comments are due November 2, 2026; the hearing is November 18, 2026;send it early; comments on the information collection close November 20, 2026; comments at the hearing are recorded.",
    ),
    [
      { text: "Comments are due November 2, 2026", role: "comment" },
      { text: "the hearing is November 18, 2026", role: "noncomment" },
      { text: "send it early", role: "unresolved" },
      {
        text: "comments on the information collection close November 20, 2026",
        role: "unresolved",
      },
      { text: "comments at the hearing are recorded.", role: "unresolved" },
    ],
  );
});

test("a sentence only about comments is not split at a semicolon", () => {
  const s = "Comments are due November 2, 2026; send them early.";
  deepEqual(deadlineClauses(s), [{ text: s, role: "comment" }]);
});

test("text is split into sentences at capitals, quotes, parentheses and list markers", () => {
  deepEqual(
    deadlineClauses(
      "  One.''  Two!\nThree? (Four.) \"Five.\" “Six.” `Seven. 10. Eight. 2.  Nine at 5 p.m. on v. 2026. ",
    ).map((c) => c.text),
    [
      "One.''",
      "Two!",
      "Three?",
      '(Four.) "Five."',
      "“Six.”",
      "`Seven.",
      "10.",
      "Eight.",
      "2.",
      "Nine at 5 p.m. on v. 2026.",
    ],
  );
  deepEqual(deadlineClauses(" \n "), []);
});

// ── corrections ─────────────────────────────────────────────────────────────────────────────────────

test("a should-read pair is found in every quoting style", () => {
  const pair = [{ from: "A", to: "B" }];
  for (const s of [
    "``A'' should read ``B''.",
    '"A" should read "B".',
    "“A” should read “B”.",
    "``A'', should read ``B''.",
    "``A'' , should read ``B''.",
    "`` A '' should\n read  `` B ''.",
  ])
    deepEqual(shouldReadPairs(s), pair, s);
  deepEqual(shouldReadPairs(null), []);
  deepEqual(shouldReadPairs("``A'' is now ``B''."), []);
});

test("a correction may say where the text is and that it is the comment date", () => {
  for (const s of [
    "On page 5, in the first column, in the second line from the top of the page,",
    "On pages 5, 6 and 7, in columns and lines under the same heading, last paragraph,",
    "On pages 5-7, in the 3rd line and 22nd line of paragraphs and sections,",
    "In paragraph (a) and paragraph (10), on the same pages, in section caption, at the bottom,",
    "In column 2, line 14, paragraph 3,",
    "In the first-column 2-top line,",
    "the date in``October 16, 2026'' should read ``October 26, 2026''and",
    "the comment date should read as follows",
    "at 91 FR 48210 [[Page 48210]] in the DATES section,",
    "the comment period is to close, comments are to be received and submitted",
    "the date by which to submit a comment, an eighth line to receive",
    "the closing date and deadline must be corrected as follows:",
    "make the following corrections: a correction reads",
    "In notice document 2026-18574 beginning on page 48210 in the issue of Friday, September 11, 2026, make the following correction:",
    "in proposed rule document 2026-18574 beginning on page 48210, make the following corrections:",
    "In the DATES section, ``October 16, 2026'' should read ``October 26, 2026''.",
  ])
    deepEqual(correctionQualifiers(s), [], s);
  for (const n of [
    "third",
    "fourth",
    "fifth",
    "sixth",
    "seventh",
    "eighth",
    "ninth",
    "tenth",
    "eleventh",
    "twelfth",
    "thirteenth",
    "fourteenth",
    "fifteenth",
    "sixteenth",
    "seventeenth",
    "eighteenth",
    "nineteenth",
    "twentieth",
  ])
    deepEqual(correctionQualifiers(`in the ${n} line`), [], n);
  // GPO prints an ordinal's suffix as a separate word when it is superscript in the source.
  for (const suffix of ["st", "nd", "rd", "th"])
    deepEqual(correctionQualifiers(`the ${suffix} line`), [], suffix);
  deepEqual(correctionQualifiers(""), []);
});

test("line breaks and page markers inside a correction change nothing", () => {
  deepEqual(correctionQualifiers("on  page\n 5, in\n\n line  12"), []);
  // GPO prints the marker wherever the page turns, even between a number and its noun.
  for (const marker of [
    "[[Page 48211]]",
    " [[Page 48211]] ",
    " [[ Page 48211 ]]",
    "[[Page 48211]] ",
  ])
    deepEqual(
      correctionQualifiers(`in the 22nd${marker}line`),
      [],
      `"${marker}"`,
    );
});

test("any other word or number is a qualifier", () => {
  deepEqual(correctionQualifiers("the date for oral presentations"), [
    "oral",
    "presentations",
  ]);
  deepEqual(correctionQualifiers('for the "Public Hearing"'), [
    "public",
    "hearing",
  ]);
  deepEqual(correctionQualifiers("on Form-1 and PM2.5 for page x"), [
    "form-1",
    "pm2.5",
    "x",
  ]);
  // A number counts as location only in its own form.
  deepEqual(correctionQualifiers("line 5 of 30, 3rd date, section 12"), [
    "30",
    "3rd",
    "12",
  ]);
});
