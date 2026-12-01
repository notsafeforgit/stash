-- Retire the retained finder lookups. Schema 1000142 kept them so pending
-- enrichment of a legacy-only post could corroborate its source identifier.
-- No such target is pending, held or in review any more, and a later one goes
-- to owner review instead. Identifiers already proven stay on their posts with
-- their evidence; the resolution rows only repeated that proof.
INSERT INTO native_migration_history(version,name,details)
VALUES(1000147,'Retire the identity lookups',json_object(
 'identity_lookups',(SELECT count(*) FROM enrichment_identity_lookups),
 'identity_resolutions',(SELECT count(*) FROM enrichment_identity_resolutions)));

DROP TABLE enrichment_identity_resolutions;
DROP TABLE enrichment_identity_lookups;
