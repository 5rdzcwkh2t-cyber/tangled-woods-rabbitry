-- Create-only import approvals and immutable execution receipts.
CREATE TABLE IF NOT EXISTS controlled_import_jobs (
  rabbitry_id TEXT NOT NULL REFERENCES rabbitries(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  job_id TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64 AND plan_sha256 NOT GLOB '*[^0-9a-f]*'),
  approved_at TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (json_valid(plan) AND json_type(plan) IS 'object'),
  PRIMARY KEY (rabbitry_id, job_id),
  UNIQUE (rabbitry_id, approved_by, plan_sha256)
);

CREATE TABLE IF NOT EXISTS controlled_import_results (
  rabbitry_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('created','conflict','blocked')),
  target_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (rabbitry_id, job_id, ordinal),
  FOREIGN KEY (rabbitry_id, job_id) REFERENCES controlled_import_jobs(rabbitry_id, job_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TRIGGER IF NOT EXISTS trg_import_job_no_replace BEFORE INSERT ON controlled_import_jobs
WHEN EXISTS (SELECT 1 FROM controlled_import_jobs j WHERE j.rabbitry_id = NEW.rabbitry_id
  AND (j.job_id = NEW.job_id OR (j.approved_by = NEW.approved_by AND j.plan_sha256 = NEW.plan_sha256)))
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS trg_import_job_no_update BEFORE UPDATE ON controlled_import_jobs
BEGIN SELECT RAISE(ABORT, 'import_approval_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_import_job_no_delete BEFORE DELETE ON controlled_import_jobs
BEGIN SELECT RAISE(ABORT, 'import_approval_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_import_result_order BEFORE INSERT ON controlled_import_results
WHEN NEW.ordinal <> (SELECT count(*) FROM controlled_import_results r WHERE r.rabbitry_id = NEW.rabbitry_id AND r.job_id = NEW.job_id)
  OR NEW.ordinal >= COALESCE((SELECT json_array_length(j.plan, '$.items') FROM controlled_import_jobs j
    WHERE j.rabbitry_id = NEW.rabbitry_id AND j.job_id = NEW.job_id), 0)
BEGIN SELECT RAISE(ABORT, 'import_receipt_out_of_order'); END;
CREATE TRIGGER IF NOT EXISTS trg_import_result_no_update BEFORE UPDATE ON controlled_import_results
BEGIN SELECT RAISE(ABORT, 'import_receipt_immutable'); END;
CREATE TRIGGER IF NOT EXISTS trg_import_result_no_delete BEFORE DELETE ON controlled_import_results
BEGIN SELECT RAISE(ABORT, 'import_receipt_immutable'); END;
