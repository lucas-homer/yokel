/**
 * Ingestion — write an Observation candidate THROUGH the append-only log, with payload-hash dedupe.
 *
 * The log is the spine (docs/architecture/docketclock.md): every distinct raw payload appends exactly
 * one immutable row. Re-fetching the SAME payload must NOT append a duplicate — we skip the insert if
 * the candidate's payload_hash equals the LATEST row for that (source, document_id). The document key is
 * source-specific: FR keys on fr_document_number (observations_fr_doc_idx), Regs.gov on regs_document_id
 * (observations_regs_doc_idx). The insert and its observation_targets fan-out (M:N: one notice -> many
 * windows) happen in ONE transaction.
 */
import type { Sql, SqlHandle } from "../db/client.js";
import {
  ObservationCandidateSchema,
  type ObservationCandidate,
} from "../sources/observation-candidate.js";
import type { OcdId } from "@yokel/contracts";
import type { ObservationId } from "@yokel/contracts";

export interface IngestResult {
  inserted: boolean;
  observationId: ObservationId | null;
  ocdId: OcdId;
}

/**
 * Insert the candidate as a new Observation row (+ primary observation_target), unless its payload_hash
 * matches the latest stored row for the same source document — in which case skip (idempotent re-fetch).
 *
 * The dedupe lookup keys on (source, <document-key>) ordered by fetched_at desc, exactly the shape the
 * per-source latest-first index serves (observations_fr_doc_idx / observations_regs_doc_idx).
 *
 * Runs the whole unit (dedupe read + insert + target) in ONE transaction of its own. A caller that
 * already holds a transaction (the review CLI's evidence-bound write, PR-A2) uses
 * ingestObservationWithin on its `tx` instead — postgres.js's `begin` on a transaction-scoped handle
 * would open a SECOND transaction on another pooled connection, not a nested one.
 */
export async function ingestObservation(
  sql: Sql,
  candidate: ObservationCandidate,
): Promise<IngestResult> {
  return sql.begin((tx) => ingestObservationWithin(tx, candidate));
}

/**
 * The ingest unit on a caller-supplied transaction handle. Same statements, same dedupe rule, same
 * typed-raw gate; atomicity is the caller's transaction (which ingestObservation supplies by default).
 */
export async function ingestObservationWithin(
  tx: SqlHandle,
  candidate: ObservationCandidate,
): Promise<IngestResult> {
  const ocdId = candidate.ocd_id;

  // TYPED-RAW GATE (Slice R, PR-R1 review finding): a human_review candidate is schema-validated at
  // the ingest seam, so a freeform/malformed verdict can never enter the log — the contract's
  // "typed payload, never freeform JSON" decision is enforced where the write happens, not left to
  // caller discipline. Scoped to human_review ONLY: the three machine sources deliberately carry
  // their whole upstream payloads as unknown `raw` (validating them here would add a hot-path parse
  // over large payloads for zero constraint gain — their shape is the upstream API's business).
  if (candidate.source === "human_review") {
    ObservationCandidateSchema.parse(candidate);
  }

  // Dedupe: compare against the LATEST payload for this source's document key (FR -> fr_document_number,
  // Regs.gov -> regs_document_id, human_review -> ocd_id: a verdict has no source document — its
  // natural key IS the window it resolves, so an identical retried verdict dedupes against the latest
  // one for that window instead of appending a duplicate). If the key is absent there is nothing to
  // dedupe against (insert unconditionally).
  //
  // CONCURRENCY(single-writer): this read-then-insert assumes ONE ingest writer (the differential
  // polling loop), so the latest-hash check can't race. Deliberately NOT a UNIQUE(payload_hash)
  // constraint — the log is an append-only time series and the same hash legitimately RE-appears
  // when a payload changes and later reverts; we only skip an *immediate* re-fetch of the latest.
  // When multi-writer ingest arrives, harden with an advisory lock / serializable txn (or tolerate
  // the rare benign duplicate, since replay is idempotent) — not a hash uniqueness constraint.
  // (The human_review CLI is interactive today, but PR-R3's resolve command retries like any
  // network client — the ocd_id key makes that retry idempotent by the same rule as a re-fetch.)
  const dedupeColumn =
    candidate.source === "regulations_gov"
      ? "regs_document_id"
      : candidate.source === "human_review"
        ? "ocd_id"
        : "fr_document_number";
  const dedupeValue =
    candidate.source === "regulations_gov"
      ? candidate.regs_document_id
      : candidate.source === "human_review"
        ? candidate.ocd_id
        : candidate.fr_document_number;
  if (dedupeValue) {
    const [latest] = await tx<{ payload_hash: string }[]>`
      select payload_hash
      from observations
      where source = ${candidate.source}
        and ${tx(dedupeColumn)} = ${dedupeValue}
      order by fetched_at desc
      limit 1
    `;
    if (latest && latest.payload_hash === candidate.payload_hash) {
      return { inserted: false, observationId: null, ocdId };
    }
  }

  // Insert the row and its primary target atomically (the caller's transaction) — a row without its
  // target would be a half-written observation the M:N fan-out can't see.
  const [row] = await tx<{ observation_id: ObservationId }[]>`
    insert into observations
      (ocd_id, source, fr_document_number, regs_document_id, regs_object_id,
       payload_hash, fetched_at, parser_version, raw_dates_text,
       is_extension, is_correction, is_withdrawal, is_reopening, raw)
    values
      (${candidate.ocd_id}, ${candidate.source}, ${candidate.fr_document_number},
       ${candidate.regs_document_id}, ${candidate.regs_object_id},
       ${candidate.payload_hash}, ${candidate.fetched_at}, ${candidate.parser_version},
       ${candidate.raw_dates_text}, ${candidate.is_extension}, ${candidate.is_correction},
       ${candidate.is_withdrawal}, ${candidate.is_reopening}, ${tx.json(candidate.raw as never)})
    returning observation_id
  `;
  const observationId = row!.observation_id;

  // Primary target: the derived window this observation feeds. (Multi-target fan-out for an
  // extension that touches N dockets — EPA 2025-02910 — is the reconciler's job to add later.)
  await tx`
    insert into observation_targets (observation_id, ocd_id)
    values (${observationId}, ${candidate.ocd_id})
    on conflict do nothing
  `;

  return { inserted: true, observationId, ocdId };
}
