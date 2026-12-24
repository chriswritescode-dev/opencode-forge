import { test, expect, beforeEach, afterAll } from 'vitest'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { openForgeDatabase } from '../src/storage/database'
import { migrations } from '../src/storage/migrations'
import { createLoopAttemptsRepo } from '../src/storage/repos/loop-attempts-repo'
import type { LoopAttemptRecordInput } from '../src/storage/repos/loop-attempts-repo'

const tempDir = mkdtempSync(join(tmpdir(), 'forge-migrations-'))

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function createTempDb(): string {
  return join(tempDir, `forge-test-${randomUUID()}.db`)
}

/**
 * Apply every registered migration whose numeric id is <= maxId, skipping ones
 * already recorded. Lets legacy-repair tests stop before a later migration that
 * would undo the schema they assert on (e.g. migration 150 removing goal columns).
 */
function applyMigrationsThrough(db: Database, maxId: string): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `)
  for (const migration of migrations) {
    if (Number(migration.id) > Number(maxId)) continue
    const existing = db.prepare('SELECT id FROM migrations WHERE id = ?').get(migration.id)
    if (existing) continue
    migration.apply(db)
    db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run(migration.id, migration.description, Date.now())
  }
}

function applySingleMigration(db: Database, id: string): void {
  const migration = migrations.find((m) => m.id === id)
  if (!migration) throw new Error(`migration ${id} not found`)
  migration.apply(db)
}

function loopTableColumns(db: Database, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
}

function indexExists(db: Database, name: string): boolean {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").all(name) as unknown[]).length > 0
}

test('openForgeDatabase creates all new tables', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>
  const tableNames = tables.map((t) => t.name)

  expect(tableNames).toContain('loops')
  expect(tableNames).toContain('loop_large_fields')
  expect(tableNames).toContain('plans')
  expect(tableNames).toContain('review_findings')
  expect(tableNames).toContain('tui_preferences')
  expect(tableNames).toContain('migrations')

  db.close()
})

test('migrations are recorded exactly once', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const migrations = db.prepare('SELECT id, description FROM migrations ORDER BY id').all() as Array<{ id: string; description: string }>

  expect(migrations.length).toBeGreaterThan(0)

  const ids = migrations.map((m) => m.id)
  expect(ids).toContain('100')
  expect(ids).toContain('101')
  expect(ids).toContain('102')
  expect(ids).toContain('103')
  expect(ids).toContain('105')
  expect(ids).toContain('106')
  expect(ids).toContain('129')
  expect(ids).toContain('130')
  expect(ids).toContain('166')
  expect(ids).toContain('167')

  const uniqueIds = new Set(ids)
  expect(uniqueIds.size).toBe(migrations.length)

  db.close()
})

test('re-opening does not re-run migrations', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  const count1 = db1.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }

  db1.close()

  const db2 = openForgeDatabase(dbPath)
  const count2 = db2.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }

  expect(count2.count).toBe(count1.count)

  db2.close()
})

test('migrations run in transactions', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const countBefore = db.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }

  const tablesAfter = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const tableNames = tablesAfter.map((t) => t.name)
  expect(tableNames).toContain('loops')
  expect(tableNames).toContain('migrations')

  const countAfter = db.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }
  expect(countAfter.count).toBe(countBefore.count)

  db.close()
})

test('review findings scenario is nullable for new databases', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const scenario = db.prepare('PRAGMA table_info(review_findings)').all().find((col) => {
    return (col as { name: string }).name === 'scenario'
  }) as { notnull: number } | undefined

  expect(scenario?.notnull).toBe(0)

  db.close()
})

test('review findings scenario is made nullable when legacy migration id was already used', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    CREATE TABLE review_findings (
      project_id   TEXT NOT NULL,
      loop_name    TEXT NOT NULL DEFAULT '',
      file         TEXT NOT NULL,
      line         INTEGER NOT NULL,
      severity     TEXT NOT NULL CHECK(severity IN ('bug','warning')),
      description  TEXT NOT NULL,
      scenario     TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (project_id, loop_name, file, line)
    );
    INSERT INTO migrations (id, description, applied_at) VALUES
      ('103', 'Create review_findings table for write-once review findings', 1),
      ('111', 'Drop session_directory column from loops table (dead data removal)', 1);
  `)
  db.close()

  const migrated = openForgeDatabase(dbPath)
  const scenario = migrated.prepare('PRAGMA table_info(review_findings)').all().find((col) => {
    return (col as { name: string }).name === 'scenario'
  }) as { notnull: number } | undefined

  expect(scenario?.notnull).toBe(0)

  migrated.close()
})

test('review findings branch scope is dropped when migration 119 was already recorded', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    CREATE TABLE review_findings (
      project_id   TEXT NOT NULL,
      branch       TEXT NOT NULL DEFAULT '',
      loop_name    TEXT NOT NULL DEFAULT '',
      file         TEXT NOT NULL,
      line         INTEGER NOT NULL,
      severity     TEXT NOT NULL CHECK(severity IN ('bug','warning')),
      description  TEXT NOT NULL,
      scenario     TEXT,
      created_at   INTEGER NOT NULL,
      CHECK (NOT (branch != '' AND loop_name != '')),
      PRIMARY KEY (project_id, branch, loop_name, file, line)
    );
    INSERT INTO migrations (id, description, applied_at) VALUES
      ('103', 'Create review_findings table for write-once review findings', 1),
      ('111', 'Make scenario column nullable in review_findings table', 1),
      ('117', 'Add branch to primary key for review_findings table (branch-scoped findings)', 1),
      ('114', 'Ensure scenario column is nullable in review_findings table', 1),
      ('115', 'Create api_registry table for HTTP control plane (historical - dropped in 116)', 1),
      ('116', 'Drop api_registry table (bus-RPC migration - HTTP control plane removed)', 1),
      ('118', 'Drop audit_session_id column from loops table (single-session loop model)', 1),
      ('119', 'Add loop_name scope to review_findings; drop legacy branch-only rows', 1);
  `)
  db.close()

  const migrated = openForgeDatabase(dbPath)
  const cols = migrated.prepare('PRAGMA table_info(review_findings)').all() as Array<{ name: string; pk: number }>

  expect(cols.some((col) => col.name === 'branch')).toBe(false)
  expect(cols.find((col) => col.name === 'project_id')?.pk).toBe(1)
  expect(cols.find((col) => col.name === 'loop_name')?.pk).toBe(2)
  expect(cols.find((col) => col.name === 'file')?.pk).toBe(3)
  expect(cols.find((col) => col.name === 'line')?.pk).toBe(4)

  migrated.close()
})

test('review findings section_index is in primary key after migration 125', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(review_findings)').all() as Array<{ name: string; pk: number }>
  expect(cols.find((col) => col.name === 'section_index')?.pk).toBe(5)
  expect(cols.find((col) => col.name === 'project_id')?.pk).toBe(1)
  expect(cols.find((col) => col.name === 'loop_name')?.pk).toBe(2)
  expect(cols.find((col) => col.name === 'file')?.pk).toBe(3)
  expect(cols.find((col) => col.name === 'line')?.pk).toBe(4)

  db.close()
})

test('migration 125 normalizes NULL section_index to -1 sentinel', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  // The review_findings table after migration 125 uses COALESCE(?, -1) to normalize NULL to -1.
  // Simulate cross-section writes via COALESCE (as the write function does).
  db.prepare(`
    INSERT INTO review_findings (project_id, loop_name, file, line, severity, description, scenario, section_index, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, -1), ?)
  `).run('proj', 'loop1', 'src/a.ts', 10, 'bug', 'desc', 'sc', null, Date.now())
  db.prepare(`
    INSERT INTO review_findings (project_id, loop_name, file, line, severity, description, scenario, section_index, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, -1), ?)
  `).run('proj', 'loop1', 'src/b.ts', 20, 'warning', 'desc2', 'sc2', null, Date.now())

  const rows = db.prepare('SELECT section_index FROM review_findings WHERE project_id = ? AND loop_name = ?').all('proj', 'loop1') as Array<{ section_index: number | null }>
  for (const row of rows) {
    expect(row.section_index).toBe(-1)
  }

  db.close()
})

test('migrates loop_large_fields prompt into plans and removes prompt column', () => {
  const dbPath = createTempDb()

  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO migrations (id, description, applied_at) VALUES
      ('100', 'Create loops table', 1),
      ('101', 'Create loop_large_fields table', 1),
      ('102', 'Create plans table', 1),
      ('103', 'Create review_findings table', 1),
      ('105', 'Create tui_preferences table', 1),
      ('106', 'Drop project_kv table', 1),
      ('107', 'Add workspace_id column', 1),
      ('108', 'Add host_session_id column', 1),
      ('110', 'Drop completion_signal', 1),
      ('111', 'Make scenario nullable', 1),
      ('112', 'Drop audit column', 1),
      ('113', 'Add audit_session_id', 1),
      ('114', 'Ensure scenario nullable', 1),
      ('115', 'Create api_registry', 1),
      ('116', 'Drop api_registry', 1),
      ('117', 'Branch scope review findings', 1),
      ('118', 'Drop audit_session_id', 1),
      ('119', 'Loop scope review findings', 1),
      ('120', 'Loop only review findings', 1),
      ('121', 'Create section_plans', 1),
      ('122', 'Add decomposition state', 1),
      ('123', 'Add section_index', 1),
      ('124', 'Extend phase CHECK', 1),
      ('125', 'Rebuild review_findings PK', 1);

    CREATE TABLE loops (
      project_id           TEXT NOT NULL,
      loop_name            TEXT NOT NULL,
      status               TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','errored','stalled')),
      current_session_id   TEXT NOT NULL,
      worktree             INTEGER NOT NULL,
      worktree_dir         TEXT NOT NULL,
      worktree_branch      TEXT,
      project_dir          TEXT NOT NULL,
      max_iterations       INTEGER NOT NULL,
      iteration            INTEGER NOT NULL DEFAULT 0,
      audit_count          INTEGER NOT NULL DEFAULT 0,
      error_count          INTEGER NOT NULL DEFAULT 0,
      phase                TEXT NOT NULL CHECK(phase IN ('coding','auditing','decomposing','final_auditing')),
      execution_model      TEXT,
      auditor_model        TEXT,
      model_failed         INTEGER NOT NULL DEFAULT 0,
      sandbox              INTEGER NOT NULL DEFAULT 0,
      sandbox_container    TEXT,
      started_at           INTEGER NOT NULL,
      completed_at         INTEGER,
      termination_reason   TEXT,
      completion_summary   TEXT,
      workspace_id         TEXT,
      host_session_id      TEXT,
      decomposition_status TEXT NOT NULL DEFAULT 'pending',
      decomposition_mode   TEXT NOT NULL DEFAULT 'agent',
      decomposition_session_id TEXT,
      current_section_index INTEGER NOT NULL DEFAULT 0,
      total_sections       INTEGER NOT NULL DEFAULT 0,
      final_audit_done     INTEGER NOT NULL DEFAULT 0,
      final_audit_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, loop_name)
    );

    CREATE TABLE loop_large_fields (
      project_id          TEXT NOT NULL,
      loop_name           TEXT NOT NULL,
      prompt              TEXT,
      last_audit_result   TEXT,
      PRIMARY KEY (project_id, loop_name),
      FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
    );

    CREATE TABLE plans (
      project_id   TEXT NOT NULL,
      loop_name    TEXT,
      session_id   TEXT,
      content      TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      CHECK (loop_name IS NOT NULL OR session_id IS NOT NULL),
      CHECK (NOT (loop_name IS NOT NULL AND session_id IS NOT NULL)),
      UNIQUE (project_id, loop_name),
      UNIQUE (project_id, session_id)
    );

    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('project-a', 'loop-a', 'running', 'session-1', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1);

    INSERT INTO loop_large_fields (project_id, loop_name, prompt, last_audit_result)
    VALUES ('project-a', 'loop-a', '# Prompt wins', 'audit text');

    INSERT INTO plans (project_id, loop_name, content, updated_at)
    VALUES ('project-a', 'loop-a', '# Old fallback', 1);
  `)
  db.close()

  const migrated = openForgeDatabase(dbPath)

  const plan = migrated.prepare(
    "SELECT content FROM plans WHERE project_id = 'project-a' AND loop_name = 'loop-a'"
  ).get() as { content: string } | undefined

  expect(plan).toBeDefined()
  expect(plan!.content).toBe('# Prompt wins')

  const lcols = migrated.prepare('PRAGMA table_info(loop_large_fields)').all()
  expect(lcols.some((col) => (col as { name: string }).name === 'prompt')).toBe(false)

  const llf = migrated.prepare(
    "SELECT last_audit_result FROM loop_large_fields WHERE project_id = 'project-a' AND loop_name = 'loop-a'"
  ).get() as { last_audit_result: string }
  expect(llf.last_audit_result).toBe('audit text')

  migrated.close()
})

test('migration 127 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO migrations (id, description, applied_at) VALUES
      ('100', 'Create loops table', 1),
      ('101', 'Create loop_large_fields table', 1),
      ('102', 'Create plans table', 1),
      ('103', 'Create review_findings table', 1),
      ('105', 'Create tui_preferences table', 1),
      ('106', 'Drop project_kv table', 1),
      ('107', 'Add workspace_id column', 1),
      ('108', 'Add host_session_id column', 1),
      ('110', 'Drop completion_signal', 1),
      ('111', 'Make scenario nullable', 1),
      ('112', 'Drop audit column', 1),
      ('113', 'Add audit_session_id', 1),
      ('114', 'Ensure scenario nullable', 1),
      ('115', 'Create api_registry', 1),
      ('116', 'Drop api_registry', 1),
      ('117', 'Branch scope review findings', 1),
      ('118', 'Drop audit_session_id', 1),
      ('119', 'Loop scope review findings', 1),
      ('120', 'Loop only review findings', 1),
      ('121', 'Create section_plans', 1),
      ('122', 'Add decomposition state', 1),
      ('123', 'Add section_index', 1),
      ('124', 'Extend phase CHECK', 1),
      ('125', 'Rebuild review_findings PK', 1);

    CREATE TABLE loops (
      project_id           TEXT NOT NULL,
      loop_name            TEXT NOT NULL,
      status               TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','errored','stalled')),
      current_session_id   TEXT NOT NULL,
      worktree             INTEGER NOT NULL,
      worktree_dir         TEXT NOT NULL,
      worktree_branch      TEXT,
      project_dir          TEXT NOT NULL,
      max_iterations       INTEGER NOT NULL,
      iteration            INTEGER NOT NULL DEFAULT 0,
      audit_count          INTEGER NOT NULL DEFAULT 0,
      error_count          INTEGER NOT NULL DEFAULT 0,
      phase                TEXT NOT NULL CHECK(phase IN ('coding','auditing','decomposing','final_auditing')),
      execution_model      TEXT,
      auditor_model        TEXT,
      model_failed         INTEGER NOT NULL DEFAULT 0,
      sandbox              INTEGER NOT NULL DEFAULT 0,
      sandbox_container    TEXT,
      started_at           INTEGER NOT NULL,
      completed_at         INTEGER,
      termination_reason   TEXT,
      completion_summary   TEXT,
      workspace_id         TEXT,
      host_session_id      TEXT,
      decomposition_status TEXT NOT NULL DEFAULT 'pending',
      decomposition_mode   TEXT NOT NULL DEFAULT 'agent',
      decomposition_session_id TEXT,
      current_section_index INTEGER NOT NULL DEFAULT 0,
      total_sections       INTEGER NOT NULL DEFAULT 0,
      final_audit_done     INTEGER NOT NULL DEFAULT 0,
      final_audit_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, loop_name)
    );

    CREATE TABLE loop_large_fields (
      project_id          TEXT NOT NULL,
      loop_name           TEXT NOT NULL,
      prompt              TEXT,
      last_audit_result   TEXT,
      PRIMARY KEY (project_id, loop_name),
      FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
    );

    CREATE TABLE plans (
      project_id   TEXT NOT NULL,
      loop_name    TEXT,
      session_id   TEXT,
      content      TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      CHECK (loop_name IS NOT NULL OR session_id IS NOT NULL),
      CHECK (NOT (loop_name IS NOT NULL AND session_id IS NOT NULL)),
      UNIQUE (project_id, loop_name),
      UNIQUE (project_id, session_id)
    );

    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('project-a', 'loop-a', 'running', 'session-1', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1);

    INSERT INTO loop_large_fields (project_id, loop_name, prompt, last_audit_result)
    VALUES ('project-a', 'loop-a', '# Prompt wins', 'audit text');

    INSERT INTO plans (project_id, loop_name, content, updated_at)
    VALUES ('project-a', 'loop-a', '# Old fallback', 1);
  `)
  db.close()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const plans = db2.prepare("SELECT COUNT(*) as count FROM plans WHERE project_id = 'project-a' AND loop_name = 'loop-a'").get() as { count: number }
  expect(plans.count).toBe(1)

  const cols = db2.prepare('PRAGMA table_info(loop_large_fields)').all()
  expect(cols.some((col) => (col as { name: string }).name === 'prompt')).toBe(false)

  db2.close()
})

test('migration 129 narrows phase CHECK and drops decomposition columns', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
    INSERT INTO migrations (id, description, applied_at) VALUES
      ('100', 'Create loops table', 1),
      ('101', 'Create loop_large_fields table', 1),
      ('102', 'Create plans table', 1),
      ('103', 'Create review_findings table', 1),
      ('105', 'Create tui_preferences table', 1),
      ('106', 'Drop project_kv table', 1),
      ('107', 'Add workspace_id column', 1),
      ('108', 'Add host_session_id column', 1),
      ('110', 'Drop completion_signal', 1),
      ('111', 'Make scenario nullable', 1),
      ('112', 'Drop audit column', 1),
      ('113', 'Add audit_session_id', 1),
      ('114', 'Ensure scenario nullable', 1),
      ('115', 'Create api_registry', 1),
      ('116', 'Drop api_registry', 1),
      ('117', 'Branch scope review findings', 1),
      ('118', 'Drop audit_session_id', 1),
      ('119', 'Loop scope review findings', 1),
      ('120', 'Loop only review findings', 1),
      ('121', 'Create section_plans', 1),
      ('122', 'Add decomposition state', 1),
      ('123', 'Add section_index', 1),
      ('124', 'Extend phase CHECK', 1),
      ('125', 'Rebuild review_findings PK', 1),
      ('126', 'Drop final_audit_attempts', 1),
      ('127', 'Consolidate plan storage', 1),
      ('128', 'Add unique index on loops(project_id, loop_name)', 1);

    CREATE TABLE loops (
      project_id           TEXT NOT NULL,
      loop_name            TEXT NOT NULL,
      status               TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','errored','stalled')),
      current_session_id   TEXT NOT NULL,
      worktree             INTEGER NOT NULL,
      worktree_dir         TEXT NOT NULL,
      worktree_branch      TEXT,
      project_dir          TEXT NOT NULL,
      max_iterations       INTEGER NOT NULL,
      iteration            INTEGER NOT NULL DEFAULT 0,
      audit_count          INTEGER NOT NULL DEFAULT 0,
      error_count          INTEGER NOT NULL DEFAULT 0,
      phase                TEXT NOT NULL CHECK(phase IN ('coding','auditing','decomposing','final_auditing')),
      execution_model      TEXT,
      auditor_model        TEXT,
      model_failed         INTEGER NOT NULL DEFAULT 0,
      sandbox              INTEGER NOT NULL DEFAULT 0,
      sandbox_container    TEXT,
      started_at           INTEGER NOT NULL,
      completed_at         INTEGER,
      termination_reason   TEXT,
      completion_summary   TEXT,
      workspace_id         TEXT,
      host_session_id      TEXT,
      decomposition_status TEXT NOT NULL DEFAULT 'pending',
      decomposition_mode   TEXT NOT NULL DEFAULT 'agent',
      decomposition_session_id TEXT,
      current_section_index INTEGER NOT NULL DEFAULT 0,
      total_sections       INTEGER NOT NULL DEFAULT 0,
      final_audit_done     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, loop_name)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_loops_project_name ON loops(project_id, loop_name);

    CREATE TABLE loop_large_fields (
      project_id          TEXT NOT NULL,
      loop_name           TEXT NOT NULL,
      last_audit_result   TEXT,
      PRIMARY KEY (project_id, loop_name),
      FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
    );

    CREATE TABLE plans (
      project_id   TEXT NOT NULL,
      loop_name    TEXT,
      session_id   TEXT,
      content      TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      CHECK (loop_name IS NOT NULL OR session_id IS NOT NULL),
      CHECK (NOT (loop_name IS NOT NULL AND session_id IS NOT NULL)),
      UNIQUE (project_id, loop_name),
      UNIQUE (project_id, session_id)
    );

    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('project-a', 'loop-coding', 'running', 'session-1', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1);

    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('project-a', 'loop-decomp', 'running', 'session-2', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'decomposing', 1);
  `)
  db.close()

  const migrated = openForgeDatabase(dbPath)

  // decomposing row should be deleted
  const decompRow = migrated.prepare("SELECT * FROM loops WHERE phase = 'decomposing'").get()
  expect(decompRow).toBeFalsy()

  // coding row should remain
  const codingRow = migrated.prepare("SELECT * FROM loops WHERE project_id = 'project-a' AND loop_name = 'loop-coding'").get()
  expect(codingRow).toBeDefined()

  // decomposition columns should no longer exist
  const cols = migrated.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.some((c) => c.name === 'decomposition_status')).toBe(false)
  expect(cols.some((c) => c.name === 'decomposition_mode')).toBe(false)
  expect(cols.some((c) => c.name === 'decomposition_session_id')).toBe(false)

  // inserting a row with phase='decomposing' should throw
  expect(() => {
    migrated.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('project-b', 'loop-new', 'running', 'session-3', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'decomposing', 1)
    `).run()
  }).toThrow()

  migrated.close()
})

test('migration 130 creates loop_session_usage table with correct schema', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>
  expect(tables.some(t => t.name === 'loop_session_usage')).toBe(true)

  const cols = db.prepare('PRAGMA table_info(loop_session_usage)').all() as Array<{ name: string; pk: number; notnull: number }>
  const colNames = cols.map(c => c.name)
  expect(colNames).toContain('project_id')
  expect(colNames).toContain('loop_name')
  expect(colNames).toContain('session_id')
  expect(colNames).toContain('role')
  expect(colNames).toContain('model')
  expect(colNames).toContain('cost')
  expect(colNames).toContain('input_tokens')
  expect(colNames).toContain('output_tokens')
  expect(colNames).toContain('reasoning_tokens')
  expect(colNames).toContain('cache_read_tokens')
  expect(colNames).toContain('cache_write_tokens')
  expect(colNames).toContain('message_count')
  expect(colNames).toContain('captured_at')

  const pkCols = cols.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk)
  expect(pkCols[0].name).toBe('project_id')
  expect(pkCols[1].name).toBe('loop_name')
  expect(pkCols[2].name).toBe('session_id')
  expect(pkCols[3].name).toBe('model')

  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='loop_session_usage'").all() as Array<{ name: string }>
  expect(indexes.some(i => i.name === 'idx_loop_session_usage_project_loop')).toBe(true)

  db.close()
})

test('migration 130 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>
  expect(tables.some(t => t.name === 'loop_session_usage')).toBe(true)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }
  expect(count.count).toBeGreaterThan(0)

  db2.close()
})

test('migration 131 adds execution_variant and auditor_variant columns to loops', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.some(c => c.name === 'execution_variant')).toBe(true)
  expect(cols.some(c => c.name === 'auditor_variant')).toBe(true)

  db.close()
})

test('migration 131 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const cols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.some(c => c.name === 'execution_variant')).toBe(true)
  expect(cols.some(c => c.name === 'auditor_variant')).toBe(true)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations').get() as { count: number }
  expect(count.count).toBeGreaterThan(0)

  db2.close()
})

test('migration 132 extends phase CHECK to include post_action', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  // Verify the CREATE TABLE sql contains 'post_action'
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(row.sql).toContain("'post_action'")

  // Insert a row with phase='post_action' should succeed
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-post-action', 'running', 'session-post', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'post_action', 1)
  `).run()

  const inserted = db.prepare("SELECT * FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-post-action'").get() as { phase: string }
  expect(inserted.phase).toBe('post_action')

  db.close()
})

test('migration 132 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const row = db2.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(row.sql).toContain("'post_action'")

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('132') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 135 adds loop_kind to loops and goal to loop_large_fields on fresh databases', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '135')

  const loopsCols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(loopsCols.some((c) => c.name === 'loop_kind')).toBe(true)

  const largeCols = db.prepare('PRAGMA table_info(loop_large_fields)').all() as Array<{ name: string }>
  expect(largeCols.some((c) => c.name === 'goal')).toBe(true)

  // Existing inserted rows default to kind='plan'
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-plan', 'running', 'sess-1', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare("SELECT loop_kind FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-plan'").get() as { loop_kind: string }
  expect(row.loop_kind).toBe('plan')

  db.close()
})

const LEGACY_MIGRATION_IDS_THROUGH_134 = [
  '100','101','102','103','105','106','107','108','110','111','112','113','114','115',
  '116','117','118','119','120','121','122','123','124','125','126','127','128','129',
  '130','131','132','133','134',
]

/**
 * Build a legacy database frozen just before migration 135, simulating the
 * post-134 schema. {@link partial} controls which (if any) of the two
 * migration-135 columns already exist, to exercise partial-schema repair.
 */
function buildLegacyPost134Db(partial: { loopKind?: boolean; goal?: boolean } = {}): string {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `)
  const loopKindCol = partial.loopKind ? 'loop_kind TEXT NOT NULL DEFAULT \'plan\',' : ''
  const goalCol = partial.goal ? 'goal TEXT,' : ''
  db.run(`
    CREATE TABLE loops (
      project_id           TEXT NOT NULL,
      loop_name            TEXT NOT NULL,
      status               TEXT NOT NULL CHECK(status IN ('running','completed','cancelled','errored','stalled')),
      current_session_id   TEXT NOT NULL,
      worktree             INTEGER NOT NULL,
      worktree_dir         TEXT NOT NULL,
      worktree_branch      TEXT,
      project_dir          TEXT NOT NULL,
      max_iterations       INTEGER NOT NULL,
      iteration            INTEGER NOT NULL DEFAULT 0,
      audit_count          INTEGER NOT NULL DEFAULT 0,
      error_count          INTEGER NOT NULL DEFAULT 0,
      phase                TEXT NOT NULL CHECK(phase IN ('coding','auditing','final_auditing','post_action')),
      execution_model      TEXT,
      auditor_model        TEXT,
      model_failed         INTEGER NOT NULL DEFAULT 0,
      sandbox              INTEGER NOT NULL DEFAULT 0,
      sandbox_container    TEXT,
      started_at           INTEGER NOT NULL,
      completed_at         INTEGER,
      termination_reason   TEXT,
      completion_summary   TEXT,
      workspace_id         TEXT,
      host_session_id      TEXT,
      current_section_index INTEGER NOT NULL DEFAULT 0,
      total_sections       INTEGER NOT NULL DEFAULT 0,
      final_audit_done     INTEGER NOT NULL DEFAULT 0,
      execution_variant    TEXT,
      auditor_variant      TEXT,
      ${loopKindCol}
      PRIMARY KEY (project_id, loop_name)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_loops_session ON loops(project_id, current_session_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_loops_project_name ON loops(project_id, loop_name);

    CREATE TABLE loop_large_fields (
      project_id          TEXT NOT NULL,
      loop_name           TEXT NOT NULL,
      last_audit_result   TEXT,
      post_action_report  TEXT,
      ${goalCol}
      PRIMARY KEY (project_id, loop_name),
      FOREIGN KEY (project_id, loop_name) REFERENCES loops(project_id, loop_name) ON DELETE CASCADE
    );

    CREATE TABLE plans (
      project_id   TEXT NOT NULL,
      loop_name    TEXT,
      session_id   TEXT,
      content      TEXT NOT NULL,
      updated_at   INTEGER NOT NULL,
      CHECK (loop_name IS NOT NULL OR session_id IS NOT NULL),
      CHECK (NOT (loop_name IS NOT NULL AND session_id IS NOT NULL)),
      UNIQUE (project_id, loop_name),
      UNIQUE (project_id, session_id)
    );

    CREATE TABLE review_findings (
      project_id   TEXT NOT NULL,
      loop_name    TEXT NOT NULL DEFAULT '',
      file         TEXT NOT NULL,
      line         INTEGER NOT NULL,
      severity     TEXT NOT NULL CHECK(severity IN ('bug','warning')),
      description  TEXT NOT NULL,
      scenario     TEXT,
      section_index INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (project_id, loop_name, file, line, section_index)
    );

    CREATE TABLE section_plans (
      project_id   TEXT NOT NULL,
      loop_name    TEXT NOT NULL,
      section_index INTEGER NOT NULL,
      title        TEXT NOT NULL,
      content      TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      attempts     INTEGER NOT NULL DEFAULT 0,
      started_at   INTEGER,
      completed_at INTEGER,
      summary_done TEXT,
      summary_deviations TEXT,
      summary_followups TEXT,
      PRIMARY KEY (project_id, loop_name, section_index)
    );

    CREATE TABLE tui_preferences (
      project_id TEXT PRIMARY KEY,
      recent_models TEXT,
      execution_preferences TEXT
    );
  `)
  for (const id of LEGACY_MIGRATION_IDS_THROUGH_134) {
    db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run(id, 'legacy', 1)
  }
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-legacy', 'legacy-loop', 'running', 'sess-legacy', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  db.prepare(`
    INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result)
    VALUES ('proj-legacy', 'legacy-loop', 'audit text')
  `).run()
  db.close()
  return dbPath
}

test('migration 135 backfills loop_kind=plan on legacy rows and accepts goal kind', () => {
  const dbPath = buildLegacyPost134Db()

  const migrated = new Database(dbPath)
  applyMigrationsThrough(migrated, '135')

  // loop_kind column now exists and legacy rows hydrate as 'plan'
  const loopCols = migrated.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(loopCols.some((c) => c.name === 'loop_kind')).toBe(true)
  const legacyRow = migrated.prepare("SELECT loop_kind FROM loops WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { loop_kind: string }
  expect(legacyRow.loop_kind).toBe('plan')

  // goal column now exists on loop_large_fields
  const largeCols = migrated.prepare('PRAGMA table_info(loop_large_fields)').all() as Array<{ name: string }>
  expect(largeCols.some((c) => c.name === 'goal')).toBe(true)

  // A goal loop row can be inserted with kind='goal' and goal text
  migrated.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, loop_kind)
    VALUES ('proj-1', 'goal-loop', 'running', 'sess-goal', 0, '/tmp/wt', '/tmp/proj', 0, 1, 0, 0, 'coding', 1, 'goal')
  `).run()
  migrated.prepare(`
    INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result, goal)
    VALUES ('proj-1', 'goal-loop', NULL, 'Ship the feature')
  `).run()
  const goalRow = migrated.prepare("SELECT loop_kind, goal FROM loops l JOIN loop_large_fields f ON l.project_id = f.project_id AND l.loop_name = f.loop_name WHERE l.loop_name = 'goal-loop'").get() as { loop_kind: string; goal: string }
  expect(goalRow.loop_kind).toBe('goal')
  expect(goalRow.goal).toBe('Ship the feature')

  // Migration 135 recorded exactly once
  const count = migrated.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('135') as { count: number }
  expect(count.count).toBe(1)

  migrated.close()
})

test('migration 135 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = new Database(dbPath)
  applyMigrationsThrough(db1, '135')
  db1.close()

  const db2 = new Database(dbPath)
  applyMigrationsThrough(db2, '135')

  const loopsCols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(loopsCols.some((c) => c.name === 'loop_kind')).toBe(true)
  const largeCols = db2.prepare('PRAGMA table_info(loop_large_fields)').all() as Array<{ name: string }>
  expect(largeCols.some((c) => c.name === 'goal')).toBe(true)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('135') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 135 repairs partial legacy schema with only loop_kind present', () => {
  // loop_kind already exists on loops, but goal is absent from loop_large_fields.
  const dbPath = buildLegacyPost134Db({ loopKind: true })

  const migrated = new Database(dbPath)
  applyMigrationsThrough(migrated, '135')

  // loop_kind preserved and still defaults the legacy row to 'plan'
  const loopsCols = migrated.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(loopsCols.filter((c) => c.name === 'loop_kind').length).toBe(1)
  const legacyRow = migrated.prepare("SELECT loop_kind FROM loops WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { loop_kind: string }
  expect(legacyRow.loop_kind).toBe('plan')

  // goal column added
  const largeCols = migrated.prepare('PRAGMA table_info(loop_large_fields)').all() as Array<{ name: string }>
  expect(largeCols.filter((c) => c.name === 'goal').length).toBe(1)

  const count = migrated.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('135') as { count: number }
  expect(count.count).toBe(1)

  migrated.close()
})

test('migration 135 repairs partial legacy schema with only goal present', () => {
  // goal already exists on loop_large_fields, but loop_kind is absent on loops.
  const dbPath = buildLegacyPost134Db({ goal: true })

  const migrated = new Database(dbPath)
  applyMigrationsThrough(migrated, '135')

  // loop_kind added and backfills the pre-existing legacy row to 'plan'
  const loopsCols = migrated.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(loopsCols.filter((c) => c.name === 'loop_kind').length).toBe(1)
  const legacyRow = migrated.prepare("SELECT loop_kind FROM loops WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { loop_kind: string }
  expect(legacyRow.loop_kind).toBe('plan')

  // goal column preserved (not duplicated)
  const largeCols = migrated.prepare('PRAGMA table_info(loop_large_fields)').all() as Array<{ name: string }>
  expect(largeCols.filter((c) => c.name === 'goal').length).toBe(1)

  const count = migrated.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('135') as { count: number }
  expect(count.count).toBe(1)

  migrated.close()
})

test('migration 136 adds nullable executor_session_id column to loops on fresh databases', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '136')

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const execCol = cols.find((c) => c.name === 'executor_session_id')
  expect(execCol).toBeDefined()
  // Nullable so plan loops (and legacy rows) can leave it unset.
  expect(execCol!.notnull).toBe(0)

  db.close()
})

test('migration 136 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = new Database(dbPath)
  applyMigrationsThrough(db1, '136')
  db1.close()

  const db2 = new Database(dbPath)
  applyMigrationsThrough(db2, '136')

  const cols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'executor_session_id').length).toBe(1)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('136') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 137 replaces idx_loops_session with partial unique index on running rows', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const idxRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_session'"
  ).get() as { sql: string } | null

  expect(idxRow).not.toBeNull()
  expect(idxRow!.sql).toContain('status = \'running\'')
  expect(idxRow!.sql).toContain('UNIQUE')

  db.close()
})

test('migration 137 adds idx_loops_executor_session partial index', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '137')

  const idxRow = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_executor_session'"
  ).get() as { sql: string } | null

  expect(idxRow).not.toBeNull()
  expect(idxRow!.sql).toContain('status = \'running\'')
  expect(idxRow!.sql).toContain('executor_session_id IS NOT NULL')

  db.close()
})

test('migration 137 allows terminated loop session ID reuse', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-a', 'running', 'reuse-sess', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  db.prepare(`
    UPDATE loops SET status = 'completed', completed_at = 2, termination_reason = 'done'
    WHERE project_id = 'proj-1' AND loop_name = 'loop-a'
  `).run()

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-b', 'running', 'reuse-sess', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 2)
  `).run()

  const rows = db.prepare(
    "SELECT loop_name, status FROM loops WHERE project_id = 'proj-1' AND current_session_id = 'reuse-sess' ORDER BY started_at"
  ).all() as Array<{ loop_name: string; status: string }>

  expect(rows).toHaveLength(2)
  expect(rows[0].loop_name).toBe('loop-a')
  expect(rows[0].status).toBe('completed')
  expect(rows[1].loop_name).toBe('loop-b')
  expect(rows[1].status).toBe('running')

  db.close()
})

test('migration 137 preserves existing running loop unique session constraint', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-a', 'running', 'dup-sess', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()

  expect(() => {
    db.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('proj-1', 'loop-b', 'running', 'dup-sess', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 2)
    `).run()
  }).toThrow(/UNIQUE constraint failed/)

  db.close()
})

test('migration 137 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = new Database(dbPath)
  applyMigrationsThrough(db1, '137')
  db1.close()

  const db2 = new Database(dbPath)
  applyMigrationsThrough(db2, '137')

  const sessionIdx = db2.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_session'"
  ).get() as { sql: string } | null
  expect(sessionIdx!.sql).toContain('status = \'running\'')

  const execIdx = db2.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_executor_session'"
  ).get() as { sql: string } | null
  expect(execIdx).not.toBeNull()

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('137') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 141 extends loops phase CHECK to include final_audit_fix', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '141')

  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(row.sql).toContain("'final_audit_fix'")

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-final-fix', 'running', 'session-final-fix', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'final_audit_fix', 1)
  `).run()

  const inserted = db.prepare("SELECT phase FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-final-fix'").get() as { phase: string }
  expect(inserted.phase).toBe('final_audit_fix')

  db.close()
})

test('migration 141 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = new Database(dbPath)
  applyMigrationsThrough(db1, '141')
  db1.close()

  const db2 = new Database(dbPath)
  applyMigrationsThrough(db2, '141')

  const row = db2.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(row.sql).toContain("'final_audit_fix'")

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('141') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 154 removes the final audit phase and reopens the last section', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '153')

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, current_section_index, total_sections, auditor_fallback_index, sandbox_settings, base_commit)
    VALUES ('proj-1', 'running-final', 'running', 'sess-running-final', 0, '/tmp/wt', '/tmp/proj', 5, 2, 1, 0, 'final_auditing', 100, 1, 2, 3, NULL, 'abc123')
  `).run()
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, current_section_index, total_sections, completed_at)
    VALUES ('proj-1', 'finished-fix', 'completed', 'sess-finished-fix', 0, '/tmp/wt', '/tmp/proj', 5, 4, 2, 0, 'final_audit_fix', 50, 0, 1, 60)
  `).run()
  for (const index of [0, 1]) {
    db.prepare(`
      INSERT INTO section_plans (project_id, loop_name, section_index, title, content, status, attempts, started_at, completed_at, created_at)
      VALUES ('proj-1', 'running-final', ?, ?, ?, 'completed', 0, 10, 20, 10)
    `).run(index, `Section ${index + 1}`, `Content ${index + 1}`)
  }
  db.prepare(`
    INSERT INTO section_plans (project_id, loop_name, section_index, title, content, status, attempts, started_at, completed_at, created_at)
    VALUES ('proj-1', 'finished-fix', 0, 'Section 1', 'Content 1', 'completed', 0, 10, 20, 10)
  `).run()

  // The migration runner disables FK enforcement around every migration so the
  // loops table rebuild does not cascade into child tables.
  db.run('PRAGMA foreign_keys=OFF')
  applySingleMigration(db, '154')
  db.run('PRAGMA foreign_keys=ON')

  const running = db.prepare("SELECT phase, current_section_index, total_sections, auditor_fallback_index, base_commit FROM loops WHERE loop_name = 'running-final'").get() as {
    phase: string
    current_section_index: number
    total_sections: number
    auditor_fallback_index: number
    base_commit: string | null
  }
  expect(running).toMatchObject({ phase: 'auditing', current_section_index: 1, total_sections: 2, auditor_fallback_index: 3, base_commit: 'abc123' })

  const finished = db.prepare("SELECT phase, status, completed_at FROM loops WHERE loop_name = 'finished-fix'").get() as { phase: string; status: string; completed_at: number | null }
  expect(finished).toMatchObject({ phase: 'coding', status: 'completed', completed_at: 60 })

  // The running loop's current (last) section is reopened; earlier sections stay completed.
  const reopened = db.prepare("SELECT status, completed_at FROM section_plans WHERE loop_name = 'running-final' AND section_index = 1").get() as { status: string; completed_at: number | null }
  expect(reopened.status).toBe('in_progress')
  expect(reopened.completed_at).toBeNull()

  const untouched = db.prepare("SELECT status, completed_at FROM section_plans WHERE loop_name = 'running-final' AND section_index = 0").get() as { status: string; completed_at: number | null }
  expect(untouched.status).toBe('completed')
  expect(untouched.completed_at).toBe(20)

  // Historical (non-running) loops keep their section rows untouched.
  const historicalSection = db.prepare("SELECT status FROM section_plans WHERE loop_name = 'finished-fix' AND section_index = 0").get() as { status: string }
  expect(historicalSection.status).toBe('completed')

  expect(loopTableColumns(db, 'loops')).not.toContain('final_audit_done')

  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(schema.sql).toContain("phase IN ('coding','auditing','post_action')")
  expect(schema.sql).not.toContain('final_auditing')

  expect(() => {
    db.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('proj-1', 'rejected-final', 'running', 'sess-rejected-final', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'final_auditing', 1)
    `).run()
  }).toThrow(/CHECK constraint failed/)

  // Indexes (including the partial unique session index) survive the rebuild.
  expect(indexExists(db, 'idx_loops_status')).toBe(true)
  expect(indexExists(db, 'idx_loops_project_name')).toBe(true)
  const sessionIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_session'").get() as { sql: string } | null
  expect(sessionIdx!.sql).toContain("status = 'running'")

  // Primary key preserved: the same (project_id, loop_name) cannot be inserted twice.
  expect(() => {
    db.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('proj-1', 'running-final', 'running', 'sess-dup', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
    `).run()
  }).toThrow(/UNIQUE constraint failed/)

  db.close()
})

test('migration 154 is idempotent', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '153')

  db.run('PRAGMA foreign_keys=OFF')
  applySingleMigration(db, '154')
  applySingleMigration(db, '154')
  db.run('PRAGMA foreign_keys=ON')

  expect(loopTableColumns(db, 'loops')).not.toContain('final_audit_done')
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(schema.sql).toContain("phase IN ('coding','auditing','post_action')")

  db.close()
})

test('migration 144 adds auditor_fallback_index to loops and is idempotent', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const fallbackCol = cols.find((c) => c.name === 'auditor_fallback_index')
  expect(fallbackCol).toBeDefined()
  // NOT NULL with default 0 so legacy rows hydrate at index 0.
  expect(fallbackCol!.notnull).toBe(1)

  // Existing inserted rows default to 0.
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-a', 'running', 'sess-1', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare("SELECT auditor_fallback_index FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-a'").get() as { auditor_fallback_index: number }
  expect(row.auditor_fallback_index).toBe(0)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('144') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 144 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const cols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'auditor_fallback_index').length).toBe(1)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('144') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

const LEGACY_COLLIDING_145_DESCRIPTION = 'Create loop_new_session_outcomes table for the single authoritative request-nonce-correlated launch signal used by the cross-process new-session resolver for both audited goal loops and the one-shot fallback'
const LEGACY_COLLIDING_146_DESCRIPTION = 'Create loop_new_session_cancellations table for the cross-process new-session resolver'
const LEGACY_COLLIDING_147_DESCRIPTION = 'Create loop_new_session_requests table for the cross-process new-session resolver'

function buildLegacyCollided145Db(options: { failRepair?: boolean } = {}): string {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  db.run('PRAGMA foreign_keys = OFF')
  db.run(`
    CREATE TABLE migrations (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `)
  db.run('BEGIN')
  try {
    for (const migration of migrations) {
      if (Number(migration.id) > 144) continue
      migration.apply(db)
      db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run(migration.id, migration.description, 1)
    }
    db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run('145', LEGACY_COLLIDING_145_DESCRIPTION, 1)
    db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run('146', LEGACY_COLLIDING_146_DESCRIPTION, 1)
    db.prepare('INSERT INTO migrations (id, description, applied_at) VALUES (?, ?, ?)').run('147', LEGACY_COLLIDING_147_DESCRIPTION, 1)

    db.prepare(`
      INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
      VALUES ('proj-legacy', 'legacy-loop', 'running', 'sess-legacy', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
    `).run()
    db.prepare(`
      INSERT INTO review_findings (project_id, loop_name, file, line, severity, description, scenario, section_index, created_at)
      VALUES ('proj-legacy', 'legacy-loop', 'src/a.ts', 10, 'bug', 'legacy finding', 'scenario text', 0, 1)
    `).run()

    if (options.failRepair) {
      db.run('CREATE VIEW loop_attempts AS SELECT 1 AS sentinel')
    }
    db.run('COMMIT')
  } catch (err) {
    db.run('ROLLBACK')
    db.close()
    throw err
  }
  db.close()
  return dbPath
}

function attemptRecord(overrides: Partial<LoopAttemptRecordInput> = {}): LoopAttemptRecordInput {
  return {
    projectId: 'proj-legacy',
    loopName: 'legacy-loop',
    scope: 'section:0',
    sourceSessionId: 'sess-legacy',
    completionKey: 'key-1',
    iteration: 1,
    worktreeDir: '/tmp/wt',
    planHash: 'hash-1',
    coderDecisions: null,
    snapshotCommit: 'abc123',
    snapshotRef: 'refs/heads/forge/legacy-loop',
    previousCommit: 'def456',
    diffSummary: '1 file changed',
    fallbackReason: null,
    findingsBefore: [],
    ...overrides,
  }
}

test('migration 148 reuses the 145 loop_attempts apply implementation', () => {
  const m145 = migrations.find(m => m.id === '145')
  const m148 = migrations.find(m => m.id === '148')
  expect(m145).toBeDefined()
  expect(m148).toBeDefined()
  expect(m148!.apply).toBe(m145!.apply)
  expect(m148!.description).toBe('Ensure loop_attempts exists after historical migration ID collision')
})

test('migration 145 creates loop_attempts schema on fresh databases', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const colNames = db.prepare('PRAGMA table_info(loop_attempts)').all().map(c => (c as { name: string }).name)
  expect(colNames).toEqual(expect.arrayContaining([
    'project_id', 'loop_name', 'scope', 'attempt_number', 'source_session_id',
    'completion_key', 'findings_before', 'outcome', 'created_at',
  ]))
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_loop_attempts_loop'").get()
  expect(idx).not.toBeNull()

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('145') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 148 repairs loop_attempts after historical migration ID 145 collision', () => {
  const dbPath = buildLegacyCollided145Db()

  const migrated = openForgeDatabase(dbPath)

  const tables = migrated.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  expect(tables.map(t => t.name)).toContain('loop_attempts')

  const legacy145 = migrated.prepare('SELECT description FROM migrations WHERE id = ?').get('145') as { description: string }
  expect(legacy145.description).toBe(LEGACY_COLLIDING_145_DESCRIPTION)
  expect(migrated.prepare('SELECT id FROM migrations WHERE id = ?').get('146')).toBeDefined()
  expect(migrated.prepare('SELECT id FROM migrations WHERE id = ?').get('147')).toBeDefined()

  const repairCount = migrated.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('148') as { count: number }
  expect(repairCount.count).toBe(1)

  const legacyLoop = migrated.prepare("SELECT status, current_session_id FROM loops WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { status: string; current_session_id: string }
  expect(legacyLoop).toEqual({ status: 'running', current_session_id: 'sess-legacy' })

  const legacyFinding = migrated.prepare("SELECT description FROM review_findings WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { description: string }
  expect(legacyFinding.description).toBe('legacy finding')

  const repo = createLoopAttemptsRepo(migrated)
  const row = repo.record(attemptRecord())
  expect(row).not.toBeNull()
  expect(row!.attemptNumber).toBe(1)

  migrated.close()
})

test('migration 148 repair is idempotent and preserves attempt rows on reopen', () => {
  const dbPath = buildLegacyCollided145Db()

  const db1 = openForgeDatabase(dbPath)
  const repo1 = createLoopAttemptsRepo(db1)
  expect(repo1.record(attemptRecord({ completionKey: 'key-1', iteration: 1 }))).not.toBeNull()
  expect(repo1.record(attemptRecord({ completionKey: 'key-2', iteration: 2 }))).not.toBeNull()
  db1.close()

  const db2 = openForgeDatabase(dbPath)

  const repairCount = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('148') as { count: number }
  expect(repairCount.count).toBe(1)

  const repo2 = createLoopAttemptsRepo(db2)
  const rows = repo2.list('proj-legacy', 'legacy-loop')
  expect(rows).toHaveLength(2)
  expect(rows.map(r => r.completionKey)).toEqual(['key-1', 'key-2'])

  const next = repo2.record(attemptRecord({ completionKey: 'key-3', iteration: 3 }))
  expect(next!.attemptNumber).toBe(3)

  db2.close()
})

test('migration 148 repair failure rolls back and leaves migration unrecorded', () => {
  const dbPath = buildLegacyCollided145Db({ failRepair: true })

  expect(() => openForgeDatabase(dbPath)).toThrow(/loop_attempts|indexed/)

  const raw = new Database(dbPath)
  const repairCount = raw.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('148') as { count: number }
  expect(repairCount.count).toBe(0)
  const legacyLoop = raw.prepare("SELECT status FROM loops WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { status: string }
  expect(legacyLoop.status).toBe('running')
  raw.close()

  const reopen = new Database(dbPath)
  reopen.run('PRAGMA foreign_keys = OFF')
  reopen.run('DROP VIEW IF EXISTS loop_attempts')
  reopen.close()

  const db2 = openForgeDatabase(dbPath)
  const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  expect(tables.map(t => t.name)).toContain('loop_attempts')

  const repairedCount = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('148') as { count: number }
  expect(repairedCount.count).toBe(1)

  const legacyFinding = db2.prepare("SELECT description FROM review_findings WHERE project_id = 'proj-legacy' AND loop_name = 'legacy-loop'").get() as { description: string }
  expect(legacyFinding.description).toBe('legacy finding')

  db2.close()
})

test('migration 149 adds nullable sandbox_settings to loops and is idempotent', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const col = cols.find((c) => c.name === 'sandbox_settings')
  expect(col).toBeDefined()
  // Nullable JSON text with no default so legacy rows hydrate as "no overrides".
  expect(col!.notnull).toBe(0)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-sandbox', 'running', 'sess-sandbox', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare("SELECT sandbox_settings FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-sandbox'").get() as { sandbox_settings: string | null }
  expect(row.sandbox_settings).toBeNull()

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('149') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 149 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)
  const cols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'sandbox_settings').length).toBe(1)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('149') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

const PER_LOOP_TABLES = [
  'loop_large_fields',
  'section_plans',
  'review_findings',
  'plans',
  'loop_transitions',
  'loop_attempts',
  'loop_session_usage',
  'plan_amendments',
]

function insertLoopFixtures(db: Database, projectId: string, loopName: string, kind: 'plan' | 'goal'): void {
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, loop_kind, executor_session_id)
    VALUES (?, ?, 'running', ?, 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1, ?, ?)
  `).run(projectId, loopName, `sess-${loopName}`, kind, kind === 'goal' ? `exec-${loopName}` : null)
  db.prepare(`INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result, goal) VALUES (?, ?, 'audit', ?)`)
    .run(projectId, loopName, kind === 'goal' ? 'the goal' : null)
  db.prepare(`INSERT INTO section_plans (project_id, loop_name, section_index, title, content, created_at) VALUES (?, ?, 0, 'S1', 'c1', 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO review_findings (project_id, loop_name, file, line, severity, description, section_index, created_at) VALUES (?, ?, 'src/a.ts', 1, 'bug', 'd', 0, 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO plans (project_id, loop_name, content, updated_at) VALUES (?, ?, 'plan content', 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO loop_transitions (project_id, loop_name, event_type, transition_kind, from_phase, created_at) VALUES (?, ?, 'phase', 'phase', 'coding', 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO loop_attempts (project_id, loop_name, scope, attempt_number, source_session_id, completion_key, iteration, worktree_dir, plan_hash, findings_before, created_at) VALUES (?, ?, 'section:0', 1, 's', 'k', 1, '/tmp/wt', 'h', '[]', 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO loop_session_usage (project_id, loop_name, session_id, role, model, captured_at) VALUES (?, ?, 's', 'code', 'm', 1)`)
    .run(projectId, loopName)
  db.prepare(`INSERT INTO plan_amendments (project_id, loop_name, rationale, applied_at_section, sections_before, sections_after, created_at) VALUES (?, ?, 'r', 0, '[]', '[]', 1)`)
    .run(projectId, loopName)
}

function countLoopRows(db: Database, table: string, projectId: string, loopName: string): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE project_id = ? AND loop_name = ?`).get(projectId, loopName) as { c: number }).c
}

test('migration 150 deletes goal loops and their dependent rows, then drops the goal columns and index', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '149')

  insertLoopFixtures(db, 'p1', 'goal-loop', 'goal')
  insertLoopFixtures(db, 'p1', 'plan-loop', 'plan')

  expect(indexExists(db, 'idx_loops_executor_session')).toBe(true)

  applySingleMigration(db, '150')

  // The goal loop and every dependent per-loop row are gone.
  expect(countLoopRows(db, 'loops', 'p1', 'goal-loop')).toBe(0)
  for (const table of PER_LOOP_TABLES) {
    expect(countLoopRows(db, table, 'p1', 'goal-loop'), table).toBe(0)
  }

  // The plan loop and all of its dependent rows survive untouched.
  expect(countLoopRows(db, 'loops', 'p1', 'plan-loop')).toBe(1)
  for (const table of PER_LOOP_TABLES) {
    expect(countLoopRows(db, table, 'p1', 'plan-loop'), table).toBe(1)
  }

  // The goal columns and the executor index no longer exist.
  expect(loopTableColumns(db, 'loops')).not.toContain('loop_kind')
  expect(loopTableColumns(db, 'loops')).not.toContain('executor_session_id')
  expect(loopTableColumns(db, 'loop_large_fields')).not.toContain('goal')
  expect(indexExists(db, 'idx_loops_executor_session')).toBe(false)

  db.close()
})

test('migration 150 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '149')

  insertLoopFixtures(db, 'p1', 'goal-loop', 'goal')
  insertLoopFixtures(db, 'p1', 'plan-loop', 'plan')

  applySingleMigration(db, '150')
  expect(() => applySingleMigration(db, '150')).not.toThrow()

  expect(countLoopRows(db, 'loops', 'p1', 'goal-loop')).toBe(0)
  expect(countLoopRows(db, 'loops', 'p1', 'plan-loop')).toBe(1)
  expect(loopTableColumns(db, 'loops')).not.toContain('loop_kind')
  expect(loopTableColumns(db, 'loops')).not.toContain('executor_session_id')
  expect(loopTableColumns(db, 'loop_large_fields')).not.toContain('goal')

  db.close()
})

test('migration 150 does not fail on a schema that already lacks the goal columns', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '134')

  expect(loopTableColumns(db, 'loops')).not.toContain('loop_kind')
  expect(loopTableColumns(db, 'loops')).not.toContain('executor_session_id')
  expect(loopTableColumns(db, 'loop_large_fields')).not.toContain('goal')

  expect(() => applySingleMigration(db, '150')).not.toThrow()

  db.close()
})

test('migration 151 drops feature_groups and group_features on a fully migrated database', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const names = tables.map((t) => t.name)
  expect(names).not.toContain('feature_groups')
  expect(names).not.toContain('group_features')

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('151') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 151 drops both group tables and their rows', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '150')

  db.prepare(`
    INSERT INTO feature_groups (project_id, group_id, title, status, max_concurrent, created_at, updated_at)
    VALUES ('p1', 'g-1', 'Group One', 'running', 3, 1, 1)
  `).run()
  db.prepare(`
    INSERT INTO group_features (project_id, group_id, feature_index, title, description, stage, attempts, created_at, updated_at)
    VALUES ('p1', 'g-1', 0, 'Feature A', 'a', 'pending', 0, 1, 1)
  `).run()

  applySingleMigration(db, '151')

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const names = tables.map((t) => t.name)
  expect(names).not.toContain('feature_groups')
  expect(names).not.toContain('group_features')

  db.close()
})

test('migration 151 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '150')

  applySingleMigration(db, '151')
  expect(() => applySingleMigration(db, '151')).not.toThrow()

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  expect(tables.map((t) => t.name)).not.toContain('feature_groups')

  db.close()
})

test('migration 152 adds nullable base_commit to loops and is idempotent', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const col = cols.find((c) => c.name === 'base_commit')
  expect(col).toBeDefined()
  // Nullable text so loops persisted before this column hydrate as "no base commit".
  expect(col!.notnull).toBe(0)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-base', 'running', 'sess-base', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare("SELECT base_commit FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-base'").get() as { base_commit: string | null }
  expect(row.base_commit).toBeNull()

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('152') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 152 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = openForgeDatabase(dbPath)
  db1.close()

  const db2 = openForgeDatabase(dbPath)
  const cols = db2.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'base_commit').length).toBe(1)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('152') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 152 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '151')

  applySingleMigration(db, '152')
  expect(() => applySingleMigration(db, '152')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'base_commit').length).toBe(1)

  db.close()
})

test('migration 155 adds nullable standby_session_id to loops and is idempotent', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const col = cols.find((c) => c.name === 'standby_session_id')
  expect(col).toBeDefined()
  // Nullable text so loops persisted before this column hydrate as "no standby".
  expect(col!.notnull).toBe(0)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-standby', 'running', 'sess-standby', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare("SELECT standby_session_id FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-standby'").get() as { standby_session_id: string | null }
  expect(row.standby_session_id).toBeNull()

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('155') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 155 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '154')

  applySingleMigration(db, '155')
  expect(() => applySingleMigration(db, '155')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'standby_session_id').length).toBe(1)

  db.close()
})

test('migration 153 creates goals and goal_chunks tables with indexes', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '153')

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const names = tables.map((t) => t.name)
  expect(names).toContain('goals')
  expect(names).toContain('goal_chunks')

  const goalCols = db.prepare('PRAGMA table_info(goals)').all() as Array<{ name: string; pk: number; notnull: number }>
  expect(goalCols.map((c) => c.name)).toEqual(expect.arrayContaining([
    'project_id', 'goal_id', 'title', 'objective', 'tasks', 'host_session_id', 'project_dir',
    'status', 'max_chunks', 'execution_model', 'auditor_model', 'execution_variant',
    'auditor_variant', 'sandbox_settings', 'max_iterations', 'error', 'created_at', 'updated_at',
    'completed_at',
  ]))
  expect(goalCols.find((c) => c.name === 'project_id')?.pk).toBe(1)
  expect(goalCols.find((c) => c.name === 'goal_id')?.pk).toBe(2)
  expect(goalCols.find((c) => c.name === 'tasks')?.notnull).toBe(1)

  const chunkCols = db.prepare('PRAGMA table_info(goal_chunks)').all() as Array<{ name: string; pk: number }>
  expect(chunkCols.map((c) => c.name)).toEqual(expect.arrayContaining([
    'project_id', 'goal_id', 'chunk_index', 'stage', 'title', 'planner_session_id',
    'planning_dir', 'base_commit', 'loop_name', 'branch', 'summary', 'created_at', 'updated_at',
  ]))
  expect(chunkCols.find((c) => c.name === 'chunk_index')?.pk).toBe(3)

  const draftIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_goals_one_draft'").get() as { sql: string } | null
  expect(draftIdx).not.toBeNull()
  expect(draftIdx!.sql).toContain('UNIQUE')
  expect(draftIdx!.sql).toContain("status = 'draft'")
  expect(indexExists(db, 'idx_goals_session')).toBe(true)
  expect(indexExists(db, 'idx_goal_chunks_loop')).toBe(true)
  expect(indexExists(db, 'idx_goal_chunks_planner')).toBe(true)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('153') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 153 rejects goal and chunk rows with an unknown status or stage', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '153')

  expect(() => {
    db.prepare(`
      INSERT INTO goals (project_id, goal_id, title, objective, host_session_id, status, max_chunks, created_at, updated_at)
      VALUES ('p1', 'g1', 't', 'o', 's', 'bogus', 1, 1, 1)
    `).run()
  }).toThrow(/CHECK constraint failed/)

  db.prepare(`
    INSERT INTO goals (project_id, goal_id, title, objective, host_session_id, status, max_chunks, created_at, updated_at)
    VALUES ('p1', 'g1', 't', 'o', 's', 'draft', 1, 1, 1)
  `).run()

  expect(() => {
    db.prepare(`
      INSERT INTO goal_chunks (project_id, goal_id, chunk_index, stage, created_at, updated_at)
      VALUES ('p1', 'g1', 0, 'bogus', 1, 1)
    `).run()
  }).toThrow(/CHECK constraint failed/)

  db.close()
})

test('migration 153 is idempotent on re-opened databases', () => {
  const dbPath = createTempDb()

  const db1 = new Database(dbPath)
  applyMigrationsThrough(db1, '153')
  db1.close()

  const db2 = new Database(dbPath)
  applyMigrationsThrough(db2, '153')
  const tables = db2.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const names = tables.map((t) => t.name)
  expect(names.filter((n) => n === 'goals').length).toBe(1)
  expect(names.filter((n) => n === 'goal_chunks').length).toBe(1)

  const count = db2.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('153') as { count: number }
  expect(count.count).toBe(1)

  db2.close()
})

test('migration 153 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '152')

  applySingleMigration(db, '153')
  expect(() => applySingleMigration(db, '153')).not.toThrow()

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
  const names = tables.map((t) => t.name)
  expect(names.filter((n) => n === 'goals').length).toBe(1)
  expect(names.filter((n) => n === 'goal_chunks').length).toBe(1)

  db.close()
})

test('migration 156 creates loop_handoffs with its indexes on fresh databases', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loop_handoffs)').all() as Array<{ name: string; notnull: number }>
  expect(cols.map((c) => c.name)).toEqual([
    'id', 'project_id', 'loop_name', 'session_id', 'role', 'phase',
    'section_index', 'iteration', 'payload', 'status', 'created_at', 'resolved_at',
  ])

  expect(indexExists(db, 'idx_loop_handoffs_pending')).toBe(true)
  expect(indexExists(db, 'idx_loop_handoffs_loop')).toBe(true)
  const pendingIdx = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loop_handoffs_pending'",
  ).get() as { sql: string }
  expect(pendingIdx.sql).toContain('UNIQUE')
  expect(pendingIdx.sql).toContain("status = 'pending'")

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-handoff', 'running', 'sess-handoff', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  db.prepare(`
    INSERT INTO loop_handoffs (project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at)
    VALUES ('proj-1', 'loop-handoff', 'sess-handoff', 'coder', 'coding', 0, 1, '{}', 'applied', 1)
  `).run()

  expect(() => {
    db.prepare(`
      INSERT INTO loop_handoffs (project_id, loop_name, session_id, role, phase, iteration, payload, status, created_at)
      VALUES ('proj-1', 'loop-handoff', 'sess-handoff', 'bogus', 'coding', 1, '{}', 'pending', 1)
    `).run()
  }).toThrow(/CHECK constraint failed/)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('156') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 156 applies to a database migrated through 155 and is idempotent', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '155')

  const tablesBefore = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='loop_handoffs'").all()
  expect(tablesBefore).toHaveLength(0)

  applySingleMigration(db, '156')
  applySingleMigration(db, '156')

  expect(indexExists(db, 'idx_loop_handoffs_pending')).toBe(true)
  expect(indexExists(db, 'idx_loop_handoffs_loop')).toBe(true)

  db.close()
})

test('migration 158 adds nullable code_graph reports to section_plans and loop_attempts', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  for (const table of ['section_plans', 'loop_attempts']) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>
    const col = cols.find((c) => c.name === 'code_graph')
    expect(col).toBeDefined()
    expect(col!.notnull).toBe(0)
  }

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('158') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 158 is a no-op when applied twice and skips a missing section_plans table', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '156')

  db.run('DROP TABLE section_plans')

  applySingleMigration(db, '158')
  expect(() => applySingleMigration(db, '158')).not.toThrow()

  const attemptCols = db.prepare('PRAGMA table_info(loop_attempts)').all() as Array<{ name: string }>
  expect(attemptCols.filter((c) => c.name === 'code_graph').length).toBe(1)
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='section_plans'").all()).toHaveLength(0)

  db.close()
})

test('migration 159 adds a nullable checkpoint_commit to section_plans', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(section_plans)').all() as Array<{ name: string; notnull: number }>
  const col = cols.find((c) => c.name === 'checkpoint_commit')
  expect(col).toBeDefined()
  expect(col!.notnull).toBe(0)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('159') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 159 is a no-op when applied twice and skips a missing section_plans table', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '158')

  applySingleMigration(db, '159')
  expect(() => applySingleMigration(db, '159')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(section_plans)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'checkpoint_commit').length).toBe(1)

  db.run('DROP TABLE section_plans')
  expect(() => applySingleMigration(db, '159')).not.toThrow()
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='section_plans'").all()).toHaveLength(0)

  db.close()
})

test('deleting a loop cascades its handoff rows away', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-cascade', 'running', 'sess-cascade', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  db.prepare(`
    INSERT INTO loop_handoffs (project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at)
    VALUES ('proj-1', 'loop-cascade', 'sess-cascade', 'coder', 'coding', 0, 1, '{}', 'applied', 1)
  `).run()

  db.prepare("DELETE FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-cascade'").run()

  const remaining = db.prepare(
    "SELECT COUNT(*) AS c FROM loop_handoffs WHERE project_id = 'proj-1' AND loop_name = 'loop-cascade'",
  ).get() as { c: number }
  expect(remaining.c).toBe(0)

  db.close()
})

test('migration 157 drops goals and goal_chunks on a fully migrated database', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('goals', 'goal_chunks')").all() as Array<{ name: string }>
  expect(tables).toHaveLength(0)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('157') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 157 drops both goal tables and their rows', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '156')

  db.prepare(`
    INSERT INTO goals (project_id, goal_id, title, objective, host_session_id, status, max_chunks, created_at, updated_at)
    VALUES ('p1', 'g1', 'title', 'objective', 'sess', 'draft', 1, 1, 1)
  `).run()
  db.prepare(`
    INSERT INTO goal_chunks (project_id, goal_id, chunk_index, stage, created_at, updated_at)
    VALUES ('p1', 'g1', 0, 'planning', 1, 1)
  `).run()

  applySingleMigration(db, '157')

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('goals', 'goal_chunks')").all() as Array<{ name: string }>
  expect(tables).toHaveLength(0)

  expect(() => applySingleMigration(db, '157')).not.toThrow()

  db.close()
})

test('migration 160 backfills section ids and chain edges on a database migrated through 159', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '159')

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-159', 'running', 'sess-159', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  for (const index of [0, 1, 2]) {
    db.prepare(`
      INSERT INTO section_plans (project_id, loop_name, section_index, title, content, created_at)
      VALUES ('proj-1', 'loop-159', ?, ?, ?, 1)
    `).run(index, `Section ${index + 1}`, `Content ${index + 1}`)
  }

  applySingleMigration(db, '160')

  const rows = db.prepare(`
    SELECT section_index, section_id FROM section_plans
    WHERE project_id = 'proj-1' AND loop_name = 'loop-159'
    ORDER BY section_index ASC
  `).all() as Array<{ section_index: number; section_id: string }>
  expect(rows).toEqual([
    { section_index: 0, section_id: 'section-1' },
    { section_index: 1, section_id: 'section-2' },
    { section_index: 2, section_id: 'section-3' },
  ])
  expect(indexExists(db, 'idx_section_plans_section_id')).toBe(true)

  const dependencies = db.prepare(`
    SELECT section_id, depends_on_section_id FROM section_dependencies
    WHERE project_id = 'proj-1' AND loop_name = 'loop-159'
    ORDER BY section_id ASC
  `).all() as Array<{ section_id: string; depends_on_section_id: string }>
  expect(dependencies).toEqual([
    { section_id: 'section-2', depends_on_section_id: 'section-1' },
    { section_id: 'section-3', depends_on_section_id: 'section-2' },
  ])

  applySingleMigration(db, '160')
  const count = db.prepare(`
    SELECT COUNT(*) AS c FROM section_dependencies WHERE project_id = 'proj-1' AND loop_name = 'loop-159'
  `).get() as { c: number }
  expect(count.c).toBe(2)

  db.close()
})

test('migration 160 skips a database without section_plans', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '159')

  db.run('DROP TABLE section_plans')
  applySingleMigration(db, '160')
  expect(() => applySingleMigration(db, '160')).not.toThrow()

  expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='section_dependencies'").all()).toHaveLength(0)

  db.close()
})

test('migration 163 rebuilds loops with start tracking columns and the interrupted status', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '162')

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, worktree_branch, project_dir, max_iterations, iteration, audit_count, error_count, phase, execution_model, auditor_model, model_failed, sandbox, sandbox_container, started_at, completed_at, termination_reason, completion_summary, workspace_id, host_session_id, current_section_index, total_sections, execution_variant, auditor_variant, auditor_fallback_index, sandbox_settings, base_commit, standby_session_id)
    VALUES ('proj-1', 'loop-running', 'running', 'sess-running', 1, '/tmp/wt', 'branch-1', '/tmp/proj', 7, 3, 2, 1, 'auditing', 'a/exec', 'a/audit', 0, 1, 'container-1', 100, NULL, NULL, NULL, 'ws-1', 'host-1', 1, 2, 'high', 'low', 2, '{"enabled":false}', 'abc123', 'sess-standby')
  `).run()
  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, worktree_branch, project_dir, max_iterations, iteration, audit_count, error_count, phase, execution_model, auditor_model, model_failed, sandbox, sandbox_container, started_at, completed_at, termination_reason, completion_summary, workspace_id, host_session_id, current_section_index, total_sections, execution_variant, auditor_variant, auditor_fallback_index, sandbox_settings, base_commit, standby_session_id)
    VALUES ('proj-1', 'loop-ended', 'completed', 'sess-ended', 0, '/tmp/wt', NULL, '/tmp/proj', 5, 4, 3, 0, 'coding', NULL, 'a/audit', 1, 0, NULL, 50, 60, 'completed', 'summary', NULL, NULL, 2, 2, NULL, 'low', 0, NULL, NULL, NULL)
  `).run()

  db.run('PRAGMA foreign_keys=OFF')
  applySingleMigration(db, '163')
  db.run('PRAGMA foreign_keys=ON')

  const running = db.prepare("SELECT * FROM loops WHERE loop_name = 'loop-running'").get() as Record<string, unknown>
  expect(running).toEqual({
    project_id: 'proj-1',
    loop_name: 'loop-running',
    status: 'running',
    current_session_id: 'sess-running',
    worktree: 1,
    worktree_dir: '/tmp/wt',
    worktree_branch: 'branch-1',
    project_dir: '/tmp/proj',
    max_iterations: 7,
    iteration: 3,
    audit_count: 2,
    error_count: 1,
    phase: 'auditing',
    execution_model: 'a/exec',
    auditor_model: 'a/audit',
    model_failed: 0,
    sandbox: 1,
    sandbox_container: 'container-1',
    started_at: 100,
    completed_at: null,
    termination_reason: null,
    completion_summary: null,
    workspace_id: 'ws-1',
    host_session_id: 'host-1',
    current_section_index: 1,
    total_sections: 2,
    execution_variant: 'high',
    auditor_variant: 'low',
    auditor_fallback_index: 2,
    sandbox_settings: '{"enabled":false}',
    base_commit: 'abc123',
    standby_session_id: 'sess-standby',
    execution_agent: null,
    auditor_agent: null,
    post_action_agent: null,
    post_action_model: null,
    post_action_variant: null,
    request_key: null,
    first_prompt_sent_at: null,
    start_owner: null,
  })

  const ended = db.prepare("SELECT * FROM loops WHERE loop_name = 'loop-ended'").get() as Record<string, unknown>
  expect(ended).toEqual({
    project_id: 'proj-1',
    loop_name: 'loop-ended',
    status: 'completed',
    current_session_id: 'sess-ended',
    worktree: 0,
    worktree_dir: '/tmp/wt',
    worktree_branch: null,
    project_dir: '/tmp/proj',
    max_iterations: 5,
    iteration: 4,
    audit_count: 3,
    error_count: 0,
    phase: 'coding',
    execution_model: null,
    auditor_model: 'a/audit',
    model_failed: 1,
    sandbox: 0,
    sandbox_container: null,
    started_at: 50,
    completed_at: 60,
    termination_reason: 'completed',
    completion_summary: 'summary',
    workspace_id: null,
    host_session_id: null,
    current_section_index: 2,
    total_sections: 2,
    execution_variant: null,
    auditor_variant: 'low',
    auditor_fallback_index: 0,
    sandbox_settings: null,
    base_commit: null,
    standby_session_id: null,
    execution_agent: null,
    auditor_agent: null,
    post_action_agent: null,
    post_action_model: null,
    post_action_variant: null,
    request_key: null,
    first_prompt_sent_at: null,
    start_owner: null,
  })

  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(schema.sql).toContain("status IN ('running','paused','completed','cancelled','errored','stalled','interrupted')")
  expect(schema.sql).toContain("phase IN ('coding','auditing','post_action')")

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-interrupted', 'interrupted', 'sess-interrupted', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const interrupted = db.prepare("SELECT status FROM loops WHERE loop_name = 'loop-interrupted'").get() as { status: string }
  expect(interrupted.status).toBe('interrupted')

  const insertWithKey = db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, request_key)
    VALUES ('proj-1', ?, 'running', ?, 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1, ?)
  `)
  insertWithKey.run('loop-key-1', 'sess-key-1', 'req-dup')
  expect(() => insertWithKey.run('loop-key-2', 'sess-key-2', 'req-dup')).toThrow(/UNIQUE constraint failed/)

  const insertWithoutKey = db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', ?, 'completed', ?, 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `)
  for (const suffix of ['a', 'b', 'c']) {
    insertWithoutKey.run(`loop-null-key-${suffix}`, `sess-null-key-${suffix}`)
  }
  const nullKeyCount = db.prepare('SELECT COUNT(*) AS count FROM loops WHERE request_key IS NULL').get() as { count: number }
  expect(nullKeyCount.count).toBe(6)

  expect(indexExists(db, 'idx_loops_status')).toBe(true)
  expect(indexExists(db, 'idx_loops_completed_at')).toBe(true)
  expect(indexExists(db, 'idx_loops_project_name')).toBe(true)
  const sessionIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_session'").get() as { sql: string } | null
  expect(sessionIdx!.sql).toContain("status = 'running'")
  const requestKeyIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_loops_request_key'").get() as { sql: string } | null
  expect(requestKeyIdx!.sql).toContain('request_key IS NOT NULL')

  db.close()
})

test('migration 163 is idempotent', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '162')

  db.run('PRAGMA foreign_keys=OFF')
  applySingleMigration(db, '163')
  expect(() => applySingleMigration(db, '163')).not.toThrow()
  db.run('PRAGMA foreign_keys=ON')

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  for (const name of ['request_key', 'first_prompt_sent_at', 'start_owner']) {
    expect(cols.filter((c) => c.name === name).length).toBe(1)
  }
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='loops'").get() as { sql: string }
  expect(schema.sql).toContain("'interrupted'")

  db.close()
})

test('migration 164 creates team_board_entries with key and age indexes', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '163')
  applySingleMigration(db, '164')

  const cols = loopTableColumns(db, 'team_board_entries')
  expect(cols).toEqual([
    'team_id',
    'id',
    'at',
    'session_id',
    'author_label',
    'kind',
    'text',
    'details',
    'entry_key',
    'files',
  ])
  const pkInfo = db.prepare('PRAGMA table_info(team_board_entries)').all() as Array<{ name: string; pk: number }>
  expect(pkInfo.find((c) => c.name === 'team_id')?.pk).toBe(1)
  expect(pkInfo.find((c) => c.name === 'id')?.pk).toBe(2)

  expect(indexExists(db, 'idx_team_board_entries_team_key')).toBe(true)
  expect(indexExists(db, 'idx_team_board_entries_team_at')).toBe(true)
  const keyIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_team_board_entries_team_key'").get() as { sql: string }
  expect(keyIdx.sql).toContain('entry_key IS NOT NULL')

  const insert = db.prepare(`
    INSERT INTO team_board_entries (
      team_id, id, at, session_id, author_label, kind, text, details, entry_key, files
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  insert.run('team-1', 1, 10, 'sess-1', 'coder', 'message', 'hello', null, 'key-1', '["src/a.ts"]')
  expect(() =>
    insert.run('team-1', 2, 11, 'sess-1', null, 'message', 'dup', null, 'key-1', null),
  ).toThrow(/UNIQUE constraint failed/)
  expect(() =>
    insert.run('team-1', 1, 12, 'sess-1', null, 'message', 'dup-id', null, null, null),
  ).toThrow(/UNIQUE constraint failed/)
  insert.run('team-1', 2, 11, 'sess-1', null, 'message', 'null-key-1', null, null, null)
  insert.run('team-1', 3, 12, 'sess-1', null, 'message', 'null-key-2', null, null, null)
  insert.run('team-2', 1, 10, 'sess-2', null, 'message', 'other-team', null, 'key-1', null)

  const count = db.prepare('SELECT COUNT(*) AS count FROM team_board_entries').get() as { count: number }
  expect(count.count).toBe(4)

  db.close()
})

test('migration 164 is idempotent', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '163')

  applySingleMigration(db, '164')
  expect(() => applySingleMigration(db, '164')).not.toThrow()

  const cols = loopTableColumns(db, 'team_board_entries')
  for (const name of ['team_id', 'id', 'entry_key', 'files']) {
    expect(cols.filter((c) => c === name).length).toBe(1)
  }
  expect(indexExists(db, 'idx_team_board_entries_team_key')).toBe(true)
  expect(indexExists(db, 'idx_team_board_entries_team_at')).toBe(true)

  db.close()
})

test('deleting a loop cascades its section_dependencies rows away', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-deps', 'running', 'sess-deps', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  db.prepare(`
    INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, created_at)
    VALUES ('proj-1', 'loop-deps', 0, 'section-1', 'S1', 'c1', 1)
  `).run()
  db.prepare(`
    INSERT INTO section_plans (project_id, loop_name, section_index, section_id, title, content, created_at)
    VALUES ('proj-1', 'loop-deps', 1, 'section-2', 'S2', 'c2', 1)
  `).run()
  db.prepare(`
    INSERT INTO section_dependencies (project_id, loop_name, section_id, depends_on_section_id)
    VALUES ('proj-1', 'loop-deps', 'section-2', 'section-1')
  `).run()

  db.prepare("DELETE FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-deps'").run()

  const remaining = db.prepare(
    "SELECT COUNT(*) AS c FROM section_dependencies WHERE project_id = 'proj-1' AND loop_name = 'loop-deps'",
  ).get() as { c: number }
  expect(remaining.c).toBe(0)

  db.close()
})

test('migration 161 adds nullable agent and post-action override columns to loops', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  for (const name of ['execution_agent', 'auditor_agent', 'post_action_agent', 'post_action_model', 'post_action_variant']) {
    const col = cols.find((c) => c.name === name)
    expect(col, name).toBeDefined()
    expect(col!.notnull, name).toBe(0)
  }

  db.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-agents', 'running', 'sess-agents', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  const row = db.prepare(
    "SELECT execution_agent, auditor_agent, post_action_agent, post_action_model, post_action_variant FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-agents'",
  ).get() as Record<string, string | null>
  expect(row).toEqual({
    execution_agent: null,
    auditor_agent: null,
    post_action_agent: null,
    post_action_model: null,
    post_action_variant: null,
  })

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('161') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 161 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '160')

  applySingleMigration(db, '161')
  expect(() => applySingleMigration(db, '161')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  for (const name of ['execution_agent', 'auditor_agent', 'post_action_agent', 'post_action_model', 'post_action_variant']) {
    expect(cols.filter((c) => c.name === name).length, name).toBe(1)
  }

  db.close()
})

test('migration 162 accepts paused loops while keeping loop and child rows', () => {
  const dbPath = createTempDb()
  const before = new Database(dbPath)
  applyMigrationsThrough(before, '161')

  before.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, worktree_branch, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at, current_section_index, total_sections, standby_session_id, execution_agent)
    VALUES ('proj-1', 'loop-paused', 'running', 'sess-1', 0, '/tmp/wt', 'forge/loop-paused', '/tmp/proj', 5, 2, 1, 0, 'coding', 1, 0, 0, 'sess-standby', 'code-loop')
  `).run()
  before.prepare(`
    INSERT INTO loop_large_fields (project_id, loop_name, last_audit_result)
    VALUES ('proj-1', 'loop-paused', 'audit result')
  `).run()
  before.prepare(`
    INSERT INTO section_plans (project_id, loop_name, section_index, title, content, created_at)
    VALUES ('proj-1', 'loop-paused', 0, 'Section 1', 'section content', 1)
  `).run()
  before.prepare(`
    INSERT INTO loop_transitions (project_id, loop_name, event_type, transition_kind, from_phase, to_phase, created_at)
    VALUES ('proj-1', 'loop-paused', 'phase', 'automatic', 'coding', 'auditing', 1)
  `).run()
  before.prepare(`
    INSERT INTO loop_handoffs (project_id, loop_name, session_id, role, phase, iteration, payload, status, created_at)
    VALUES ('proj-1', 'loop-paused', 'sess-1', 'coder', 'coding', 1, '{}', 'pending', 1)
  `).run()
  before.close()

  const db = openForgeDatabase(dbPath)

  const loop = db.prepare(
    "SELECT status, current_session_id, worktree_dir, standby_session_id, execution_agent FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-paused'",
  ).get() as Record<string, string | number | null>
  expect(loop).toEqual({
    status: 'running',
    current_session_id: 'sess-1',
    worktree_dir: '/tmp/wt',
    standby_session_id: 'sess-standby',
    execution_agent: 'code-loop',
  })

  expect(db.prepare("SELECT last_audit_result FROM loop_large_fields WHERE loop_name = 'loop-paused'").get())
    .toEqual({ last_audit_result: 'audit result' })
  expect(db.prepare("SELECT content FROM section_plans WHERE loop_name = 'loop-paused'").get())
    .toEqual({ content: 'section content' })
  expect(db.prepare("SELECT to_phase FROM loop_transitions WHERE loop_name = 'loop-paused'").get())
    .toEqual({ to_phase: 'auditing' })
  expect(db.prepare("SELECT role FROM loop_handoffs WHERE loop_name = 'loop-paused'").get())
    .toEqual({ role: 'coder' })

  expect(() => {
    db.prepare("UPDATE loops SET status = 'paused' WHERE project_id = 'proj-1' AND loop_name = 'loop-paused'").run()
  }).not.toThrow()
  expect(db.prepare("SELECT status FROM loops WHERE loop_name = 'loop-paused'").get()).toEqual({ status: 'paused' })

  for (const name of ['idx_loops_status', 'idx_loops_session', 'idx_loops_completed_at', 'idx_loops_project_name']) {
    expect(indexExists(db, name), name).toBe(true)
  }

  db.close()
})

test('migration 165 adds nullable auditor_fallback_models to loops', () => {
  const dbPath = createTempDb()
  const before = new Database(dbPath)
  applyMigrationsThrough(before, '164')
  before.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-fallback', 'running', 'sess-fallback', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  before.close()

  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const col = cols.find((c) => c.name === 'auditor_fallback_models')
  expect(col).toBeDefined()
  expect(col!.notnull).toBe(0)

  const row = db.prepare(
    "SELECT auditor_fallback_models FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-fallback'",
  ).get() as { auditor_fallback_models: string | null }
  expect(row).toEqual({ auditor_fallback_models: null })

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('165') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 165 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '164')

  applySingleMigration(db, '165')
  expect(() => applySingleMigration(db, '165')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'auditor_fallback_models').length).toBe(1)

  db.close()
})

test('migration 168 adds execution fallback columns to loops', () => {
  const dbPath = createTempDb()
  const before = new Database(dbPath)
  applyMigrationsThrough(before, '167')
  before.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-exec-fallback', 'running', 'sess-exec-fallback', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  before.close()

  const db = openForgeDatabase(dbPath)

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string; notnull: number }>
  const modelsCol = cols.find((c) => c.name === 'execution_fallback_models')
  expect(modelsCol).toBeDefined()
  expect(modelsCol!.notnull).toBe(0)
  const indexCol = cols.find((c) => c.name === 'execution_fallback_index')
  expect(indexCol).toBeDefined()
  expect(indexCol!.notnull).toBe(1)

  const row = db.prepare(
    "SELECT execution_fallback_models, execution_fallback_index FROM loops WHERE project_id = 'proj-1' AND loop_name = 'loop-exec-fallback'",
  ).get() as { execution_fallback_models: string | null; execution_fallback_index: number }
  expect(row).toEqual({ execution_fallback_models: null, execution_fallback_index: 0 })

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('168') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 168 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '167')

  applySingleMigration(db, '168')
  expect(() => applySingleMigration(db, '168')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loops)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'execution_fallback_models').length).toBe(1)
  expect(cols.filter((c) => c.name === 'execution_fallback_index').length).toBe(1)

  db.close()
})

test('migration 166 creates the loop_checks table and lookup index', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='loop_checks'").all()
  expect(tables.length).toBe(1)

  const cols = loopTableColumns(db, 'loop_checks')
  for (const name of [
    'id',
    'project_id',
    'loop_name',
    'session_id',
    'section_index',
    'command',
    'cwd',
    'exit_code',
    'duration_ms',
    'state_before',
    'state_after',
    'report_path',
    'created_at',
  ]) {
    expect(cols, name).toContain(name)
  }

  expect(indexExists(db, 'idx_loop_checks_lookup')).toBe(true)
  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('166') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 166 is a no-op when applied twice', () => {
  const dbPath = createTempDb()
  const db = new Database(dbPath)
  applyMigrationsThrough(db, '165')

  applySingleMigration(db, '166')
  expect(() => applySingleMigration(db, '166')).not.toThrow()

  const cols = db.prepare('PRAGMA table_info(loop_checks)').all() as Array<{ name: string }>
  expect(cols.filter((c) => c.name === 'id').length).toBe(1)

  db.close()
})

test('migration 167 rebuilds loop_session_usage with the lead role', () => {
  const dbPath = createTempDb()
  const before = new Database(dbPath)
  applyMigrationsThrough(before, '166')
  before.prepare(`
    INSERT INTO loops (project_id, loop_name, status, current_session_id, worktree, worktree_dir, project_dir, max_iterations, iteration, audit_count, error_count, phase, started_at)
    VALUES ('proj-1', 'loop-usage', 'running', 'sess-usage', 0, '/tmp/wt', '/tmp/proj', 5, 0, 0, 0, 'coding', 1)
  `).run()
  before.prepare(`
    INSERT INTO loop_session_usage (project_id, loop_name, session_id, role, model, cost, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, message_count, captured_at)
    VALUES ('proj-1', 'loop-usage', 'sess-usage', 'code', 'model-a', 0.5, 100, 50, 10, 5, 2, 3, 1234)
  `).run()
  before.close()

  const db = openForgeDatabase(dbPath)

  const preserved = db.prepare(
    "SELECT project_id, loop_name, session_id, role, model, cost, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, message_count, captured_at FROM loop_session_usage WHERE session_id = 'sess-usage'",
  ).get() as Record<string, unknown>
  expect(preserved).toEqual({
    project_id: 'proj-1',
    loop_name: 'loop-usage',
    session_id: 'sess-usage',
    role: 'code',
    model: 'model-a',
    cost: 0.5,
    input_tokens: 100,
    output_tokens: 50,
    reasoning_tokens: 10,
    cache_read_tokens: 5,
    cache_write_tokens: 2,
    message_count: 3,
    captured_at: 1234,
  })

  expect(() => {
    db.prepare(`
      INSERT INTO loop_session_usage (project_id, loop_name, session_id, role, model, captured_at)
      VALUES ('proj-1', 'loop-usage', 'sess-lead', 'lead', 'model-b', 1235)
    `).run()
  }).not.toThrow()
  expect(db.prepare("SELECT role FROM loop_session_usage WHERE session_id = 'sess-lead'").get()).toEqual({ role: 'lead' })

  expect(() => {
    db.prepare(`
      INSERT INTO loop_session_usage (project_id, loop_name, session_id, role, model, captured_at)
      VALUES ('proj-1', 'loop-usage', 'sess-bad', 'invalid', 'model-c', 1236)
    `).run()
  }).toThrow()

  expect(indexExists(db, 'idx_loop_session_usage_project_loop')).toBe(true)

  const count = db.prepare('SELECT COUNT(*) as count FROM migrations WHERE id = ?').get('167') as { count: number }
  expect(count.count).toBe(1)

  db.close()
})

test('migration 162 is a no-op on a paused-capable schema', () => {
  const dbPath = createTempDb()
  const db = openForgeDatabase(dbPath)

  expect(() => applySingleMigration(db, '162')).not.toThrow()

  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='loops'").all() as Array<{ name: string }>
  expect(indexes.filter((i) => i.name === 'idx_loops_session').length).toBe(1)

  db.close()
})
