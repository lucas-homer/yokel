/**
 * Type tests: compiled by `pnpm typecheck`, never run (the test runner only picks up `*.test.ts`).
 *
 * Every `@ts-expect-error` below marks a call the compiler MUST refuse. If someone loosens `OcdId` back to a
 * plain string, these lines start compiling, TypeScript reports the directive as unused, and the type check
 * fails. That is the point: the brand itself is under test, not just the code that uses it.
 */
import { makeOcdId, OcdId } from "@yokel/contracts";
import type { Sql } from "../src/db/client.js";
import { listConflicts } from "../src/api/queries.js";
import { reconcileOcdId } from "../src/reconcile/reconcile-window.js";
import { reviewShow } from "../src/review/core.js";

declare const sql: Sql;
declare const frDocNum: string;
declare const observationId: string;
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

// The brand only narrows: an OcdId still goes anywhere a string does (SQL params, logs, maps keyed by string).
export const asText: string = minted;
