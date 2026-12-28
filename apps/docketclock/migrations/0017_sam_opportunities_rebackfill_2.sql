-- Re-run the SAM Contract Opportunities backfill a second time.
-- After 0016 the backfill again stopped after one full page: the window logic trusted SAM's reported
-- totalRecords (<= 1,000) to end it. Paging now ends only on a short page, so restart the backfill.
-- Already-ingested rows stay (hash dedupe in sam_observations, upsert by notice_id).
delete from sam_sync_state where source = 'sam_opportunities';
