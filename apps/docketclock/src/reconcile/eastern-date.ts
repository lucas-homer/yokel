/**
 * Eastern-date normalization — the load-bearing primitive behind the FR<->Regs reconciliation. The
 * fatal flaw the product exists to avoid (docs/architecture/docketclock.md, FR-2018-27875) is flagging
 * a 1-UTC-day gap as a CONFLICT when both sources actually agree on the same America/New_York calendar
 * date. Conflict comparison MUST normalize both source dates to Eastern before comparing.
 *
 * Modeled on `formatEastern` in the Regs.gov adapter: `Intl.DateTimeFormat` with
 * `timeZone: "America/New_York"` resolves the correct EDT/EST offset for the given instant (DST-correct
 * — never a hardcoded -4/-5). This is a SHARED helper rather than an import from the source adapter so
 * the reconcile engine does not depend on the fetch layer.
 */

/** A real "YYYY-MM-DD" calendar date, else null (round-trip — no 2026-02-30 rollover). */
export function validCalendarDate(s: string | null | undefined): string | null {
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && utcCalendarDate(new Date(t)) === s ? s : null;
}

const EASTERN = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23", // midnight is 00 of the new day, never 24 of the old one
});

/** The America/New_York wall-clock time of an instant, as if that wall clock showed UTC. */
function easternWallClock(instant: Date): Date {
  const shown = new Map(
    EASTERN.formatToParts(instant).map((p) => [p.type, p.value]),
  );
  const at = (part: Intl.DateTimeFormatPartTypes) => shown.get(part);
  return new Date(
    `${at("year")}-${at("month")}-${at("day")}T${at("hour")}:${at("minute")}:${at("second")}Z`,
  );
}

/** The America/New_York calendar date ("YYYY-MM-DD") an instant falls on (DST-correct). */
export function easternCalendarDate(instant: Date): string {
  return utcCalendarDate(easternWallClock(instant));
}

/** The UTC calendar date ("YYYY-MM-DD") an instant falls on. The "naive" date a UTC string slices to. */
export function utcCalendarDate(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

/**
 * Resolve an FR date-only comment-close ("YYYY-MM-DD", US-Eastern, NO timezone) into the UTC instant of
 * its operative deadline. CONVENTION: an FR comment period closes at 11:59:59 p.m. ET on that calendar
 * date (the legal end-of-day), so we bind the date to 23:59:59 America/New_York and return the
 * corresponding UTC instant. DST-correct: we discover the date's actual Eastern offset by probing how
 * Intl renders a noon-UTC instant on that date, then apply it to 23:59:59 local.
 *
 * Returns an ISO-8601 "…Z" UTC instant string. Throws on anything but a real calendar date.
 */
export function frCloseDateToUtcInstant(dateOnly: string): string {
  if (!validCalendarDate(dateOnly))
    throw new Error(
      `frCloseDateToUtcInstant: expected "YYYY-MM-DD", got "${dateOnly}"`,
    );
  // Noon UTC is mid-morning in Eastern, after any clock change that day and on the same calendar date.
  const noon = new Date(`${dateOnly}T12:00:00Z`);
  // UTC minus Eastern: 4 or 5 hours, which pushes the close into the next UTC day (the FR-2018-27875
  // artifact).
  const behindUtc = noon.getTime() - easternWallClock(noon).getTime();
  return new Date(
    Date.parse(`${dateOnly}T23:59:59Z`) + behindUtc,
  ).toISOString();
}
