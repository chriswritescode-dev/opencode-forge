import type { Logger } from '../types'
import type { LoopService } from '../loop/service'
import type { LoopState } from '../loop/state'
import { findSessionAncestor, tolerateUndeterminedParent } from '../utils/session-ancestry'
import { LRUCache } from '../utils/lru-cache'

export interface SessionLoopResolverDeps {
  loop: {
    service: Pick<LoopService, 'resolveLoopName' | 'getActiveState' | 'findActiveByWorktreeDir'>
  }
  getParentSessionId(sessionId: string): Promise<string | null>
  getSessionDirectory?(sessionId: string): Promise<string | null>
  logger: Logger
}

export interface ResolvedLoop {
  loopName: string
  active: boolean
  phase?: LoopState['phase']
  sandbox?: boolean
  worktree?: boolean
  worktreeDir?: string
  workspaceId?: string
}

interface Resolution {
  loop: ResolvedLoop | null
  via: string
}

export interface SessionLoopResolver {
  resolveActiveLoopForSession(sessionId: string): Promise<ResolvedLoop | null>
}

export function createSessionLoopResolver(deps: SessionLoopResolverDeps): SessionLoopResolver {
  const lastLogged = new LRUCache<string>(1000)

  const resolve = async (sessionId: string): Promise<Resolution> => {
    const directLoopName = deps.loop.service.resolveLoopName(sessionId)
    const directState = directLoopName ? deps.loop.service.getActiveState(directLoopName) : null
    if (directState?.active) return { loop: directState, via: 'direct' }

    let firstParentId: string | null = null
    let via = 'none'
    const ancestorState = await tolerateUndeterminedParent(findSessionAncestor(sessionId, deps.getParentSessionId, (parentId, depth) => {
      if (depth === 0) firstParentId = parentId
      const parentLoopName = deps.loop.service.resolveLoopName(parentId)
      const parentState = parentLoopName ? deps.loop.service.getActiveState(parentLoopName) : null
      if (parentState?.active) {
        via = `ancestor=${parentId} depth=${depth}`
        return parentState
      }
      return null
    }))
    if (ancestorState) return { loop: ancestorState, via }

    if (firstParentId && deps.getSessionDirectory) {
      const dir = await deps.getSessionDirectory(sessionId)
      if (dir) {
        const matched = deps.loop.service.findActiveByWorktreeDir(dir, { worktreeOnly: true })
        if (matched) {
          const full = deps.loop.service.getActiveState(matched.loopName)
          if (full?.active) return { loop: full, via: 'directory match' }
        }
      }
    }

    return { loop: null, via: 'none' }
  }

  return {
    async resolveActiveLoopForSession(sessionId: string): Promise<ResolvedLoop | null> {
      const { loop, via } = await resolve(sessionId)
      const outcome = loop ? `loop=${loop.loopName} via ${via}` : 'no active loop'
      if (lastLogged.get(sessionId) !== outcome) {
        lastLogged.set(sessionId, outcome)
        deps.logger.log(`[session-resolver] session=${sessionId} ${outcome}`)
      }
      return loop
    },
  }
}
