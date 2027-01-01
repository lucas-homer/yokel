/**
 * reconcile-fields.test.ts — what the engine reads out of a raw payload, and the Eastern-date helpers.
 * PURE (no DB). Whole results are compared, so a field that quietly degrades (or quietly doesn't) shows.
 */
import { deepEqual, equal, throws } from "node:assert/strict";
import { test } from "node:test";
import {
  easternCalendarDate,
  frCloseDateToUtcInstant,
  utcCalendarDate,
} from "../src/reconcile/eastern-date.js";
import {
  derivedIsCorrection,
  extractFr,
  extractRegs,
  frDocNumberFromUrl,
} from "../src/reconcile/extract.js";

const DOC_URL = "https://www.federalregister.gov/api/v1/documents";

const NO_FR = {
  commentsCloseOn: null,
  datesText: null,
  title: null,
  publicationDate: null,
  documentNumber: null,
  commentUrl: null,
  docketIds: [],
  rin: null,
  rins: [],
  citation: null,
  correctionOf: null,
  corrections: [],
};
const NO_REGS = {
  commentEndDate: null,
  openForComment: null,
  withdrawn: null,
  allowLateComments: null,
  withinCommentPeriod: null,
  docketId: null,
};

// ── Federal Register ────────────────────────────────────────────────────────────────────────────────

test("every Federal Register field is read", () => {
  deepEqual(
    extractFr({
      comments_close_on: "2026-07-20",
      dates: "Comments are due July 20, 2026.",
      title: "A rule",
      publication_date: "2026-05-20",
      document_number: "2026-10000",
      comment_url: "https://www.regulations.gov/commenton/X",
      docket_ids: ["EPA-1", "EPA-2"],
      regulation_id_numbers: ["2060-AA01", " 2060-AA02 "],
      citation: " 91 FR 57828 ",
      correction_of: `${DOC_URL}/2026-09999`,
      corrections: [`${DOC_URL}/C1-2026-10000`],
    }),
    {
      commentsCloseOn: "2026-07-20",
      datesText: "Comments are due July 20, 2026.",
      title: "A rule",
      publicationDate: "2026-05-20",
      documentNumber: "2026-10000",
      commentUrl: "https://www.regulations.gov/commenton/X",
      docketIds: ["EPA-1", "EPA-2"],
      rin: "2060-AA01",
      rins: ["2060-AA01", "2060-AA02"],
      citation: "91 FR 57828",
      correctionOf: "2026-09999",
      corrections: ["C1-2026-10000"],
    },
  );
});

test("a payload that is not an object has no fields", () => {
  for (const raw of [null, undefined, "text", 42, true, [], {}]) {
    deepEqual(extractFr(raw), NO_FR, JSON.stringify(raw));
    deepEqual(extractRegs(raw), NO_REGS, JSON.stringify(raw));
  }
});

test("a Federal Register value of the wrong kind is absent, not passed on", () => {
  deepEqual(
    extractFr({
      comments_close_on: 20260720,
      dates: "",
      title: ["A rule"],
      publication_date: null,
      document_number: "",
      comment_url: {},
      docket_ids: ["EPA-1", 7, null],
      regulation_id_numbers: [null, "", "  ", "2060-AA01"],
      citation: "  ",
      correction_of: "/",
      corrections: ["", 3, `${DOC_URL}/C1-2026-10000`],
    }),
    {
      ...NO_FR,
      docketIds: ["EPA-1"],
      rin: "2060-AA01",
      rins: ["2060-AA01"],
      corrections: ["C1-2026-10000"],
    },
  );
  deepEqual(extractFr({ docket_ids: "EPA-1", corrections: DOC_URL }), NO_FR);
});

test("a close date that does not exist is absent", () => {
  const close = (comments_close_on: unknown) =>
    extractFr({ comments_close_on }).commentsCloseOn;
  equal(close("2028-02-29"), "2028-02-29");
  for (const bad of [
    "2026-02-29",
    "2026-02-30",
    "2026-04-31",
    "2026-13-01",
    "2026-00-15",
    "2026-07-00",
    "2026-7-20",
    "x2026-07-20",
    "2026-07-20T00:00:00Z",
    "July 20, 2026",
    "",
    null,
  ])
    equal(close(bad), null, String(bad));
});

test("a document number is the last part of its URL", () => {
  for (const [url, number] of [
    [`${DOC_URL}/2026-18574`, "2026-18574"],
    [`${DOC_URL}/2026-18574/`, "2026-18574"],
    [`${DOC_URL}/2026-18574//`, "2026-18574"],
    [`${DOC_URL}/2026-18574.json`, "2026-18574"],
    [`${DOC_URL}/2026-18574.JSON?fields=title/x`, "2026-18574"],
    [`${DOC_URL}/2026-18574#part/2`, "2026-18574"],
    [`${DOC_URL}/2026.json-18574`, "2026.json-18574"],
    [" 2026-18574 ", "2026-18574"],
    [`${DOC_URL}/.json`, null],
    ["?x", null],
    ["//", null],
    ["  ", null],
    ["", null],
    [null, null],
    [7, null],
  ] as const)
    equal(frDocNumberFromUrl(url), number, String(url));
});

test("a correction is known by its flag or by the document it corrects", () => {
  const is = (is_correction: boolean, raw: unknown) =>
    derivedIsCorrection({ is_correction, raw });
  equal(is(true, {}), true);
  equal(is(true, null), true);
  equal(is(false, { correction_of: `${DOC_URL}/2026-18574` }), true);
  equal(is(false, { correction_of: null }), false);
  equal(is(false, null), false);
});

// ── Regulations.gov ─────────────────────────────────────────────────────────────────────────────────

test("every Regulations.gov field is read, and only as the right kind", () => {
  const attributes = {
    commentEndDate: "2026-07-21T03:59:59Z",
    openForComment: true,
    withdrawn: false,
    allowLateComments: true,
    withinCommentPeriod: false,
    docketId: "EPA-1",
  };
  deepEqual(extractRegs({ data: { attributes } }), attributes);
  deepEqual(
    extractRegs({
      data: {
        attributes: {
          commentEndDate: "",
          openForComment: "true",
          withdrawn: 1,
          allowLateComments: null,
          withinCommentPeriod: {},
          docketId: 7,
        },
      },
    }),
    NO_REGS,
  );
  for (const raw of [
    { data: null },
    { data: {} },
    { data: { attributes: null } },
  ])
    deepEqual(extractRegs(raw), NO_REGS, JSON.stringify(raw));
});

// ── Eastern dates ───────────────────────────────────────────────────────────────────────────────────

test("an instant falls on its Eastern calendar date, summer and winter", () => {
  for (const [instant, eastern, utc] of [
    ["2026-07-21T03:59:59Z", "2026-07-20", "2026-07-21"],
    ["2026-07-21T04:00:00Z", "2026-07-21", "2026-07-21"],
    ["2026-07-21T16:30:00Z", "2026-07-21", "2026-07-21"],
    ["2027-01-01T04:59:59Z", "2026-12-31", "2027-01-01"],
    ["2027-01-01T05:00:00Z", "2027-01-01", "2027-01-01"],
  ] as const) {
    equal(easternCalendarDate(new Date(instant)), eastern, instant);
    equal(utcCalendarDate(new Date(instant)), utc, instant);
  }
  throws(() => easternCalendarDate(new Date("soon")));
  throws(() => utcCalendarDate(new Date("soon")));
});

test("a Federal Register close is 11:59:59 p.m. Eastern on its date", () => {
  for (const [date, instant] of [
    ["2026-07-20", "2026-07-21T03:59:59.000Z"],
    ["2026-12-31", "2027-01-01T04:59:59.000Z"],
    // The days the clocks change: the evening is already on the new time.
    ["2026-03-08", "2026-03-09T03:59:59.000Z"],
    ["2026-11-01", "2026-11-02T04:59:59.000Z"],
  ] as const)
    equal(frCloseDateToUtcInstant(date), instant, date);
  for (const bad of ["", "July 20", "x2026-07-20", "2026-07-20T00:00:00Z"])
    throws(
      () => frCloseDateToUtcInstant(bad),
      {
        message: `frCloseDateToUtcInstant: expected "YYYY-MM-DD", got "${bad}"`,
      },
      bad,
    );
});
