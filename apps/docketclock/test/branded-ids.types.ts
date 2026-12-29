/**
 * Type tests: compiled by `pnpm typecheck`, never run (the test runner only picks up `*.test.ts`).
 *
 * Every `@ts-expect-error` below marks a call the compiler MUST refuse. If someone loosens one of the branded
 * ids (OcdId, ObservationId, FrDocumentNumber, RegsDocumentId) back to a plain string, these lines start
 * compiling, TypeScript reports the directive as unused, and the type check fails. That is the point: the
 * brand itself is under test, not just the code that uses it.
 */
import {
  FrDocumentNumber,
  makeOcdId,
  ObservationId,
  OcdId,
  RegsDocumentId,
  type Observation,
} from "@yokel/contracts";
import type { Sql } from "../src/db/client.js";
import { listConflicts } from "../src/api/queries.js";
import { reconcileOcdId } from "../src/reconcile/reconcile-window.js";
import { reviewShow } from "../src/review/core.js";
import { stampChecked } from "../src/poll/cursor.js";
import { fetchFrDocument } from "../src/sources/federal-register.js";
import { fetchRegsDocument } from "../src/sources/regulations-gov.js";

declare const sql: Sql;
declare const frDocNum: string;
declare const observationId: string;
declare const frNumber: FrDocumentNumber;
declare const regsId: RegsDocumentId;
declare const obsId: ObservationId;
const now = new Date();

// The two ways to get an OcdId: mint it from a source id, or parse (validate) one that arrived as text.
export const minted: OcdId = makeOcdId({ frDocNum });
export const parsed: OcdId = OcdId.parse(
  "ocd-participation-window/federal/2026-12345",
);

// @ts-expect-error a plain string is not an OcdId until it has been parsed
export const unparsed: OcdId = "ocd-participation-window/federal/2026-12345";

// @ts-expect-error a Federal Register document number is not a window id
export const swapped = reconcileOcdId(sql, frDocNum, now);

// @ts-expect-error an observation id is not a window id
export const wrongId = reviewShow(sql, observationId);

// @ts-expect-error the conflicts filter takes a window id, not raw query-string text
export const rawFilter = listConflicts(sql, { ocdId: frDocNum });

// ── ObservationId, FrDocumentNumber, RegsDocumentId: no format rule, so the brand guards mix-ups only ──

export const frParsed: FrDocumentNumber = FrDocumentNumber.parse("2026-12345");
export const regsParsed: RegsDocumentId = RegsDocumentId.parse(
  "EPA-HQ-OAR-2021-0317-0001",
);
export const obsParsed: ObservationId = ObservationId.parse(
  "00000000-0000-4000-8000-000000000001",
);

// @ts-expect-error a plain string is not an FR document number until it has been parsed
export const frUnparsed: FrDocumentNumber = "2026-12345";

// @ts-expect-error an FR document number is not a Regulations.gov document id
export const regsFetchOfFr = fetchRegsDocument(frNumber);

// @ts-expect-error a Regulations.gov document id is not an FR document number
export const frFetchOfRegs = fetchFrDocument(regsId);

// @ts-expect-error an observation id is not a Regulations.gov document id
export const stampObs = stampChecked(sql, obsId, now);

export const rowWithRegsId: Pick<Observation, "fr_document_number"> = {
  // @ts-expect-error the log's document-number column only takes a parsed FR document number
  fr_document_number: regsId,
};

// @ts-expect-error a window id is not an observation id
export const obsFromWindow: ObservationId = minted;

// The brands only narrow: each one still goes anywhere a string does (SQL params, logs, maps keyed by string).
export const asText: string = minted;
export const idsAsText: string[] = [frNumber, regsId, obsId];
