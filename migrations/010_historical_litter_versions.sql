-- Historical snapshots have their own identity space. They never claim a breeding
-- or participate in the operational litter/kit relationship triggers.
CREATE TABLE IF NOT EXISTS historical_litter_versions (
    rabbitry_id TEXT NOT NULL REFERENCES rabbitries(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
    historical_id TEXT NOT NULL CHECK (length(historical_id) = 64 AND historical_id NOT GLOB '*[^0-9a-f]*'),
    revision INTEGER NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
    source_system TEXT NOT NULL CHECK (length(source_system) BETWEEN 1 AND 80),
    source_typed_id TEXT NOT NULL CHECK (length(source_typed_id) BETWEEN 4 AND 4096),
    source_fingerprint TEXT NOT NULL CHECK (length(source_fingerprint) = 64 AND source_fingerprint NOT GLOB '*[^0-9a-f]*'),
    operation_id TEXT NOT NULL CHECK (length(operation_id) = 36),
    operation_subject TEXT NOT NULL CHECK (length(operation_subject) BETWEEN 1 AND 512),
    updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
    document TEXT NOT NULL CHECK (
        json_valid(document) AND json_type(document) IS 'object' AND
        json_type(document, '$.source') IS 'object' AND json_type(document, '$.record') IS 'object' AND
        json_extract(document, '$.source.system') IS source_system AND
        json_extract(document, '$.source.fingerprint') IS source_fingerprint
    ),
    PRIMARY KEY (rabbitry_id, historical_id, revision),
    UNIQUE (rabbitry_id, operation_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_historical_litter_source
ON historical_litter_versions (rabbitry_id, source_system, source_typed_id) WHERE revision = 0;

-- Also guard against implicit deletes caused by INSERT OR REPLACE, even
-- when SQLite recursive triggers are disabled.
CREATE TRIGGER IF NOT EXISTS trg_historical_litter_no_replace
BEFORE INSERT ON historical_litter_versions
WHEN EXISTS (
    SELECT 1 FROM historical_litter_versions v
    WHERE v.rabbitry_id = NEW.rabbitry_id AND v.operation_id = NEW.operation_id
) OR (NEW.revision = 0 AND EXISTS (
    SELECT 1 FROM historical_litter_versions v
    WHERE v.rabbitry_id = NEW.rabbitry_id AND v.revision = 0
      AND v.source_system = NEW.source_system AND v.source_typed_id = NEW.source_typed_id
))
BEGIN
    SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS trg_historical_litter_append
BEFORE INSERT ON historical_litter_versions
WHEN NEW.revision <> COALESCE((
    SELECT MAX(v.revision) + 1 FROM historical_litter_versions v
    WHERE v.rabbitry_id = NEW.rabbitry_id AND v.historical_id = NEW.historical_id
), 0) OR (NEW.revision > 0 AND NOT EXISTS (
    SELECT 1 FROM historical_litter_versions first
    WHERE first.rabbitry_id = NEW.rabbitry_id AND first.historical_id = NEW.historical_id AND first.revision = 0
      AND first.source_system = NEW.source_system AND first.source_typed_id = NEW.source_typed_id
      AND first.source_fingerprint = NEW.source_fingerprint
      AND json_extract(first.document, '$.source') IS json_extract(NEW.document, '$.source')
))
BEGIN
    SELECT RAISE(ABORT, 'historical_litter_invalid_revision');
END;

CREATE TRIGGER IF NOT EXISTS trg_historical_litter_no_update
BEFORE UPDATE ON historical_litter_versions
BEGIN
    SELECT RAISE(ABORT, 'historical_litter_append_only');
END;

CREATE TRIGGER IF NOT EXISTS trg_historical_litter_no_delete
BEFORE DELETE ON historical_litter_versions
BEGIN
    SELECT RAISE(ABORT, 'historical_litter_append_only');
END;
