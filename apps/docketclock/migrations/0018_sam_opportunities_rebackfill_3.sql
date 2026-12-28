-- Re-run the SAM Contract Opportunities backfill a third time.
-- The Opportunities API's `offset` is a page index, and the sync sent a record offset (1000), so the
-- second page always came back empty and the backfill ended after one page (live 2026-12-16:
-- totalRecords 10,441). The URL now converts to a page index; restart the backfill.
-- Already-ingested rows stay (hash dedupe in sam_observations, upsert by notice_id).
delete from sam_sync_state where source = 'sam_opportunities';
