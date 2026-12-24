CREATE TABLE IF NOT EXISTS loop_checks (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id     TEXT NOT NULL,
  loop_name      TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  section_index  INTEGER NULL,
  command        TEXT NOT NULL,
  cwd            TEXT NOT NULL,
  exit_code      INTEGER NOT NULL,
  duration_ms    INTEGER NOT NULL,
  state_before   TEXT,
  state_after    TEXT,
  report_path    TEXT,
  created_at     INTEGER NOT NULL,
  FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_loop_checks_lookup ON loop_checks (project_id, loop_name, command, cwd, id);
