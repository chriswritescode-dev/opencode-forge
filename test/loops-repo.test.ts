import { describe, test, expect, beforeEach, afterEach } from 'vitest'
import type { Database } from 'bun:sqlite'
import { createLoopsRepo, type LoopRow, type LoopLargeFields } from '../src/storage/repos/loops-repo'
import { loopRowToState, loopStateToRow } from '../src/loop/state'
import type { LoopHandoffWriteInputFor } from '../src/loop/handoff'
import { createTestDb, type TestDb } from './helpers/test-db'

describe('LoopsRepo', () => {
  let db: Database
  let repo: ReturnType<typeof createLoopsRepo>
  let testDb: TestDb

  beforeEach(() => {
    testDb = createTestDb()
    db = testDb.db
    repo = createLoopsRepo(db)
  })

  afterEach(() => {
    testDb.cleanup()
  })

  const testRow: LoopRow = {
    projectId: 'test-project',
    loopName: 'test-loop',
    status: 'running',
    currentSessionId: 'session-1',
    worktree: false,
    worktreeDir: '/tmp/test',
    worktreeBranch: null,
    projectDir: '/tmp/test',
    maxIterations: 10,
    iteration: 1,
    auditCount: 0,
    errorCount: 0,
    phase: 'coding',
    executionModel: null,
    auditorModel: null,
    modelFailed: false,
    sandbox: false,
    sandboxContainer: null,
    startedAt: Date.now(),
    completedAt: null,
    terminationReason: null,
    completionSummary: null,
    workspaceId: null,
    hostSessionId: null,
    currentSectionIndex: 0,
    totalSections: 0,
    executionVariant: null,
    auditorVariant: null,
    baseCommit: null,
    standbySessionId: null,
    requestKey: null,
    firstPromptSentAt: null,
    startOwner: null,
  }

  const testLarge: LoopLargeFields = {
    lastAuditResult: null,
  }

  describe('insert + get roundtrip', () => {
    test('should insert and retrieve a loop row', () => {
      repo.insert(testRow, testLarge)
      
      const retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved).toBeTruthy()
      expect(retrieved!.loopName).toBe(testRow.loopName)
      expect(retrieved!.status).toBe('running')
      expect(retrieved!.iteration).toBe(1)
      
      const large = repo.getLarge(testRow.projectId, testRow.loopName)
      expect(large).toBeTruthy()
      expect(large!.lastAuditResult).toBeNull()
    })

    test('should error on second insert (conflict)', () => {
      repo.insert(testRow, testLarge)
      
      const updated: LoopRow = {
        ...testRow,
        iteration: 5,
        errorCount: 3,
      }
      expect(() => {
        repo.insert(updated, { lastAuditResult: null })
      }).toThrow() // Insert throws due to conflict
      
      // Original row is unchanged
      const retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.iteration).toBe(1) // Still original value
      expect(retrieved!.errorCount).toBe(0)
    })

    test('should round-trip a row with phase=post_action', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'post-action-loop',
        currentSessionId: 'session-post-action',
        phase: 'post_action',
      }
      repo.insert(row, testLarge)

      const retrieved = repo.get(row.projectId, row.loopName)
      expect(retrieved).toBeTruthy()
      expect(retrieved!.phase).toBe('post_action')
      expect(retrieved!.loopName).toBe('post-action-loop')
    })
  })

  describe('insert atomicity', () => {
    beforeEach(() => {
      db.run("CREATE TRIGGER fail_large_fields BEFORE INSERT ON loop_large_fields WHEN NEW.last_audit_result = '__TXN_FAIL_SENTINEL__' BEGIN SELECT RAISE(ABORT, 'forced failure'); END")
      repo = createLoopsRepo(db)
    })

    test('rolls back the loops row when the large-field write fails', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'txn-fail',
        currentSessionId: 'txn-fail-session',
      }
      const large: LoopLargeFields = {
        lastAuditResult: '__TXN_FAIL_SENTINEL__',
      }

      expect(() => repo.insert(row, large)).toThrow()

      expect(repo.get(row.projectId, row.loopName)).toBeNull()
      expect(repo.getLarge(row.projectId, row.loopName)).toBeNull()
    })

    test('commit succeeds atomically when both writes are valid', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'txn-ok',
        currentSessionId: 'txn-ok-session',
      }
      const large: LoopLargeFields = {
        lastAuditResult: 'audit all clear',
      }

      expect(repo.insert(row, large)).toBe(true)
      const retrieved = repo.get(row.projectId, row.loopName)
      expect(retrieved).not.toBeNull()
      const largeRetrieved = repo.getLarge(row.projectId, row.loopName)
      expect(largeRetrieved).not.toBeNull()
      expect(largeRetrieved!.lastAuditResult).toBe('audit all clear')
    })
  })

  describe('getBySessionId', () => {
    test('should find loop by session ID', () => {
      repo.insert(testRow, testLarge)
      
      const found = repo.getBySessionId(testRow.projectId, testRow.currentSessionId)
      expect(found).toBeTruthy()
      expect(found!.loopName).toBe(testRow.loopName)
    })

    test('should return null for non-existent session', () => {
      const found = repo.getBySessionId(testRow.projectId, 'non-existent')
      expect(found).toBeNull()
    })

    test('should resolve a reused session ID to the running loop', () => {
      repo.insert(testRow, testLarge)
      repo.terminate(testRow.projectId, testRow.loopName, {
        status: 'completed',
        reason: 'done',
        completedAt: Date.now(),
      })
      const running: LoopRow = {
        ...testRow,
        loopName: 'running-loop',
      }
      repo.insert(running, testLarge)

      expect(repo.getBySessionId(testRow.projectId, testRow.currentSessionId)?.loopName).toBe('running-loop')
    })

    test('should enforce unique session ID constraint', () => {
      repo.insert(testRow, testLarge)
      
      const duplicate: LoopRow = {
        ...testRow,
        loopName: 'another-loop',
        currentSessionId: testRow.currentSessionId,
      }
      
      expect(() => {
        repo.insert(duplicate, testLarge)
      }).toThrow(/UNIQUE constraint failed/)
    })
  })

  describe('listByStatus', () => {
    test('should filter by status', () => {
      const running1: LoopRow = { ...testRow, loopName: 'running-1', status: 'running', currentSessionId: 'session-running-1' }
      const running2: LoopRow = { ...testRow, loopName: 'running-2', status: 'running', currentSessionId: 'session-running-2' }
      const completed: LoopRow = { ...testRow, loopName: 'completed-1', status: 'completed', completedAt: Date.now(), currentSessionId: 'session-completed-1' }
      
      repo.insert(running1, testLarge)
      repo.insert(running2, testLarge)
      repo.insert(completed, testLarge)
      
      const running = repo.listByStatus(testRow.projectId, ['running'])
      expect(running).toHaveLength(2)
      expect(running.map(r => r.loopName)).toContain('running-1')
      expect(running.map(r => r.loopName)).toContain('running-2')
      
      const completedList = repo.listByStatus(testRow.projectId, ['completed'])
      expect(completedList).toHaveLength(1)
      expect(completedList[0].loopName).toBe('completed-1')
    })

    test('should return empty array for no matches', () => {
      const running = repo.listByStatus(testRow.projectId, ['running'])
      expect(running).toHaveLength(0)
    })
  })

  describe('listSidebarRows', () => {
    const insertTransition = (loopName: string, eventType: string, toPhase: string | null, createdAt: number) => {
      db.run(
        `INSERT INTO loop_transitions (project_id, loop_name, event_type, transition_kind, from_phase, to_phase, iteration, created_at)
         VALUES (?, ?, ?, 'phase', 'coding', ?, 1, ?)`,
        [testRow.projectId, loopName, eventType, toPhase, createdAt],
      )
    }

    const insertLoop = (loopName: string, status: LoopRow['status'], startedAt: number, projectId = testRow.projectId) => {
      repo.insert(
        {
          ...testRow,
          projectId,
          loopName,
          status,
          currentSessionId: `session-${projectId}-${loopName}`,
          startedAt,
          completedAt: status === 'running' ? null : startedAt + 1,
        },
        testLarge,
      )
    }

    test('returns running loops first, then the most recent terminal loops, up to the limit', () => {
      insertLoop('running-old', 'running', 100)
      insertLoop('running-new', 'running', 200)
      for (let i = 1; i <= 7; i++) {
        insertLoop(`terminal-${i}`, 'completed', i * 1000)
      }

      const rows = repo.listSidebarRows(testRow.projectId, 3)

      expect(rows.map((row) => row.loopName)).toEqual(['running-new', 'running-old', 'terminal-7'])
    })

    test('caps running loops at the limit', () => {
      for (let i = 1; i <= 4; i++) {
        insertLoop(`running-${i}`, 'running', i * 10)
      }

      const rows = repo.listSidebarRows(testRow.projectId, 3)

      expect(rows.map((row) => row.loopName)).toEqual(['running-4', 'running-3', 'running-2'])
    })

    test('projects only the sidebar columns', () => {
      insertLoop('running-1', 'running', 100)
      insertLoop('terminal-1', 'completed', 50)

      const rows = repo.listSidebarRows(testRow.projectId, 5)

      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual([
          'currentSectionIndex', 'iteration', 'loopName', 'maxIterations', 'phase', 'phaseStartedAt', 'startedAt', 'status', 'totalSections',
        ])
      }
    })

    test('phaseStartedAt is the latest phase change of the current run, else startedAt', () => {
      insertLoop('fresh', 'running', 1000)
      insertLoop('advanced', 'running', 1000)
      insertTransition('advanced', 'audit-clear', 'auditing', 900)
      insertTransition('advanced', 'coding-idle-complete', 'auditing', 4000)
      insertTransition('advanced', 'restart', 'coding', 6000)
      insertTransition('advanced', 'shutdown', null, 7000)

      const rows = repo.listSidebarRows(testRow.projectId, 5)
      const byName = Object.fromEntries(rows.map((row) => [row.loopName, row.phaseStartedAt]))

      expect(byName).toEqual({ fresh: 1000, advanced: 4000 })
    })

    test('scopes rows to the requested project', () => {
      insertLoop('this-project-running', 'running', 100)
      insertLoop('other-project-running', 'running', 500, 'other-project')

      const rows = repo.listSidebarRows(testRow.projectId, 5)

      expect(rows.map((row) => row.loopName)).toEqual(['this-project-running'])
    })
  })

  describe('atomic increment methods', () => {
    test('incrementError should atomically increment error count', async () => {
      repo.insert(testRow, testLarge)
      
      // Simulate concurrent increments
      const increments = Array.from({ length: 10 }, () =>
        repo.incrementError(testRow.projectId, testRow.loopName)
      )
      
      await Promise.all(increments.map(async (fn) => fn))
      
      // All increments should succeed sequentially
      const final = repo.get(testRow.projectId, testRow.loopName)
      expect(final!.errorCount).toBe(10)
    })

    test('resetError should reset error count and model_failed', () => {
      const errorRow: LoopRow = { ...testRow, errorCount: 5, modelFailed: true }
      repo.insert(errorRow, testLarge)
      
      repo.resetError(testRow.projectId, testRow.loopName)
      
      const final = repo.get(testRow.projectId, testRow.loopName)
      expect(final!.errorCount).toBe(0)
      expect(final!.modelFailed).toBe(false)
    })
  })

  describe('transition: insert → updatePhase → terminate', () => {
    test('should support full lifecycle transitions', () => {
      // Insert running loop
      repo.insert(testRow, testLarge)
      
      // Update phase
      repo.updatePhase(testRow.projectId, testRow.loopName, 'auditing')
      let retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.phase).toBe('auditing')
      
      // Update iteration
      repo.updateIteration(testRow.projectId, testRow.loopName, 5)
      retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.iteration).toBe(5)
      
      // Terminate
      const now = Date.now()
      repo.terminate(testRow.projectId, testRow.loopName, {
        status: 'completed',
        reason: 'completed',
        completedAt: now,
        summary: 'Done!',
      })
      
      retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.status).toBe('completed')
      expect(retrieved!.completedAt).toBe(now)
      expect(retrieved!.terminationReason).toBe('completed')
      expect(retrieved!.completionSummary).toBe('Done!')
    })
  })

  describe('findPartial', () => {
    beforeEach(() => {
      const loops: LoopRow[] = [
        { ...testRow, loopName: 'feature-auth', worktreeBranch: 'feature/auth', currentSessionId: 'session-1' },
        { ...testRow, loopName: 'feature-login', worktreeBranch: 'feature/login', currentSessionId: 'session-2' },
        { ...testRow, loopName: 'bugfix-header', worktreeBranch: 'bugfix/header', currentSessionId: 'session-3' },
        { ...testRow, loopName: 'test-utils', worktreeBranch: null, currentSessionId: 'session-4' },
      ]
      loops.forEach((loop) => repo.insert(loop, testLarge))
    })

    test('should find exact match', () => {
      const result = repo.findPartial(testRow.projectId, 'feature-auth')
      expect(result.match).toBeTruthy()
      expect(result.match!.loopName).toBe('feature-auth')
      expect(result.candidates).toHaveLength(0)
    })

    test('should find substring match', () => {
      const result = repo.findPartial(testRow.projectId, 'feature')
      expect(result.match).toBeNull()
      expect(result.candidates).toHaveLength(2)
      expect(result.candidates.map(c => c.loopName)).toContain('feature-auth')
      expect(result.candidates.map(c => c.loopName)).toContain('feature-login')
    })

    test('should return empty for no match', () => {
      const result = repo.findPartial(testRow.projectId, 'nonexistent')
      expect(result.match).toBeNull()
      expect(result.candidates).toHaveLength(0)
    })

    test('should handle ambiguous partial match', () => {
      const result = repo.findPartial(testRow.projectId, 'feat')
      expect(result.match).toBeNull()
      expect(result.candidates).toHaveLength(2)
    })
  })

  describe('delete', () => {
    test('should delete loop and large fields', () => {
      repo.insert(testRow, testLarge)
      
      repo.delete(testRow.projectId, testRow.loopName)
      
      expect(repo.get(testRow.projectId, testRow.loopName)).toBeNull()
      expect(repo.getLarge(testRow.projectId, testRow.loopName)).toBeNull()
    })

    test('delete non-existent should not throw', () => {
      expect(() => {
        repo.delete(testRow.projectId, 'nonexistent')
      }).not.toThrow()
    })
  })

  describe('setCurrentSessionId', () => {
    test('should update session ID', () => {
      repo.insert(testRow, testLarge)
      
      repo.setCurrentSessionId(testRow.projectId, testRow.loopName, 'new-session')
      
      const retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.currentSessionId).toBe('new-session')
      
      const bySession = repo.getBySessionId(testRow.projectId, 'new-session')
      expect(bySession!.loopName).toBe(testRow.loopName)
    })
  })

  describe('auditorFallbackIndex', () => {
    test('a freshly inserted row reads back auditorFallbackIndex === 0', () => {
      repo.insert(testRow, testLarge)
      const retrieved = repo.get(testRow.projectId, testRow.loopName)
      expect(retrieved!.auditorFallbackIndex).toBe(0)
    })

    test('advance persists via CAS and a second stale call returns null', () => {
      repo.insert(testRow, testLarge)

      // First advance wins: 0 -> 1 and persists.
      const first = repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(first).toBe(1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)

      // A second call still expecting fromIndex 0 must not match (value is now 1).
      const second = repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 2)
      expect(second).toBeNull()
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)

      // Advancing from the current value works.
      const third = repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 1, 2)
      expect(third).toBe(2)
    })

    test('advance against a non-running row returns null', () => {
      const row: LoopRow = { ...testRow, status: 'completed', completedAt: Date.now() }
      repo.insert(row, testLarge)

      const result = repo.advanceAuditorFallbackIndex(row.projectId, row.loopName, 0, 1)
      expect(result).toBeNull()
      expect(repo.get(row.projectId, row.loopName)!.auditorFallbackIndex).toBe(0)
    })

    test('advance against a missing row returns null', () => {
      const result = repo.advanceAuditorFallbackIndex(testRow.projectId, 'no-such-loop', 0, 1)
      expect(result).toBeNull()
    })

    test('restart resets auditor_fallback_index to 0', () => {
      repo.insert(testRow, testLarge)
      repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)

      repo.restart(testRow.projectId, testRow.loopName, {
        sessionId: 'restart-session',
        phase: 'coding',
        iteration: 0,
        auditCount: 0,
        sandbox: false,
        sandboxContainer: null,
        workspaceId: null,
        auditorModel: null,
        currentSectionIndex: 0,
        totalSections: 0,
        startedAt: Date.now(),
        startOwner: 'test-owner',
      })

      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(0)
    })

    test('reset returns the index to 0 and reports a change', () => {
      repo.insert(testRow, testLarge)
      repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)

      const changed = repo.resetAuditorFallbackIndex(testRow.projectId, testRow.loopName)
      expect(changed).toBe(true)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(0)
    })

    test('reset is a no-op when the index is already 0', () => {
      repo.insert(testRow, testLarge)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(0)

      const changed = repo.resetAuditorFallbackIndex(testRow.projectId, testRow.loopName)
      expect(changed).toBe(false)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(0)
    })

    test('reset does not touch a non-running row', () => {
      repo.insert(testRow, testLarge)
      repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)
      // Flip the row to non-running after the index was advanced while running.
      repo.setStatus(testRow.projectId, testRow.loopName, 'completed')

      const changed = repo.resetAuditorFallbackIndex(testRow.projectId, testRow.loopName)
      expect(changed).toBe(false)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)
    })
  })

  describe('executionFallbackIndex and executionFallbackModels', () => {
    const restartOpts = (overrides: Partial<Parameters<typeof repo.restart>[2]> = {}) => ({
      sessionId: 'restart-session',
      phase: 'coding' as const,
      iteration: 0,
      auditCount: 0,
      sandbox: false,
      sandboxContainer: null,
      workspaceId: null,
      auditorModel: null,
      currentSectionIndex: 0,
      totalSections: 0,
      startedAt: Date.now(),
      startOwner: 'test-owner',
      ...overrides,
    })

    test('a freshly inserted row defaults to index 0 and no execution fallback models', () => {
      repo.insert(testRow, testLarge)
      const retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.executionFallbackIndex).toBe(0)
      expect(retrieved.executionFallbackModels).toBeNull()
    })

    test('round-trips execution fallback models and index through storage and state mapping', () => {
      const models = ['prov/a', { model: 'prov/b', variant: 'high' }]
      repo.insert({ ...testRow, executionFallbackModels: models, executionFallbackIndex: 2 }, testLarge)

      const retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.executionFallbackModels).toEqual(models)
      expect(retrieved.executionFallbackIndex).toBe(2)

      const state = loopRowToState(retrieved, null)
      expect(state.executionFallbackModels).toEqual(models)
      expect(state.executionFallbackIndex).toBe(2)
      const mapped = loopStateToRow(state, retrieved.projectId)
      expect(mapped.executionFallbackModels).toEqual(models)
      expect(mapped.executionFallbackIndex).toBe(2)
    })

    test('advance persists via CAS and a second stale call returns null', () => {
      repo.insert(testRow, testLarge)

      const first = repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(first).toBe(1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.executionFallbackIndex).toBe(1)

      const second = repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 0, 2)
      expect(second).toBeNull()
      expect(repo.get(testRow.projectId, testRow.loopName)!.executionFallbackIndex).toBe(1)

      const third = repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 1, 2)
      expect(third).toBe(2)
    })

    test('advance can wrap back to 0', () => {
      repo.insert({ ...testRow, executionFallbackIndex: 2 }, testLarge)

      const wrapped = repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 2, 0)
      expect(wrapped).toBe(0)
      expect(repo.get(testRow.projectId, testRow.loopName)!.executionFallbackIndex).toBe(0)
    })

    test('reset returns the index to 0 and reports a change', () => {
      repo.insert(testRow, testLarge)
      repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)

      const changed = repo.resetExecutionFallbackIndex(testRow.projectId, testRow.loopName)
      expect(changed).toBe(true)
      expect(repo.get(testRow.projectId, testRow.loopName)!.executionFallbackIndex).toBe(0)

      expect(repo.resetExecutionFallbackIndex(testRow.projectId, testRow.loopName)).toBe(false)
    })

    test('restart resets the execution fallback index, preserves models when omitted, and overrides when supplied', () => {
      const models = ['prov/a', { model: 'prov/b', variant: 'high' }]
      repo.insert({ ...testRow, executionFallbackModels: models, executionFallbackIndex: 1 }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts())
      let retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.executionFallbackIndex).toBe(0)
      expect(retrieved.executionFallbackModels).toEqual(models)

      repo.advanceExecutionFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      const overridden = ['prov/new-fb']
      repo.restart(testRow.projectId, testRow.loopName, restartOpts({ executionFallbackModels: overridden }))
      retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.executionFallbackIndex).toBe(0)
      expect(retrieved.executionFallbackModels).toEqual(overridden)
    })
  })

  describe('restart auditor overrides', () => {
    const restartOpts = (overrides: Partial<Parameters<typeof repo.restart>[2]> = {}) => ({
      sessionId: 'restart-session',
      phase: 'coding' as const,
      iteration: 1,
      auditCount: 0,
      sandbox: false,
      sandboxContainer: null,
      workspaceId: null,
      auditorModel: null,
      currentSectionIndex: 0,
      totalSections: 0,
      startedAt: Date.now(),
      startOwner: 'test-owner',
      ...overrides,
    })

    test('an omitted auditorVariant preserves the persisted variant', () => {
      repo.insert({ ...testRow, auditorModel: 'a/one', auditorVariant: 'high' }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts({ auditorModel: 'b/two' }))

      const retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.auditorModel).toBe('b/two')
      expect(retrieved.auditorVariant).toBe('high')
    })

    test('a supplied auditorVariant replaces the prior variant and null clears it', () => {
      repo.insert({ ...testRow, auditorModel: 'a/one', auditorVariant: 'high' }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts({ auditorModel: 'b/two', auditorVariant: 'low' }))
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorVariant).toBe('low')

      repo.restart(testRow.projectId, testRow.loopName, restartOpts({ auditorModel: 'b/two', auditorVariant: null }))
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorVariant).toBeNull()
    })

    test('a changed auditor model persists it and resets the fallback index in the same transaction', () => {
      repo.insert({ ...testRow, auditorModel: 'a/one', auditorVariant: 'high' }, testLarge)
      repo.advanceAuditorFallbackIndex(testRow.projectId, testRow.loopName, 0, 1)
      expect(repo.get(testRow.projectId, testRow.loopName)!.auditorFallbackIndex).toBe(1)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts({ auditorModel: 'b/two' }))

      const retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.auditorModel).toBe('b/two')
      expect(retrieved.auditorVariant).toBe('high')
      expect(retrieved.auditorFallbackIndex).toBe(0)
      expect(retrieved.status).toBe('running')
    })
  })

  describe('setLastAuditResult', () => {
    test('should set last audit result', () => {
      repo.insert(testRow, testLarge)
      
      repo.setLastAuditResult(testRow.projectId, testRow.loopName, 'Audit findings...')
      
      const large = repo.getLarge(testRow.projectId, testRow.loopName)
      expect(large!.lastAuditResult).toBe('Audit findings...')
    })
  })

  describe('setPostActionReport', () => {
    test('should set post action report and round-trip via getLarge', () => {
      repo.insert(testRow, testLarge)

      repo.setPostActionReport(testRow.projectId, testRow.loopName, 'PR review transcript...')

      const large = repo.getLarge(testRow.projectId, testRow.loopName)
      expect(large!.postActionReport).toBe('PR review transcript...')
    })

    test('should clear post action report on restart', () => {
      repo.insert(testRow, testLarge)
      repo.setPostActionReport(testRow.projectId, testRow.loopName, 'stale report')

      repo.restart(testRow.projectId, testRow.loopName, {
        sessionId: 'restart-session',
        phase: 'coding',
        iteration: 0,
        auditCount: 0,
        sandbox: false,
        sandboxContainer: null,
        workspaceId: null,
        auditorModel: null,
        currentSectionIndex: 0,
        totalSections: 0,
        startedAt: Date.now(),
        startOwner: 'test-owner',
      })

      const large = repo.getLarge(testRow.projectId, testRow.loopName)
      expect(large!.postActionReport).toBeNull()
    })
  })

  describe('hostSessionId', () => {
    test('should persist and round-trip hostSessionId', () => {
      const rowWithHost: LoopRow = {
        ...testRow,
        loopName: 'loop-with-host',
        currentSessionId: 'session-host',
        hostSessionId: 'host-session-123',
      }
      
      repo.insert(rowWithHost, testLarge)
      
      const retrieved = repo.get(rowWithHost.projectId, rowWithHost.loopName)
      expect(retrieved).toBeTruthy()
      expect(retrieved!.hostSessionId).toBe('host-session-123')
    })

    test('should store null when hostSessionId is not provided', () => {
      const rowWithoutHost: LoopRow = {
        ...testRow,
        loopName: 'loop-without-host',
        currentSessionId: 'session-no-host',
        hostSessionId: null,
      }

      repo.insert(rowWithoutHost, testLarge)

      const retrieved = repo.get(rowWithoutHost.projectId, rowWithoutHost.loopName)
      expect(retrieved).toBeTruthy()
      expect(retrieved!.hostSessionId).toBeNull()
    })
  })

  describe('replaceSession', () => {
    test('should atomically update current_session_id, phase, and iteration', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'loop-replace-test',
        currentSessionId: 'L1',
        phase: 'coding',
        iteration: 1,
        errorCount: 3,
        modelFailed: true,
      }
      
      repo.insert(row, testLarge)
      
      repo.replaceSession(row.projectId, row.loopName, {
        sessionId: 'L2',
        phase: 'auditing',
        iteration: 2,
        resetError: true,
      })
      
      const retrieved = repo.get(row.projectId, row.loopName)
      expect(retrieved!.currentSessionId).toBe('L2')
      expect(retrieved!.phase).toBe('auditing')
      expect(retrieved!.iteration).toBe(2)
      expect(retrieved!.errorCount).toBe(0)
      expect(retrieved!.modelFailed).toBe(false)
    })
  })

  describe('decomposition setters removed', () => {
    test('LoopsRepo no longer exposes decomposition setters', () => {
      const repoAsAny = repo as unknown as Record<string, unknown>
      expect(repoAsAny.setDecompositionStatus).toBeUndefined()
      expect(repoAsAny.setDecompositionMode).toBeUndefined()
      expect(repoAsAny.setDecompositionSessionId).toBeUndefined()
    })
  })

  describe('restore preserves post_action_report across restart rollback', () => {
    test('restore re-populates post_action_report after restart cleared it', () => {
      // Insert a post_action-phase loop that carries a persisted post-action
      // report. The `restart` flow clears the report before persisting the
      // new phase, so a subsequent prompt-failure rollback MUST restore it via
      // `restore` (which writes loop_large_fields via upsertLargeStmt).
      repo.insert({ ...testRow, loopName: 'post-action-loop', phase: 'post_action' }, testLarge)
      repo.setPostActionReport(testRow.projectId, 'post-action-loop', 'post-action report body')
      expect(repo.getLarge(testRow.projectId, 'post-action-loop')!.postActionReport).toBe('post-action report body')

      // Restart clears the report.
      repo.restart(testRow.projectId, 'post-action-loop', {
        sessionId: 'new-session',
        phase: 'post_action',
        iteration: 1,
        auditCount: 0,
        sandbox: false,
        sandboxContainer: null,
        workspaceId: null,
        auditorModel: null,
        currentSectionIndex: 0,
        totalSections: 0,
        startedAt: Date.now(),
        startOwner: 'test-owner',
      })
      expect(repo.getLarge(testRow.projectId, 'post-action-loop')!.postActionReport).toBeNull()

      // Rollback: restore the previous loop row + the post-action report.
      const restoredRow: LoopRow = {
        ...testRow,
        loopName: 'post-action-loop',
        phase: 'post_action',
        status: 'errored',
        currentSessionId: 'session-old',
        terminationReason: 'restart_prompt_failed',
        completedAt: Date.now(),
      }
      repo.restore(restoredRow, {
        lastAuditResult: null,
        postActionReport: 'post-action report body',
      })

      const large = repo.getLarge(testRow.projectId, 'post-action-loop')!
      // The previously-cleared post-action report is restored through the
      // shared upsertLargeStmt path.
      expect(large.postActionReport).toBe('post-action report body')
    })
  })

  describe('sandboxSettings', () => {
    const restartOpts = () => ({
      sessionId: 'restart-session',
      phase: 'coding' as const,
      iteration: 0,
      auditCount: 0,
      sandbox: false,
      sandboxContainer: null,
      workspaceId: null,
      auditorModel: null,
      currentSectionIndex: 0,
      totalSections: 0,
      startedAt: Date.now(),
      startOwner: 'test-owner',
    })

    test('insert + get round-trips sandboxSettings', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'loop-sandbox-settings',
        currentSessionId: 'session-sandbox-settings',
        sandboxSettings: { enabled: false, resources: { cpus: '8', memory: '16g' } },
      }
      repo.insert(row, testLarge)

      const retrieved = repo.get(row.projectId, row.loopName)
      expect(retrieved!.sandboxSettings).toEqual({ enabled: false, resources: { cpus: '8', memory: '16g' } })
    })

    test('defaults to null when not provided', () => {
      repo.insert(testRow, testLarge)

      expect(repo.get(testRow.projectId, testRow.loopName)!.sandboxSettings).toBeNull()
    })

    test('restart preserves sandboxSettings', () => {
      repo.insert({ ...testRow, sandboxSettings: { enabled: false } }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts())

      expect(repo.get(testRow.projectId, testRow.loopName)!.sandboxSettings).toEqual({ enabled: false })
    })

    test('restore writes sandboxSettings', () => {
      repo.insert(testRow, testLarge)

      repo.restore(
        { ...testRow, sandboxSettings: { resources: { cpus: '2', cacheDisk: '4g' } } },
        testLarge,
      )

      expect(repo.get(testRow.projectId, testRow.loopName)!.sandboxSettings).toEqual({
        resources: { cpus: '2', cacheDisk: '4g' },
      })
    })
  })

  describe('baseCommit', () => {
    const SHA = 'abc123'.repeat(6) + 'abcd'

    test('insert + get round-trips baseCommit', () => {
      repo.insert({ ...testRow, baseCommit: SHA }, testLarge)
      expect(repo.get(testRow.projectId, testRow.loopName)!.baseCommit).toBe(SHA)
    })

    test('a legacy row without baseCommit reads back null', () => {
      repo.insert({ ...testRow, baseCommit: null }, testLarge)
      expect(repo.get(testRow.projectId, testRow.loopName)!.baseCommit).toBeNull()
    })

    test('restore writes baseCommit', () => {
      repo.insert(testRow, testLarge)
      repo.restore({ ...testRow, baseCommit: SHA }, testLarge)
      expect(repo.get(testRow.projectId, testRow.loopName)!.baseCommit).toBe(SHA)
    })

    test('restart preserves the stored baseCommit unchanged', () => {
      repo.insert({ ...testRow, baseCommit: SHA }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, {
        sessionId: 'restart-session',
        phase: 'coding',
        iteration: 1,
        auditCount: 0,
        sandbox: false,
        sandboxContainer: null,
        workspaceId: null,
        auditorModel: null,
        currentSectionIndex: 0,
        totalSections: 0,
        startedAt: Date.now(),
        startOwner: 'test-owner',
      })

      expect(repo.get(testRow.projectId, testRow.loopName)!.baseCommit).toBe(SHA)
    })
  })

  describe('agent and post-action overrides', () => {
    const overrides = {
      executionAgent: 'forge-coder',
      auditorAgent: 'forge-auditor',
      postActionAgent: 'forge-reviewer',
      postActionModel: 'vendor/post-action',
      postActionVariant: 'fast',
    }

    const cleared = {
      executionAgent: null,
      auditorAgent: null,
      postActionAgent: null,
      postActionModel: null,
      postActionVariant: null,
    }

    const restartOpts = (extra: Partial<Parameters<typeof repo.restart>[2]> = {}) => ({
      sessionId: 'restart-session',
      phase: 'coding' as const,
      iteration: 1,
      auditCount: 0,
      sandbox: false,
      sandboxContainer: null,
      workspaceId: null,
      auditorModel: null,
      currentSectionIndex: 0,
      totalSections: 0,
      startedAt: Date.now(),
      ...extra,
    })

    const persisted = (loopName = testRow.loopName) => {
      const row = repo.get(testRow.projectId, loopName)!
      return {
        executionAgent: row.executionAgent,
        auditorAgent: row.auditorAgent,
        postActionAgent: row.postActionAgent,
        postActionModel: row.postActionModel,
        postActionVariant: row.postActionVariant,
      }
    }

    test('insert + get round-trips every override', () => {
      repo.insert({ ...testRow, ...overrides }, testLarge)
      expect(persisted()).toEqual(overrides)
    })

    test('omitted overrides read back null', () => {
      repo.insert(testRow, testLarge)
      expect(persisted()).toEqual(cleared)
    })

    test('restore writes every override', () => {
      repo.insert(testRow, testLarge)
      repo.restore({ ...testRow, ...overrides }, testLarge)
      expect(persisted()).toEqual(overrides)
    })

    test('restart preserves the persisted overrides when they are omitted', () => {
      repo.insert({ ...testRow, ...overrides }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts())

      expect(persisted()).toEqual(overrides)
    })

    test('restart replaces the overrides when they are supplied as strings', () => {
      repo.insert(testRow, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts({
        executionAgent: 'next-coder',
        auditorAgent: 'next-auditor',
        postActionAgent: 'next-reviewer',
        postActionModel: 'next/model',
        postActionVariant: 'high',
      }))

      expect(persisted()).toEqual({
        executionAgent: 'next-coder',
        auditorAgent: 'next-auditor',
        postActionAgent: 'next-reviewer',
        postActionModel: 'next/model',
        postActionVariant: 'high',
      })
    })

    test('restart clears the overrides when they are supplied as null', () => {
      repo.insert({ ...testRow, ...overrides }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, restartOpts(cleared))

      expect(persisted()).toEqual(cleared)
    })

    test('loopRowToState and loopStateToRow round-trip the overrides', () => {
      const state = loopRowToState({ ...testRow, ...overrides })
      expect(state).toMatchObject(overrides)

      const row = loopStateToRow(state, testRow.projectId)
      expect(row).toMatchObject(overrides)
    })

    test('null overrides map to undefined state fields and back to null row values', () => {
      const state = loopRowToState(testRow)
      expect(state.executionAgent).toBeUndefined()
      expect(state.auditorAgent).toBeUndefined()
      expect(state.postActionAgent).toBeUndefined()
      expect(state.postActionModel).toBeUndefined()
      expect(state.postActionVariant).toBeUndefined()

      const row = loopStateToRow(state, testRow.projectId)
      expect(row).toMatchObject(cleared)
    })
  })

  describe('start tracking', () => {
    test('insert + get round-trips requestKey, firstPromptSentAt and startOwner', () => {
      const row: LoopRow = {
        ...testRow,
        loopName: 'loop-start-tracking',
        currentSessionId: 'session-start-tracking',
        requestKey: 'req-1',
        firstPromptSentAt: 1234,
        startOwner: 'owner-1',
      }
      repo.insert(row, testLarge)

      const retrieved = repo.get(row.projectId, row.loopName)!
      expect(retrieved.requestKey).toBe('req-1')
      expect(retrieved.firstPromptSentAt).toBe(1234)
      expect(retrieved.startOwner).toBe('owner-1')
    })

    test('getByRequestKey returns the matching row and null for an unknown key', () => {
      repo.insert({ ...testRow, requestKey: 'req-lookup', startOwner: 'owner-1' }, testLarge)

      const found = repo.getByRequestKey(testRow.projectId, 'req-lookup')
      expect(found?.loopName).toBe(testRow.loopName)
      expect(repo.getByRequestKey(testRow.projectId, 'req-missing')).toBeNull()
    })

    test('restore keeps a recorded firstPromptSentAt when the restored row has none', () => {
      repo.insert(testRow, testLarge)
      repo.setFirstPromptSentAt(testRow.projectId, testRow.loopName, 4321)

      repo.restore({ ...testRow, firstPromptSentAt: null }, testLarge)

      expect(repo.get(testRow.projectId, testRow.loopName)!.firstPromptSentAt).toBe(4321)
    })

    test('setFirstPromptSentAt persists the timestamp', () => {
      repo.insert(testRow, testLarge)

      repo.setFirstPromptSentAt(testRow.projectId, testRow.loopName, 9999)

      expect(repo.get(testRow.projectId, testRow.loopName)!.firstPromptSentAt).toBe(9999)
    })

    test('restart clears firstPromptSentAt and writes the supplied startOwner', () => {
      repo.insert({ ...testRow, firstPromptSentAt: 1234, startOwner: 'owner-1' }, testLarge)

      repo.restart(testRow.projectId, testRow.loopName, {
        sessionId: 'restart-session',
        phase: 'coding',
        iteration: 0,
        auditCount: 0,
        sandbox: false,
        sandboxContainer: null,
        workspaceId: null,
        auditorModel: null,
        currentSectionIndex: 0,
        totalSections: 0,
        startedAt: Date.now(),
        startOwner: 'owner-2',
      })

      const retrieved = repo.get(testRow.projectId, testRow.loopName)!
      expect(retrieved.firstPromptSentAt).toBeNull()
      expect(retrieved.startOwner).toBe('owner-2')
    })
  })

  describe('handoffs', () => {
    const coderPayload = (summary: string) => ({
      changes: [{ summary, reason: 'because the plan said so' }],
      deviations: [],
      verification: [{ command: 'pnpm test', cwd: 'repo', outcome: 'pass' as const }],
      followUps: [],
    })

    const handoffInput = (
      overrides: Partial<LoopHandoffWriteInputFor<'coder'>> = {},
    ): LoopHandoffWriteInputFor<'coder'> & { projectId: string } => ({
      projectId: testRow.projectId,
      loopName: testRow.loopName,
      sessionId: testRow.currentSessionId,
      role: 'coder' as const,
      phase: 'coding' as const,
      sectionIndex: 0,
      iteration: 1,
      payload: coderPayload('first change'),
      ...overrides,
    })

    test('a second upsert replaces the pending row and reports replaced', () => {
      repo.insert(testRow, testLarge)

      const first = repo.upsertPendingHandoff(handoffInput())
      expect(first.replaced).toBe(false)
      expect(first.record.role).toBe('coder')

      const second = repo.upsertPendingHandoff(handoffInput({
        sessionId: 'session-2',
        payload: coderPayload('second change'),
      }))
      expect(second.replaced).toBe(true)
      expect(second.record.id).toBe(first.record.id)
      if (second.record.role !== 'coder') throw new Error('expected coder handoff')
      expect(second.record.payload.changes[0].summary).toBe('second change')

      const pending = repo.getPendingHandoff(testRow.projectId, testRow.loopName)
      expect(pending?.sessionId).toBe('session-2')
      if (pending?.role !== 'coder') throw new Error('expected coder handoff')
      expect(pending.payload.changes[0].summary).toBe('second change')

      const count = db.prepare(
        "SELECT COUNT(*) AS c FROM loop_handoffs WHERE project_id = ? AND loop_name = ? AND status = 'pending'",
      ).get(testRow.projectId, testRow.loopName) as { c: number }
      expect(count.c).toBe(1)
    })

    test('apply returns the record once and then null, and a wrong session leaves it pending', () => {
      repo.insert(testRow, testLarge)
      repo.upsertPendingHandoff(handoffInput())

      expect(repo.applyPendingHandoff(testRow.projectId, testRow.loopName, 'other-session', 'coder')).toBeNull()
      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)?.status).toBe('pending')

      const applied = repo.applyPendingHandoff(testRow.projectId, testRow.loopName, testRow.currentSessionId, 'coder')
      expect(applied?.status).toBe('applied')
      expect(applied?.resolvedAt).not.toBeNull()
      expect(repo.applyPendingHandoff(testRow.projectId, testRow.loopName, testRow.currentSessionId, 'coder')).toBeNull()
      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)).toBeNull()
    })

    test('apply with a mismatched role returns null and leaves the row pending', () => {
      repo.insert(testRow, testLarge)
      repo.upsertPendingHandoff(handoffInput())

      expect(repo.applyPendingHandoff(testRow.projectId, testRow.loopName, testRow.currentSessionId, 'auditor')).toBeNull()
      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)?.status).toBe('pending')

      const applied = repo.applyPendingHandoff(testRow.projectId, testRow.loopName, testRow.currentSessionId, 'coder')
      expect(applied?.role).toBe('coder')
      expect(applied?.payload.changes[0].summary).toBe('first change')
      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)).toBeNull()
    })

    test('a post-apply upsert creates a new pending row while the applied row stays in history', () => {
      repo.insert(testRow, testLarge)
      const first = repo.upsertPendingHandoff(handoffInput())
      repo.applyPendingHandoff(testRow.projectId, testRow.loopName, testRow.currentSessionId, 'coder')

      const second = repo.upsertPendingHandoff(handoffInput({ iteration: 2, payload: coderPayload('next iteration') }))
      expect(second.record.id).toBeGreaterThan(first.record.id)
      expect(second.replaced).toBe(false)

      const history = repo.listHandoffs(testRow.projectId, testRow.loopName)
      expect(history.map((record) => record.status)).toEqual(['applied', 'pending'])
      expect(history.map((record) => record.id)).toEqual([first.record.id, second.record.id])
    })

    test('discard resolves the pending row without returning it as pending', () => {
      repo.insert(testRow, testLarge)
      const pending = repo.upsertPendingHandoff(handoffInput())

      repo.discardPendingHandoff(testRow.projectId, testRow.loopName)

      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)).toBeNull()
      const history = repo.listHandoffs(testRow.projectId, testRow.loopName)
      expect(history).toHaveLength(1)
      expect(history[0].id).toBe(pending.record.id)
      expect(history[0].status).toBe('discarded')
      expect(history[0].resolvedAt).not.toBeNull()
    })

    test('a row whose payload fails its role schema is never returned as a valid record', () => {
      repo.insert(testRow, testLarge)
      db.prepare(`
        INSERT INTO loop_handoffs (
          project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
        ) VALUES (?, ?, ?, 'coder', 'coding', 0, 1, ?, 'pending', ?, NULL)
      `).run(testRow.projectId, testRow.loopName, testRow.currentSessionId, JSON.stringify({ changes: [] }), Date.now())

      expect(repo.getPendingHandoff(testRow.projectId, testRow.loopName)).toBeNull()
      expect(repo.listHandoffs(testRow.projectId, testRow.loopName)).toEqual([])
    })

    test('parses legacy stored payloads with changedAfter and summary, stripping unknown keys', () => {
      repo.insert(testRow, testLarge)
      db.prepare(`
        INSERT INTO loop_handoffs (
          project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
        ) VALUES (?, ?, ?, 'coder', 'coding', 0, 1, ?, 'pending', ?, NULL)
      `).run(testRow.projectId, testRow.loopName, 'legacy-coder', JSON.stringify({
        changes: [{ summary: 'old change', reason: 'old reason' }],
        deviations: [],
        verification: [{ command: 'pnpm test', cwd: 'repo', outcome: 'pass', changedAfter: false }],
      }), Date.now())
      db.prepare("UPDATE loop_handoffs SET status = 'applied', resolved_at = ? WHERE project_id = ? AND loop_name = ?").run(Date.now(), testRow.projectId, testRow.loopName)
      db.prepare(`
        INSERT INTO loop_handoffs (
          project_id, loop_name, session_id, role, phase, section_index, iteration, payload, status, created_at, resolved_at
        ) VALUES (?, ?, ?, 'auditor', 'auditing', 0, 1, ?, 'pending', ?, NULL)
      `).run(testRow.projectId, testRow.loopName, 'legacy-auditor', JSON.stringify({
        summary: { done: ['old done'], deviations: [], followUps: [] },
        notes: 'old notes',
      }), Date.now() + 1)

      const records = repo.listHandoffs(testRow.projectId, testRow.loopName)
      expect(records).toHaveLength(2)
      const coder = records.find((record) => record.role === 'coder')
      const auditor = records.find((record) => record.role === 'auditor')
      if (coder?.role !== 'coder' || auditor?.role !== 'auditor') throw new Error('expected coder and auditor records')
      expect(coder.payload.changes[0].summary).toBe('old change')
      expect(coder.payload.followUps).toEqual([])
      expect(coder.payload.verification[0]).toEqual({ command: 'pnpm test', cwd: 'repo', outcome: 'pass' })
      expect(coder.payload.verification[0]).not.toHaveProperty('changedAfter')
      expect(auditor.payload).toEqual({ notes: 'old notes' })
      expect(auditor.payload).not.toHaveProperty('summary')
    })
  })
})

describe('LoopsRepo paused status', () => {
  let testDb: TestDb
  let repo: ReturnType<typeof createLoopsRepo>

  const pausedRow: LoopRow = {
    projectId: 'paused-project',
    loopName: 'paused-loop',
    status: 'running',
    currentSessionId: 'paused-session',
    worktree: false,
    worktreeDir: '/tmp/paused',
    worktreeBranch: null,
    projectDir: '/tmp/paused',
    maxIterations: 5,
    iteration: 1,
    auditCount: 0,
    errorCount: 0,
    phase: 'coding',
    executionModel: null,
    auditorModel: null,
    modelFailed: false,
    sandbox: false,
    sandboxContainer: null,
    startedAt: Date.now(),
    completedAt: null,
    terminationReason: null,
    completionSummary: null,
    workspaceId: null,
    hostSessionId: null,
    currentSectionIndex: 0,
    totalSections: 0,
    executionVariant: null,
    auditorVariant: null,
    baseCommit: null,
    standbySessionId: null,
  }

  beforeEach(() => {
    testDb = createTestDb()
    repo = createLoopsRepo(testDb.db)
  })

  afterEach(() => {
    testDb.cleanup()
  })

  test('setStatus round-trips paused through get, listAll, and findPartial', () => {
    repo.insert(pausedRow, { lastAuditResult: null })

    repo.setStatus(pausedRow.projectId, pausedRow.loopName, 'paused')

    expect(repo.get(pausedRow.projectId, pausedRow.loopName)!.status).toBe('paused')
    expect(repo.listAll(pausedRow.projectId).map((row) => row.status)).toEqual(['paused'])
    expect(repo.findPartial(pausedRow.projectId, pausedRow.loopName).match!.status).toBe('paused')
  })

  test('getBySessionId does not resolve a paused loop', () => {
    repo.insert(pausedRow, { lastAuditResult: null })

    repo.setStatus(pausedRow.projectId, pausedRow.loopName, 'paused')

    expect(repo.getBySessionId(pausedRow.projectId, pausedRow.currentSessionId)).toBeNull()
  })
})
