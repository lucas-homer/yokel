-- Re-run the SAM Contract Opportunities backfill.
-- The first backfill (2026-12-15) sent a posted window of [today, today+364] instead of the year before
-- today, so it saw only the ~1,000 notices posted on 2026-12-14 and then switched to delta. Dropping the
-- sync state makes the next pass start a fresh backfill with the fixed window. Rows already ingested stay:
-- sam_observations dedupes by payload hash, and contract_deadlines upserts by notice_id.
delete from sam_sync_state where source = 'sam_opportunities';
