export { initializeDatabase, closeDatabase, hasTable, resolveDataDir, resolveLogPath, resolveOpencodeToolOutputDir, resolveForgeDbPath } from './database'

export { createLoopsRepo } from './repos/loops-repo'
export type { LoopRow } from './repos/loops-repo'

export { createPlansRepo } from './repos/plans-repo'

export { createReviewFindingsRepo } from './repos/review-findings-repo'

export { createSectionPlansRepo } from './repos/section-plans-repo'

export { createLoopTransitionsRepo } from './repos/loop-transitions-repo'

export { createPlanAmendmentsRepo } from './repos/plan-amendments-repo'

export { createLoopSessionUsageRepo } from './repos/loop-session-usage-repo'
export type { LoopSessionUsageRow, LoopUsageAggregate } from './repos/loop-session-usage-repo'
export type { SectionPlanRow } from './repos/section-plans-repo'
export type { LoopTransitionRow } from './repos/loop-transitions-repo'
export type { PlanAmendmentRow } from './repos/plan-amendments-repo'
export type { ReviewFindingRow } from './repos/review-findings-repo'
export type { PlanRow } from './repos/plans-repo'

export { createSessionSandboxPreferencesRepo, SESSION_SANDBOX_DESIRED_KEY, SESSION_SANDBOX_APPLIED_KEY, SESSION_SANDBOX_CONTROLLER_KEY } from './repos/session-sandbox-preferences-repo'
export type { SessionSandboxDesiredState, SessionSandboxAppliedState, SessionSandboxPreferencesRepo } from './repos/session-sandbox-preferences-repo'

export { createSessionAutoApproveRepo, SESSION_AUTO_APPROVE_KEY_PREFIX, SESSION_AUTO_APPROVE_TTL_MS } from './repos/session-auto-approve-repo'
export type { SessionAutoApproveRepo } from './repos/session-auto-approve-repo'

export { createTeamBoardRepo } from './repos/team-board-repo'
export type { TeamBoardRepo, TeamBoardEntryRecord } from './repos/team-board-repo'

export { createLoopAttemptsRepo } from './repos/loop-attempts-repo'
export type { LoopAttemptRow, LoopAttemptRecordInput, LoopAttemptOutcome, LoopAttemptsRepo } from './repos/loop-attempts-repo'

export { createLoopChecksRepo } from './repos/loop-checks-repo'
export type { LoopCheckRow, LoopCheckRecordInput, LoopChecksRepo } from './repos/loop-checks-repo'
