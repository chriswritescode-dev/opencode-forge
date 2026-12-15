CREATE TABLE IF NOT EXISTS team_board_entries (
  team_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  author_label TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  details TEXT,
  entry_key TEXT,
  files TEXT,
  PRIMARY KEY (team_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_team_board_entries_team_key
  ON team_board_entries(team_id, entry_key)
  WHERE entry_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_team_board_entries_team_at
  ON team_board_entries(team_id, at, id);
