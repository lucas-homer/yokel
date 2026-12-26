# SAM.gov: agency tree and contract opportunities

Status: v1 ingestion built (migration 0015, `src/sources/sam-gov.ts`, `src/sam/sync.ts`). Nothing exposed on
the API or MCP surface yet.

## Why

- **Federal Hierarchy** gives a clean department → sub-tier tree with stable ids (`fhorgid`). It is the
  agency key for "what opened in my area" filters, and later the shared key between comment windows and
  contract deadlines (an FR-agency-slug → fhorgid map is a follow-up, not built).
- **Contract Opportunities** are solicitations with a response deadline: a second kind of deadline to keep
  memory of, with the same "what did the source say, and when" value as comment windows.

## Constraints that shape it

- **Rate limit.** GSA documents 10 requests/day for a non-federal key without a SAM.gov role (1,000/day with
  a role or a federal account). The pass budgets `SAM_DAILY_REQUEST_CAP = 9` per UTC day across both APIs
  (`sam_request_budget`), never retries (each retry is a request), and treats a 429 as "done for today",
  not a failure, so it cannot cause alert flaps.
- **The key goes in the URL** (`api_key=`). Errors are rethrown as `SamRequestError` with the key redacted;
  spans already strip query strings (`spanUrl`).
- **Latest version only.** The Opportunities API serves the current version of a notice. Each distinct
  payload we see appends its own row, so amendments are kept as we observe them, dated by both
  `fetched_at` (seen) and `source_modified_at` (the notice's `postedDate`, valid-from).
- **Public FH stops at sub-tier.** Offices need a federal (FOUO) account. Opportunities carry their full
  office path (`fullParentPathCode`/`Name`) anyway, and we keep it on every deadline.

## Data model (migration 0015)

| table                | role                                                                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sam_observations`   | append-only raw log (same reject-mutation triggers as `observations`), payload-hash dedupe against the latest row per entity, `subject_id` like `ocd-contract-opportunity/federal/<noticeId>` / `ocd-federal-org/<fhorgid>` |
| `federal_orgs`       | projection: name, type, status, parent (department), agency code, CGAC, first/last seen                                                                                                                                     |
| `contract_deadlines` | projection per notice: deadline as an instant **and** verbatim (`response_deadline_raw` keeps the stated offset and is the provenance quote), agency fhorgid, public link, `deadline_changed_at`, first/last seen           |
| `sam_request_budget` | per-UTC-day request counter + 429 marker                                                                                                                                                                                    |
| `sam_sync_state`     | per source: `backfill` or `delta`, page offset, window                                                                                                                                                                      |

A deadline without an explicit offset is stored raw with `response_deadline = null`: we never guess a zone.

## Sync

Both sources run the same state machine, FH first (it is small and opportunities resolve against it):

- **backfill**: FH pages through every org (about 12 requests, 100/page); Opportunities pages through every
  notice whose response deadline falls in the next year (1,000/page). Offsets persist, so a backfill cut by
  the budget resumes the next day.
- **delta**: at most once per 20h. FH: `updateddatefrom` since the last window. Opportunities: `postedFrom`
  since the last window (overlapping one day; the hash dedupe makes the overlap free).

Steady state is about 2–4 requests a day. Neon traffic is a few MB a day of writes.

## Live check (2026-12-14, 4 requests, personal key)

1. **`responseDeadLine` comes in three shapes.** Of 50 notices posted that day: 18 ISO with the office's own
   offset (`2026-12-14T13:00:00-05:00`, `…-06:00`, `…-08:00`), 21 a bare date (`2026-12-29`, all DLA
   Combined Synopsis/Solicitations), 11 none (mostly Award Notices). The bare date is kept as
   `response_deadline_date` (the stated calendar date, also set for the timestamped shape) with
   `response_deadline` still null: we never guess a zone.
2. **Amendments get a new `noticeId`** (checked 2026-12-23 against 17,200 stored notices). A notice is
   never edited in place: only one of 17,200 `noticeId`s ever produced a second payload, and that was a
   `resourceLinks` change, not a deadline. Instead, 1,390 solicitation numbers (same number and office
   path) carry 2 or more `noticeId`s, 2,999 notices in all. Comparing the newest version of each with the
   one before it: same deadline 760, later deadline 381 (an extension), earlier 35, one side missing 214;
   the notice type changed in 564 (Presolicitation → Solicitation, Solicitation → Award Notice, …). The
   search payload has no link to the earlier version (no `relatedNotice` field), so `solicitationNumber`
   is the only join key. Every stored notice says `active: Yes`, old versions included.
   Live, the delta catches them: of 3,739 notices first seen since 2026-12-19, 720 joined an existing
   solicitation number and 428 of those changed its deadline date, about a day after `postedDate`.
   Consequences for `contract_deadlines`: a superseded version keeps its old deadline and looks open, and
   `deadline_changed_at` never fires for an amendment (it is a new row). Not every shared number is an
   amendment chain: `47QSMD20R0001` (GSA Multiple Award Schedule) has 39 separate award notices.
   **Built (migration 0019):** `contract_deadlines` now links versions itself. A chain is solicitation
   number + department.sub-tier; `superseded_by_notice_id` / `superseded_at` / `supersession_rule`
   (`reposted`, `converted`, `progressed`, `award`) mark a replaced notice, and the
   `current_contract_deadlines` view leaves them out. Awards never supersede each other, Justifications
   are left alone, a Special Notice (or any type off the procurement line) never hides a solicitation
   (Lucas, 2026-12-26: hiding a live deadline is worse than showing an extra one), an award only closes
   a solicitation whose deadline had passed, and links follow one
   strict order (posted date, then stage), so a same-day same-stage pair is a tie whatever order we
   fetched them in, and a chain can't cycle. On the 2026-12-23 data this marks about 1,500
   notices superseded, about 900 of them with a deadline still ahead.
   **Still unknown:** whether SAM stops serving or deactivates the superseded `noticeId`. The delta
   queries by `postedFrom`, so we never re-fetch an old id. One `noticeid=` lookup of a superseded
   version (from Lucas's Mac; the cloud container can't reach api.sam.gov) would settle it.
3. **Confirmed: FH lists ACTIVE orgs only by default** (911 active, 1,710 inactive). A delta-only
   `status=INACTIVE` sync (`sam_federal_hierarchy_inactive`, about +1 request/day, starts after the active
   backfill) catches orgs that retire.
4. **Unknown.** Neither API sends rate-limit headers. The shared 9/day budget stays.
5. **Department match works:** `fullParentPathCode` is `CGAC.subtier.office…` (`097.97AS.DLA MARITIME…`,
   `021.2100.AMC…`), and FH departments carry the 3-digit CGAC. The sub-tier match on the second segment
   is not yet checked against real sub-tier rows.

Also seen: FH ids are JSON numbers (parsed to strings), all 51 notices parsed with no errors, and the open
backfill is about 20 pages at 1,000/page, so a few days at 9 requests a day.

## Not in v1

Description text (one request per notice), attachments, the Data Services bulk CSV, office-level orgs, API
and MCP tools (`facts_about(subject)` etc. belong to the knowledge-layer work).

## Keys

- Local: `SAM_API_KEY=...` in `~/.config/yokel/sam.env`.
- Cloud: GitHub secret `SAM_API_KEY` → `cloud-deploy.yml` → Alchemy → the poller container. Unset = the
  SAM pass skips.
