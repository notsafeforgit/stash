-- Index child foreign-key columns referenced when pruning ingest_receipts and
-- source_attachment_downloads so SQLite foreign-key checks use O(log N) seeks
-- instead of scanning millions of rows per deleted receipt.
CREATE INDEX attachment_download_file_event
 ON source_attachment_downloads(producer_uuid, file_event_uuid)
 WHERE file_event_uuid IS NOT NULL;
CREATE INDEX source_run_attachment_retries_source
 ON source_run_attachment_retries(producer_uuid, event_uuid);

INSERT INTO native_migration_history(version, name, details)
VALUES(1000149, 'Index attachment download file_event_uuid and retry source foreign keys', '{}');
