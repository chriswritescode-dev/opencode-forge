CREATE TABLE loop_session_usage_new (
  project_id        TEXT NOT NULL,
  loop_name         TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  role              TEXT NOT NULL CHECK(role IN ('lead', 'code', 'auditor', 'unknown')),
  model             TEXT NOT NULL,
  cost              REAL NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  message_count     INTEGER NOT NULL DEFAULT 0,
  captured_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, loop_name, session_id, model),
  FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
);

INSERT INTO loop_session_usage_new (
  project_id, loop_name, session_id, role, model, cost,
  input_tokens, output_tokens, reasoning_tokens,
  cache_read_tokens, cache_write_tokens, message_count, captured_at
)
SELECT
  project_id, loop_name, session_id, role, model, cost,
  input_tokens, output_tokens, reasoning_tokens,
  cache_read_tokens, cache_write_tokens, message_count, captured_at
FROM loop_session_usage;

DROP TABLE loop_session_usage;
ALTER TABLE loop_session_usage_new RENAME TO loop_session_usage;
CREATE INDEX IF NOT EXISTS idx_loop_session_usage_project_loop ON loop_session_usage(project_id, loop_name);
