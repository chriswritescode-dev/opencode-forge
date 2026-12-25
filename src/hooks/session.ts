import type { Logger, CompactionConfig } from '../types'
import type { ForgeEvent } from '../client/port'

export interface ChatMessageOutput {
  messageID?: string
  parts?: ReadonlyArray<{ type: string; text?: string }>
  message?: ForgeEvent['properties']
}

export interface SessionHooks {
  onMessage: (input: ChatMessageInput, output: ChatMessageOutput) => Promise<void>
  onEvent: (input: EventInput) => Promise<void>
  onCompacting: (
    input: CompactingInput,
    output: CompactingOutput
  ) => Promise<void>
}

export interface ChatMessageInput {
  sessionID?: string
}

interface EventInput {
  event: {
    type: string
    properties?: ForgeEvent['properties']
  }
}

interface CompactingInput {
  sessionID: string
}

interface CompactingOutput {
  context: string[]
  prompt?: string
}

const LOGGED_EVENTS = new Set(['session.status', 'session.created'])

function formatEventProperties(props?: ForgeEvent['properties']): string {
  if (!props) return ''
  try {
    return ' ' + JSON.stringify(props)
  } catch {
    return ''
  }
}

const DEFAULT_COMPACTION_CONFIG: CompactionConfig = {
  customPrompt: true,
  maxContextTokens: 4000,
}

export const LOOP_COMPACTION_CONTEXT: string =
  'This session leads one unit of a Forge loop. Keep: the unit (section number and title, or fix round); every acceptance criterion with its state; design decisions and contracts given to minions; each minion\'s session ID, task, files, and state (running, returned, reviewed); corrections still open; every check with its command, outcome, and results file path; and plan deviations to report. Do not copy the section plan, findings, or file contents: they are read again after the compaction.'

const COMPACTION_PROMPT: string = `You are generating a continuation context for a coding session. Your summary will be the ONLY context after compaction.
Preserve everything needed for seamless continuation.

## CRITICAL - Preserve These Verbatim
1. The current task/objective (quote the user's original request exactly)
2. ALL file paths being actively worked on (with what's being done)
3. Key decisions made and their rationale
4. Any corrections or gotchas discovered during the session
5. Todo list state (what's done, in progress, pending)

## Structure Your Summary As:

### Active Task
[Verbatim objective + what was happening when compaction fired]

### Key Context
[Decisions, constraints, user preferences, corrections]

### Active Files
[filepath -> what's being done to it]

### Next Steps
[What should happen immediately after compaction]

## Rules
- Use specific file paths.
- State what tools returned, not just that they were called
- Prefer completeness over brevity - this is the agent's entire working memory`

export function createSessionHooks(
  projectId: string,
  logger: Logger,
  config?: CompactionConfig
): SessionHooks {
  const initializedSessions = new Set<string>()
  const compactionConfig = { ...DEFAULT_COMPACTION_CONFIG, ...config }

  return {
    async onMessage(input, _output) {
      const sessionId = input.sessionID
      if (!sessionId) return
      if (!initializedSessions.has(sessionId)) {
        logger.log(`Session initialized: ${sessionId} (project ${projectId})`)
        initializedSessions.add(sessionId)
      }
    },
    async onEvent(input: EventInput) {
      const { event } = input
      if (event && LOGGED_EVENTS.has(event.type)) {
        logger.log(`Event received: ${event.type}${formatEventProperties(event.properties)}`)
      }
    },
    async onCompacting(input: CompactingInput, output: CompactingOutput) {
      const { sessionID: sessionId } = input
      logger.log(`Compacting hook fired for project ${projectId}, session ${sessionId}`)

      if (compactionConfig.customPrompt) {
        output.prompt = COMPACTION_PROMPT
        logger.log(`Compacting: set custom compaction prompt`)
      }
    },
  }
}
