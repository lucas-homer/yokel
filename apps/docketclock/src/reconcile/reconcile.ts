/**
 * The reconciliation engine — the PURE, deterministic confidence rulebook (no DB, no hidden clock).
 *
 * Reads the Observation chain for a SINGLE ocd_id and derives a contract-valid ParticipationWindow plus
 * an optional ConflictRecord. Confidence is NEVER ML/LLM-scored (docs/architecture/docketclock.md
 * "Confidence model") — this is a fixed rulebook. The marquee rule: compare FR comments_close_on and
 * Regs.gov commentEndDate by normalizing BOTH to America/New_York calendar date. Same Eastern date =>
 * agree => HIGH (with an INFORMATIONAL tz_normalization_only marker when they differ only in their UTC
 * calendar day — the FR-2018-27875 artifact); a real Eastern-day difference OR cross-source
 * withdrawn-vs-open => CONFLICTING.
 *
 * reconcile-v2 (Slice R): the chain may also carry `human_review` observations — typed operator
 * verdicts (HumanReviewVerdict). Newer source observations invalidate the latest verdict, except for
 * proven metadata-only Regs refreshes (reconcile-v2.1, ADR 0010) and — for an honored pin_close whose
 * date equals the portal's own Eastern close date — the portal recording that announced close by
 * flipping openForComment / withinCommentPeriod true->false after the pinned instant (reconcile-v2.2,
 * ADR 0014: "the portal recording its own announced close is not new evidence"). The human is an INPUT
 * to this versioned rulebook, never an override around it — same chain in, same window out, exactly as
 * deterministic as every other rule.
 *
 * reconcile-v2.3 (ADR 0015, contract 0.11.0): the verdict's `reviewer` decides the provenance flag —
 * human_resolved when a person authorized it (the default, every pre-0.11.0 row), agent_resolved when
 * an autopilot chose it unsupervised. The `escalate` kind is honored for FRESHNESS only (it parks the
 * item until invalidating evidence arrives) and changes NOTHING in the derivation: no flag, no
 * observation id, no close, no status — the window and its live ConflictRecord are byte-for-byte what
 * the machine derives alone. The honor-the-verdict decision is exported (selectHonoredVerdict) so the
 * review CLI reports honoring by the same rule instead of inferring it from a flag.
 *
 * reconcile-v2.4 (ADR 0016, contract 0.12.0): the FR side may be AMENDED. An extension or correction is
 * a separate FR document (its own ocd_id), so this single-window engine never saw it and the original's
 * superseded close stayed the FR value forever. The caller now passes `options.amendment` — the outcome
 * of the pure resolver (amendment.ts) over the window's DETERMINISTICALLY linked amendments, loaded by
 * persist.ts loadAmendmentEvidence. Only `kind: "amended"` changes anything: the FR side's Eastern close
 * becomes the amended date BEFORE the rulebook runs (so FR-vs-Regs agreement/mismatch is judged exactly as
 * before, on the amended value), the informational fr_close_amended flag rides along, the amendment's
 * observations join current_observation_ids, and an FR-driven display names the amendment.
 * raw_fr_close_date stays the ORIGINAL raw FR value. `none` / `ambiguous` / absent derive byte-for-byte
 * what v2.3 derived. Every caller that derives a window passes the same outcome (same log in, same window
 * out) — otherwise the next Regs poll would flip the window back.
 *
 * Determinism: `now` is injectable so tests pin every timestamp; it is used only for the engine's own
 * stamps (detected_at / change-tracking), never read off a wall clock implicitly.
 *
 * The result is validated against the frozen contract (ParticipationWindow.parse / ConflictRecord.parse)
 * before returning, so this engine can NEVER emit an illegal window — e.g. tz_normalization_only paired
 * with conflicting, or a null close with HIGH (both forbidden by the contract superRefine).
 */
import type { FrDocumentNumber, ObservationId } from "@yokel/contracts";
import {
  ConflictRecord,
  HumanReviewVerdict,
  ParticipationWindow,
  type ConflictFlag,
  type Confidence,
  type Observation,
  type WindowStatus,
} from "@yokel/contracts";
import {
  amendmentChangedSince,
  corroborateAmendedClose,
  resolveAmendedClose,
  type AmendmentInputs,
  type AmendmentOutcome,
} from "./amendment.js";
import { extractFr, extractRegs } from "./extract.js";
import {
  isDerivationSource,
  portalCloseEchoPreservesPin,
  sameReviewedRegsEvidence,
} from "./review-evidence.js";
import {
  easternCalendarDate,
  frCloseDateToUtcInstant,
  utcCalendarDate,
} from "./eastern-date.js";

/** Pins the rulebook version — bump on any rule change (mirrors PARSER_VERSION in the adapters). */
export const RECONCILER_VERSION = "reconcile-v2.4";

export interface ReconcileResult {
  window: ParticipationWindow;
  conflict: ConflictRecord | null;
}

/** Inputs from OUTSIDE this window's own observation chain (reconcile-v2.4). */
export interface ReconcileOptions {
  /**
   * The resolved close of this window's deterministically linked FR amendments (amendment.ts
   * resolveAmendedClose, loaded by persist.ts loadAmendmentEvidence). Only `amended` changes the
   * derivation; absent / `none` / `ambiguous` derive exactly as reconcile-v2.3 did.
   */
  amendment?: AmendmentOutcome;
  /**
   * The evidence `amendment` was resolved from (persist.ts loadAmendmentInputs), with each linked
   * amendment's FR / govinfo fetch times. Two uses: when `amendment` is absent the engine resolves it
   * from these itself; and the honor-the-verdict rule re-resolves them AS THEY STOOD at the verdict to
   * decide whether a linked amendment is new evidence for this window (ADR 0016 §7).
   */
  amendmentInputs?: AmendmentInputs;
}

/** The amendment outcome a derivation uses: the caller's, else resolved from the inputs. */
function amendmentOutcomeOf(
  options: ReconcileOptions,
): AmendmentOutcome | undefined {
  if (options.amendment) return options.amendment;
  return options.amendmentInputs
    ? resolveAmendedClose(
        options.amendmentInputs.original,
        options.amendmentInputs.amendments,
      )
    : undefined;
}

/** Latest observation of a given source, compared by PARSED epoch-ms (not lexicographic string). */
function latestBySource(
  observations: Observation[],
  source: Observation["source"],
): Observation | null {
  // The Observation contract pins fetched_at to z.string().datetime() (UTC "…Z"), so lexicographic and
  // epoch ordering agree today — but epoch compare stays correct if that ever loosens to allow offsets.
  //
  // TIEBREAK (adversary B1, reconcile-v2): equal fetched_at MUST NOT be decided by array order — the
  // chain read has no guaranteed row order on ties, so first-encountered-wins let the same DB state
  // flip a published close between re-derivations (worst for two tied human_review verdicts choosing
  // different pins at HIGH). On equal epoch-ms the greater observation_id wins — arbitrary but total,
  // which is all determinism needs ("same chain in, same window out"). reconcileOcdId's read orders
  // by (fetched_at asc, observation_id asc) for the same reason — stable row order — but THIS
  // in-memory tiebreak is what decides the winner, so the result is order-independent even for
  // caller-constructed arrays (tests, the future CLI).
  let latest: Observation | null = null;
  for (const o of observations) {
    if (o.source !== source) continue;
    if (!latest) {
      latest = o;
      continue;
    }
    const t = new Date(o.fetched_at).getTime();
    const lt = new Date(latest.fetched_at).getTime();
    if (t > lt || (t === lt && o.observation_id > latest.observation_id))
      latest = o;
  }
  return latest;
}

/** Build the govinfo legal-reliance URL only when BOTH FR publication date + doc number are present. */
function govinfoUrl(
  publicationDate: string | null,
  documentNumber: FrDocumentNumber | null,
): string | null {
  // Pattern source: docs/architecture/docketclock.md ("Data sources" — the legal-reliance backstop):
  //   https://www.govinfo.gov/content/pkg/FR-{YYYY-MM-DD}/html/{frDocNum}.htm
  if (!publicationDate || !documentNumber) return null;
  return `https://www.govinfo.gov/content/pkg/FR-${publicationDate}/html/${documentNumber}.htm`;
}

/**
 * ISO+offset (or "…Z") Regs commentEndDate -> a canonical UTC "…Z" instant. null on a bad date.
 *
 * Symmetric with the FR path's asCalendarDate (extract.ts): besides rejecting NaN, we require the parsed
 * instant to round-trip to the date portion of the input string. `new Date("2026-02-30…")` silently rolls
 * over to Mar 2 — that fabricated instant must NEVER become an operative close, so a rolled-over
 * commentEndDate is treated as ABSENT (null) and the rulebook degrades to UNKNOWN rather than surfacing a
 * date the source never asserted.
 *
 * The round-trip is offset-AWARE: we compare the input's leading YYYY-MM-DD against the parsed instant's
 * calendar components IN THE INPUT'S OWN timezone (UTC for a "…Z" or +00:00 input; the stated offset
 * otherwise). Regs.gov v4 returns UTC ("…Z") per docketclock.md ("responses UTC"), but parsing the offset
 * keeps a legitimate offset-bearing value (where the local date legitimately differs from its UTC date)
 * from being falsely rejected.
 */
function regsCloseToUtc(commentEndDate: string | null): string | null {
  if (!commentEndDate) return null;
  const d = new Date(commentEndDate);
  if (Number.isNaN(d.getTime())) return null;
  // Round-trip guard against silent rollover (e.g. 2026-02-30 -> Mar 2).
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(
      commentEndDate,
    );
  if (m) {
    const [, y, mo, dd, tz] = m;
    // Shift the instant into the input's own offset frame, then read its UTC components there.
    let offsetMinutes = 0; // default / "Z" / "+00:00" => UTC
    if (tz && tz !== "Z") {
      const om = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
      if (om) {
        const sign = om[1] === "-" ? -1 : 1;
        offsetMinutes = sign * (Number(om[2]) * 60 + Number(om[3]));
      }
    }
    const local = new Date(d.getTime() + offsetMinutes * 60_000);
    if (
      local.getUTCFullYear() !== Number(y) ||
      local.getUTCMonth() !== Number(mo) - 1 ||
      local.getUTCDate() !== Number(dd)
    )
      return null;
  }
  return d.toISOString();
}

/** The latest human_review verdict when it is HONORED under the freshness rule, with its row. */
export interface HonoredVerdict {
  verdict: HumanReviewVerdict;
  observation: Observation;
}

/**
 * selectHonoredVerdict — the honor-the-verdict decision (reconcile-v2.1, ADR 0010; amended by v2.2,
 * ADR 0014), pure and exported since v2.3 (ADR 0015) so the review CLI and the autopilot can ask
 * "is the latest verdict honored?" by the engine's own rule rather than inferring it from a flag —
 * an `escalate` verdict leaves no flag on the window at all.
 *
 * Returns the latest human_review observation's parsed verdict when EVERY derivation-source
 * observation (DERIVATION_SOURCES: federal_register, regulations_gov — the only sources this engine
 * reads for the window's deadline) strictly newer than it (the v2 tie policy: equal fetched_at is not
 * newer) is a proven
 * Regulations.gov metadata-only refresh of the reviewed baseline (v2.1), or — for a pin_close whose
 * date equals the portal's own Eastern close date — the portal recording that close
 * (portalCloseEchoPreservesPin, v2.2). Otherwise null: the verdict is superseded by evidence and the
 * window derives purely from sources. An unparseable raw is null too (defense-in-depth).
 *
 * reconcile-v2.4 (ADR 0016 §6): observations of any OTHER source on this chain are not evidence about
 * this window and never supersede a verdict — in particular a `govinfo` row, the published text of an
 * amendment document, which lands on that document's own chain and is read only by the ORIGINAL
 * window's amendment loader. "No new evidence, no invalidation" (the ADR 0010 / 0014 principle).
 *
 * The converse (ADR 0016 §7): a LINKED amendment IS an input to this window's derivation, so it is
 * evidence here although it lives on another chain. When `options` carries the amendment inputs, they
 * are re-resolved as they stood at the verdict's fetched_at (an FR or govinfo row fetched later — or at
 * an unknown time — had not been seen); if that changes what the window derives (amended date vs the
 * original's, or a different amended date), the verdict is superseded exactly like a newer FR
 * observation. A copy of an amendment the reviewer already had, confirming the same date, is not new.
 *
 * What "honored" MEANS is the caller's business: reconcile() applies the kind's overlay for every
 * kind except `escalate`, which is honored for freshness only (parked, nothing derived).
 */
export function selectHonoredVerdict(
  observations: Observation[],
  options: ReconcileOptions = {},
): HonoredVerdict | null {
  const human = latestBySource(observations, "human_review");
  if (!human) return null;
  const v = HumanReviewVerdict.safeParse(human.raw);
  if (!v.success) return null;
  const reviewedAt = new Date(human.fetched_at).getTime();
  // §7 first: a linked amendment that changed this window's derivation since the verdict is new
  // evidence, whatever the window's own chain says.
  if (
    amendmentChangedSince(
      reviewedAt,
      amendmentOutcomeOf(options),
      options.amendmentInputs,
    )
  )
    return null;
  const newerSources = observations.filter(
    (o) =>
      isDerivationSource(o.source) &&
      new Date(o.fetched_at).getTime() > reviewedAt,
  );
  const baseline = latestBySource(
    observations.filter((o) => new Date(o.fetched_at).getTime() <= reviewedAt),
    "regulations_gov",
  );
  // Every intervening observation must match, not just the latest: a material change
  // followed by a reversion must never silently revive an outdated verdict.
  const baselineReviewed =
    baseline !== null &&
    v.data.reviewed_payload_hashes.includes(baseline.payload_hash);
  const stillReviewed = newerSources.every(
    (o) => baselineReviewed && sameReviewedRegsEvidence(baseline, o),
  );
  if (stillReviewed) return { verdict: v.data, observation: human };
  if (
    baselineReviewed &&
    v.data.kind === "pin_close" &&
    v.data.pinned_close_date !== undefined
  ) {
    // v2.2 clause 2: the pin must equal the PORTAL'S OWN Eastern close date — the UTC-day
    // artifact matters here (commentEndDate 2026-10-07T03:59:59Z is Eastern 10-06, so a pin of
    // 10-07 is NOT equal). A null/rolled-over commentEndDate predicts nothing -> no exception.
    const baselineClose = regsCloseToUtc(
      extractRegs(baseline.raw).commentEndDate,
    );
    const portalEastern = baselineClose
      ? easternCalendarDate(new Date(baselineClose))
      : null;
    if (
      portalEastern !== null &&
      portalEastern === v.data.pinned_close_date &&
      portalCloseEchoPreservesPin(
        baseline,
        newerSources,
        frCloseDateToUtcInstant(v.data.pinned_close_date),
      )
    )
      return { verdict: v.data, observation: human };
  }
  return null;
}

export function reconcile(
  observations: Observation[],
  now: Date = new Date(),
  options: ReconcileOptions = {},
): ReconcileResult {
  if (observations.length === 0)
    throw new Error("reconcile: no observations supplied");

  // All observations MUST share one ocd_id — a mixed array is a caller bug (reconcileOcdId queries by id).
  const ocdId = observations[0]!.ocd_id;
  for (const o of observations) {
    if (o.ocd_id !== ocdId)
      throw new Error(
        `reconcile: observations span multiple ocd_ids ("${ocdId}" vs "${o.ocd_id}")`,
      );
  }

  const fr = latestBySource(observations, "federal_register");
  const regs = latestBySource(observations, "regulations_gov");

  const frFields = fr ? extractFr(fr.raw) : null;
  const regsFields = regs ? extractRegs(regs.raw) : null;

  // ── normalize both sources' close to comparable forms ──────────────────────────────────────────
  const rawFrEastern = frFields?.commentsCloseOn ?? null; // already an Eastern date-only string
  // reconcile-v2.4: a verified amendment replaces the FR side's close BEFORE the rulebook runs, so every
  // branch below judges the amended value exactly as it would judge FR's own. Applied only when this
  // window HAS an FR observation (the amendment amends an FR document) — never invented for a Regs-only
  // window. raw_fr_close_date keeps rawFrEastern: it is the raw field, not the derivation.
  const regsCloseUtcInstant = regsCloseToUtc(
    regsFields?.commentEndDate ?? null,
  );
  const regsEastern = regsCloseUtcInstant
    ? easternCalendarDate(new Date(regsCloseUtcInstant))
    : null;
  // §8 backstop (ADR 0016): the amended date must be corroborated by the portal's own close or by the
  // amendment's own plausible FR comments_close_on — otherwise it is `ambiguous` and changes nothing.
  const outcome = corroborateAmendedClose(
    amendmentOutcomeOf(options),
    regsEastern,
  );
  const amended = fr !== null && outcome?.kind === "amended" ? outcome : null;
  const frEastern = amended ? amended.date : rawFrEastern;
  const regsUtc = regsCloseUtcInstant
    ? utcCalendarDate(new Date(regsCloseUtcInstant))
    : null;

  const nowIso = now.toISOString();

  // identifiers / linkage carried on every window
  const frDocNum = fr?.fr_document_number ?? regs?.fr_document_number ?? null;
  const regsDocumentId = regs?.regs_document_id ?? fr?.regs_document_id ?? null;
  const regsObjectId = regs?.regs_object_id ?? fr?.regs_object_id ?? null;
  const docketId = Array.from(
    new Set([
      ...(frFields?.docketIds ?? []),
      ...(regsFields?.docketId ? [regsFields.docketId] : []),
    ]),
  );
  const rin = frFields?.rin ?? null;
  const govinfo = govinfoUrl(
    frFields?.publicationDate ?? null,
    frFields?.documentNumber ?? frDocNum,
  );
  const submissionUrl = frFields?.commentUrl ?? null;
  const currentObservationIds = [
    fr?.observation_id,
    regs?.observation_id,
    // v2.4: the amendment's own FR (+ govinfo, when its text was read) observations — the evidence the
    // amended FR side rests on, so provenance names it and a change_history entry records it.
    ...(amended ? amended.observation_ids : []),
  ].filter((x): x is ObservationId => typeof x === "string");

  // ── the rulebook — produce confidence, flags, resolved close, status ─────────────────────────────
  let confidence: Confidence;
  let conflictFlags: ConflictFlag[] = [];
  let resolvedCloseUtc: string | null = null;
  let resolvedCloseDisplay: string | null = null;
  let conflict: ConflictRecord | null = null;

  const frHasDate = frEastern !== null;
  const regsHasDate = regsEastern !== null;
  const regsWithdrawn = regsFields?.withdrawn === true;
  // CROSS-SOURCE "reads open": the OTHER source (FR) is present AND reads open (a valid close date).
  // Strictly cross-source — Regs's OWN openForComment is NOT counted, so withdrawn_vs_open only fires
  // when BOTH observations exist, which guarantees a ConflictRecord can always be emitted for it
  // (suppression is never silence). A Regs-only / internally-contradictory withdrawal is handled below.
  const frReadsOpen = fr !== null && frHasDate;

  // The FR date-only close, resolved to its 11:59:59 p.m. ET operative instant (the convention).
  const frResolvedUtc = frEastern ? frCloseDateToUtcInstant(frEastern) : null;
  // Like regsDisplay, the display MUST carry the calendar date — this string is the human-readable
  // close, and a reader gets no second field to consult (v1 omitted the date; every FR-only row
  // rendered as a time with no day. reconcile-v1.1).
  // v2.4: when the FR side is an amended close, the display says WHICH FR document set it.
  const frDisplay = (d: string) =>
    amended
      ? `closes ${d} at 11:59 p.m. ET (per FR ${amended.change} ${amended.amendment.fr_document_number}; inferred from FR date-only value)`
      : `closes ${d} at 11:59 p.m. ET (inferred from FR date-only value)`;
  const regsDisplay = (d: string) => `closes ${d} (per Regulations.gov)`;

  if (regsWithdrawn && frReadsOpen) {
    // ── CONFLICTING — withdrawn_vs_open (strictly CROSS-SOURCE) ──────────────────────────────────────
    // Regs marks the notice withdrawn while the OTHER source (FR) reads open. A real cross-source
    // disagreement, not a tz artifact. Because BOTH observations exist (fr && regs), a ConflictRecord is
    // ALWAYS emitted below — never a silent CONFLICTING. We surface the disputed close rather than null
    // (the contract permits a non-null close on CONFLICTING).
    //
    // NOTE(issue #18): This flag is wired and fully tested, but PRODUCTION will not surface it until
    // issue #18 (poll-loop withdrawal re-poll) lands — the differential poll's withinCommentPeriod=true
    // filter drops a notice the moment it's withdrawn, so no withdrawn:true observation reaches the log
    // yet. The reconcile rule is correct today; the OBSERVATION that triggers it can't yet arrive.
    confidence = "conflicting";
    conflictFlags = ["withdrawn_vs_open"];
    resolvedCloseUtc = regsCloseUtcInstant ?? frResolvedUtc;
    resolvedCloseDisplay = regsCloseUtcInstant
      ? regsDisplay(regsEastern!)
      : frDisplay(frEastern);
  } else if (regsWithdrawn) {
    // ── WITHDRAWN — Regs-only / internally-contradictory withdrawal (NOT a cross-source conflict) ────
    // Regs says withdrawn but the OTHER source does not read open (no FR open signal) — including the
    // Regs-alone `withdrawn===true && openForComment===true` self-contradiction. This is NOT a
    // cross-source conflict (no FR observation to disagree with), so it must NOT be CONFLICTING.
    // status=withdrawn and confidence dropped OUT of the push-eligible tiers: a withdrawn notice is
    // never push-eligible. LOW when a close date exists (resolved via the usual rules so the contract's
    // non-null-close requirement holds), else UNKNOWN (null close) when no date exists anywhere.
    const withdrawnClose = regsCloseUtcInstant ?? frResolvedUtc;
    if (withdrawnClose) {
      confidence = "low";
      resolvedCloseUtc = withdrawnClose;
      resolvedCloseDisplay = regsCloseUtcInstant
        ? regsDisplay(regsEastern!)
        : frDisplay(frEastern!);
    } else {
      confidence = "unknown";
      resolvedCloseUtc = null;
      resolvedCloseDisplay = null;
    }
  } else if (frHasDate && regsHasDate && frEastern !== regsEastern) {
    // ── CONFLICTING — fr_regs_date_mismatch ─────────────────────────────────────────────────────────
    // Both present and the Eastern calendar dates differ by >=1 day. A TRUE conflict (extension/
    // correction moved the date). Never also flag tz_normalization_only (contract forbids it with
    // conflicting). We carry the Regs close as the (disputed) operative value.
    confidence = "conflicting";
    conflictFlags = ["fr_regs_date_mismatch"];
    resolvedCloseUtc = regsCloseUtcInstant;
    resolvedCloseDisplay = regsDisplay(regsEastern);
  } else if (frHasDate && regsHasDate && frEastern === regsEastern) {
    // ── HIGH — both sources agree on the SAME America/New_York calendar date ─────────────────────────
    // Eastern-date agreement = HIGH (product-ratified). When the close ALSO differs in its UTC calendar
    // day (frEastern !== regsUtc — the normal 11:59 p.m. ET close stored as the NEXT UTC day, the
    // FR-2018-27875 artifact), we ATTACH `tz_normalization_only` as an INFORMATIONAL marker. The
    // contract's superRefine permits tz_normalization_only with HIGH (it only forbids it with
    // CONFLICTING), so the window still passes ParticipationWindow.parse.
    const tzArtifact = frEastern !== regsUtc;
    if (regsFields?.openForComment === false) {
      // Eastern dates agree but Regs says NOT open for comment — degrade to MEDIUM (the contradiction-
      // free agreement is gone), keep the agreed close. Attach tz_normalization_only here too if the
      // UTC day differs.
      confidence = "medium";
      conflictFlags = tzArtifact ? ["tz_normalization_only"] : [];
      resolvedCloseUtc = regsCloseUtcInstant;
      resolvedCloseDisplay = regsDisplay(regsEastern);
    } else {
      confidence = "high";
      conflictFlags = tzArtifact ? ["tz_normalization_only"] : [];
      resolvedCloseUtc = regsCloseUtcInstant;
      resolvedCloseDisplay = regsDisplay(regsEastern);
    }
  } else if (regsHasDate && !frHasDate) {
    // ── MEDIUM — single source (Regs only) ──────────────────────────────────────────────────────────
    // One source with a usable close, no contradiction. allowLateComments=true creates a formal-close-
    // vs-practical-close ambiguity (docketclock.md MEDIUM row) -> surface late_comment_ambiguous.
    confidence = "medium";
    if (regsFields?.allowLateComments === true)
      conflictFlags = ["late_comment_ambiguous"];
    resolvedCloseUtc = regsCloseUtcInstant;
    resolvedCloseDisplay = regsDisplay(regsEastern);
  } else if (
    regsFields?.commentEndDate == null &&
    regsFields?.openForComment === true
  ) {
    // ── LOW — null_end_date_open_status ─────────────────────────────────────────────────────────────
    // Regs commentEndDate null but openForComment=true (the FR 2025-03547 pattern). LOW REQUIRES a
    // non-null close (contract), so this is only LOW when FR supplies a fallback date (resolved via the
    // 11:59pm ET convention). With genuinely NO date anywhere it degrades to UNKNOWN (which forces a
    // null close). This is checked BEFORE the generic FR-only branch so the open-status flag wins over a
    // plain single-source verdict.
    if (frResolvedUtc) {
      confidence = "low";
      conflictFlags = ["null_end_date_open_status"];
      resolvedCloseUtc = frResolvedUtc;
      resolvedCloseDisplay = frDisplay(frEastern!);
    } else {
      confidence = "unknown";
      conflictFlags = ["null_end_date_open_status"];
      resolvedCloseUtc = null;
    }
  } else if (frHasDate && !regsHasDate) {
    // ── single source (FR only) ─────────────────────────────────────────────────────────────────────
    // If there is a Regs observation but it lacks a date (and did NOT hit the open-status branch above),
    // that is "one source, no contradiction" => MEDIUM. If there is NO Regs observation at all, this is
    // an FR-only date-only value with no cross-source / timezone resolution from the authority source
    // => LOW (docketclock.md LOW row).
    resolvedCloseUtc = frResolvedUtc;
    resolvedCloseDisplay = frDisplay(frEastern);
    if (regs !== null) {
      confidence = "medium";
      if (regsFields?.allowLateComments === true)
        conflictFlags = ["late_comment_ambiguous"];
    } else {
      confidence = "low";
    }
  } else {
    // ── UNKNOWN — both structured deadline fields missing ───────────────────────────────────────────
    // Contract FORCES resolved_close_utc === null here (never coerce a guess).
    confidence = "unknown";
    resolvedCloseUtc = null;
    resolvedCloseDisplay = null;
  }

  // v2.4 provenance marker: the FR side above was the amended close. Appended after the machine
  // branch's own flags (informational — any confidence; never tz_normalization_only's pairing rule).
  if (amended) conflictFlags = [...conflictFlags, "fr_close_amended"];

  // ── status (WindowStatus) — kept simple + documented ─────────────────────────────────────────────
  // withdrawn if Regs says so; else open if Regs openForComment OR a future close; else closed if the
  // close is in the past; else unknown.
  let status: WindowStatus;
  if (regsWithdrawn) {
    status = "withdrawn";
  } else if (
    regsFields?.openForComment === true ||
    (resolvedCloseUtc !== null && new Date(resolvedCloseUtc) > now)
  ) {
    status = "open";
  } else if (resolvedCloseUtc !== null && new Date(resolvedCloseUtc) <= now) {
    status = "closed";
  } else {
    status = "unknown";
  }

  // ── Honor-the-verdict rule (reconcile-v2.1; ADR 0010 — amended by reconcile-v2.2; ADR 0014) ─────
  // Newer source evidence invalidates the latest human verdict, except Regulations.gov refreshes
  // that differ from the reviewed baseline only in modifyDate / links.self. The baseline must be
  // present in reviewed_payload_hashes; all intervening observations must qualify. Unknown changes,
  // missing evidence, parser/notice-flag changes, and newer FR observations invalidate it (v2.4: only
  // DERIVATION_SOURCES count as evidence — a govinfo row on this chain is not read here, so it cannot).
  // Equal fetched_at keeps the original v2 tie policy. Raw observations and audit hashes never change.
  //
  // v2.2 adds ONE further exception, for pin_close only (ADR 0014): when the pinned date EQUALS the
  // Eastern calendar date of the reviewed baseline's commentEndDate, the portal flipping
  // openForComment / withinCommentPeriod true->false strictly AFTER the pinned instant is the portal
  // recording the close the operator already asserted — not new evidence. Seven live windows bounced
  // back into the review queue as CLOSED conflicting items the morning after their own deadline for
  // exactly this; the five clauses live on portalCloseEchoPreservesPin (review-evidence.ts). Clauses
  // 1-2 (pin kind, reviewed baseline, date equality) are decided HERE because this file owns verdict
  // parsing, the baseline search and regsCloseToUtc; clauses 3-5 (flip-only diff, after-the-instant,
  // monotonic in deterministic order) are the pure function's.
  //
  // The overlay runs AFTER the machine rulebook so dual-fire stays computed from real machine state:
  // an honored verdict CHANGES WHAT WE ASSERT (the window fields), not what we watch. The machine's
  // conflict flags are CARRIED (plus the provenance flag) so the window still shows what was disputed;
  // the live ConflictRecord is not emitted while honored — persist retires it as RESOLVED
  // (resolved_at), and the same-pair upsert revives it if it ever re-fires. A verdict whose raw fails
  // HumanReviewVerdict is IGNORED (defense-in-depth — the ingest seam already rejects these; a bad
  // legacy row must degrade to pure derivation, not brick the window forever).
  //
  // v2.3 (ADR 0015): the decision itself lives in selectHonoredVerdict (exported — the review CLI
  // reports "honored" by this exact rule). Two additions, both OUTSIDE the machine rulebook:
  //   • `escalate` is honored for freshness (it stays the latest verdict and is parked until
  //     invalidating evidence arrives) but is SKIPPED here entirely — no provenance flag, no
  //     observation id, no case below — so the derivation is byte-for-byte the machine's own and the
  //     ConflictRecord stays live. Parking is visible (CLI, gauge, alert); it is never silence.
  //   • the provenance flag follows the verdict's `reviewer`: human_resolved when a person authorized
  //     it (the default, hence every pre-0.11.0 row), agent_resolved when an autopilot chose it.
  const honored = selectHonoredVerdict(observations, options);

  if (honored && honored.verdict.kind !== "escalate") {
    const honoredVerdict = honored.verdict;
    conflictFlags = [
      ...conflictFlags,
      honoredVerdict.reviewer === "agent" ? "agent_resolved" : "human_resolved",
    ];
    currentObservationIds.push(honored.observation.observation_id);
    switch (honoredVerdict.kind) {
      case "pin_close": {
        // The operator asserts the operative close. Date-only, so the 11:59:59 p.m. ET convention
        // applies exactly as it does to an FR date-only value; the display carries the calendar date
        // (the reconcile-v1.1 lesson). Confidence HIGH per the locked decision; status derives from
        // the pinned close alone — while honored, the pin outranks a stale openForComment flag.
        // The attribution names the DECIDING authority (ADR 0015): the legacy wording for a human
        // (every pre-0.11.0 row keeps its exact display), "agent review" when reviewer=agent — a
        // consumer-facing field must not claim a person authorized what an autopilot chose.
        const pinned = honoredVerdict.pinned_close_date!;
        resolvedCloseUtc = frCloseDateToUtcInstant(pinned);
        resolvedCloseDisplay = `closes ${pinned} at 11:59 p.m. ET (pinned by ${honoredVerdict.reviewer === "agent" ? "agent" : "human"} review)`;
        confidence = "high";
        status = new Date(resolvedCloseUtc) > now ? "open" : "closed";
        break;
      }
      case "confirm_withdrawn": {
        // The operator confirms a withdrawal the machine cannot see (e.g. the #112 identity split —
        // the withdrawal observation landed on a shadow window). Mirrors the machine's Regs-only
        // withdrawal shape: never push-eligible — LOW when a historical close exists (contract: LOW
        // requires a non-null close), UNKNOWN otherwise. The machine-derived close/display are kept
        // as the historical record.
        status = "withdrawn";
        confidence = resolvedCloseUtc !== null ? "low" : "unknown";
        break;
      }
      case "confirm_reopened": {
        // The operator asserts the window is open again (a reopening the machine missed or derived
        // ambiguously). Status only — no pinned date exists on this kind (contract forbids it), so
        // the machine's close/confidence stand, EXCEPT a CONFLICTING machine verdict must degrade:
        // the honored overlay never leaves confidence=conflicting (no live ConflictRecord while
        // honored), so it drops to LOW with the machine's carried (disputed) close, or UNKNOWN when
        // no close exists. An operator who also knows the new close should pin_close instead.
        status = "open";
        if (confidence === "conflicting")
          confidence = resolvedCloseUtc !== null ? "low" : "unknown";
        break;
      }
      case "dismiss_conflict": {
        // The operator asserts the detected disagreement is noise (a known artifact class), NOT a
        // choice of winner — dismissal removes the alarm without adding corroboration, so it lands
        // at LOW with the machine's carried close (UNKNOWN when null), never MEDIUM/HIGH. An
        // operator who knows the actual close should pin_close. Status: the normal machine status
        // rule already ran above and stands (a dismissed withdrawn_vs_open keeps status=withdrawn —
        // dismissing does not un-withdraw; confirm_withdrawn/confirm_reopened assert status).
        if (confidence === "conflicting")
          confidence = resolvedCloseUtc !== null ? "low" : "unknown";
        break;
      }
      case "escalate":
        break; // unreachable: the enclosing `if` skips an honored escalation
    }
  }

  // ── provenance — agreeing when corroborating, conflicting in the CONFLICTING cases ───────────────
  const isConflicting = confidence === "conflicting";
  const provenance = {
    agreeing_observation_ids: isConflicting ? [] : currentObservationIds,
    conflicting_observation_ids: isConflicting ? currentObservationIds : [],
  };

  const window: ParticipationWindow = {
    ocd_id: ocdId,
    fr_document_number: frDocNum,
    regs_document_id: regsDocumentId,
    regs_object_id: regsObjectId,
    docket_id: docketId,
    rin,
    window_type: "comment",
    resolved_close_utc: resolvedCloseUtc,
    resolved_close_display: resolvedCloseDisplay,
    raw_fr_close_date: rawFrEastern,
    raw_regs_close_datetime: regsFields?.commentEndDate ?? null,
    confidence,
    conflict_flags: conflictFlags,
    status,
    submission_url: submissionUrl,
    govinfo_url: govinfo,
    tags: [],
    version: 0,
    current_observation_ids: currentObservationIds,
    provenance,
    change_history: [],
  };

  // ── emit a ConflictRecord for the CONFLICTING cases (proof feed) ─────────────────────────────────
  // Every CONFLICTING verdict is now strictly cross-source (both observations present), so this guard
  // ALWAYS fires when isConflicting — suppression is never silence.
  if (isConflicting && fr && regs) {
    conflict = {
      ocd_id: ocdId,
      observation_a_id: fr.observation_id,
      observation_b_id: regs.observation_id,
      source_a: fr.source,
      source_b: regs.source,
      // This per-ocd_id engine only ever emits CROSS-SOURCE (FR↔Regs, intra-window) conflicts: both
      // observations share `ocd_id`, so the 0.4.0 cross-window fields take their cross_source defaults
      // (ocd_id_b/govinfo_url_b null). The cross-window (chain) emission lives in the #31 chain pass.
      conflict_scope: "cross_source",
      ocd_id_b: null,
      govinfo_url_b: null,
      conflict_flags: conflictFlags,
      govinfo_url: govinfo,
      detected_at: nowIso,
    };
  }

  // INVARIANT: a CONFLICTING window MUST always carry a ConflictRecord (the proof feed can never be
  // silent on a conflict). This holds because withdrawn_vs_open and fr_regs_date_mismatch are the only
  // CONFLICTING branches and both require fr && regs present.
  if (isConflicting && !conflict)
    throw new Error(
      "reconcile: invariant violated — a CONFLICTING window produced no ConflictRecord (suppression must never be silence)",
    );

  // ── VALIDATE against the frozen contract — never emit an illegal window/conflict ─────────────────
  const wParsed = ParticipationWindow.safeParse(window);
  if (!wParsed.success)
    throw new Error(
      `reconcile: derived window failed the ParticipationWindow contract: ${JSON.stringify(wParsed.error.issues)}`,
    );
  if (conflict) {
    const cParsed = ConflictRecord.safeParse(conflict);
    if (!cParsed.success)
      throw new Error(
        `reconcile: derived conflict failed the ConflictRecord contract: ${JSON.stringify(cParsed.error.issues)}`,
      );
  }

  return { window: wParsed.data, conflict };
}
