-- Track scenes with fingerprints queued for batch submission to a stash-box endpoint.
ALTER TABLE `scene_stash_ids` ADD COLUMN `fingerprints_pending` boolean not null default '0';
CREATE INDEX `scene_stash_ids_fingerprints_pending_index` ON `scene_stash_ids` (`endpoint`) WHERE `fingerprints_pending` = 1;
INSERT INTO native_migration_history(version,name,details)
VALUES(1000148,'Scene stash ID pending fingerprint submissions','{}');
