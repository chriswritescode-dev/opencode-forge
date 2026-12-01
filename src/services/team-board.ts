import type { ForgeClient, Session } from '../client/port'
import { LRUCache } from '../utils/lru-cache'
import { processShared } from '../utils/process-shared'

export interface TeamMember {
  sessionID: string
  parentID: string | null
  title: string
  createdAt: number
}

export interface TeamEvent {
  seq: number
  at: number
  sessionID: string
  kind: 'edit' | 'note' | 'wait'
  text: string
  to?: string
  key?: string
}

export interface TeamFile {
  key: string
  display: string
}

export interface TeamClaimConflict {
  file: TeamFile
  ownerSessionID: string
}

export interface Team {
  claims: Map<string, string>
  events: TeamEvent[]
  nextSeq: number
  cursors: Map<string, number>
  waits: Map<string, Map<string, TeamFile>>
}

export interface ClaimedCall {
  teamID: string
  sessionID: string
  keys: string[]
  seqs: number[]
}

export interface TeamBoardStore {
  members: LRUCache<TeamMember>
  teams: LRUCache<Team>
  callClaims: LRUCache<ClaimedCall>
}

const MAX_TEAM_EVENTS = 100

const TEAM_LABEL_MAX_LENGTH = 60

const store = processShared('team-board.v3', () => ({
  members: new LRUCache<TeamMember>(1000),
  teams: new LRUCache<Team>(200),
  callClaims: new LRUCache<ClaimedCall>(1000),
}))

export function resetTeamBoard(): void {
  store.members.clear()
  store.teams.clear()
  store.callClaims.clear()
}

async function fetchSession(
  client: Pick<ForgeClient, 'session'>,
  sessionID: string,
): Promise<Session | null> {
  try {
    return await client.session.get({ sessionID })
  } catch {
    return null
  }
}

export async function resolveTeamMember(
  client: Pick<ForgeClient, 'session'>,
  sessionID: string,
): Promise<TeamMember | null> {
  const cached = store.members.get(sessionID)
  if (cached !== undefined) return cached
  const session = await fetchSession(client, sessionID)
  if (!session) return null
  const member: TeamMember = {
    sessionID,
    parentID: session.parentID ?? null,
    title: session.title,
    createdAt: session.time.created,
  }
  store.members.set(sessionID, member)
  return member
}

export function teamIdFor(member: TeamMember): string {
  return member.parentID ?? member.sessionID
}

export function hasTeam(teamID: string): boolean {
  return store.teams.get(teamID) !== undefined
}

function getOrCreateTeam(teamID: string): Team {
  const existing = store.teams.get(teamID)
  if (existing !== undefined) return existing
  const team: Team = {
    claims: new Map(),
    events: [],
    nextSeq: 1,
    cursors: new Map(),
    waits: new Map(),
  }
  store.teams.set(teamID, team)
  return team
}

function appendEvent(team: Team, event: Omit<TeamEvent, 'seq' | 'at'>): number {
  const seq = team.nextSeq
  team.events.push({ seq, at: Date.now(), ...event })
  team.nextSeq += 1
  if (team.events.length > MAX_TEAM_EVENTS) {
    team.events.splice(0, team.events.length - MAX_TEAM_EVENTS)
  }
  return seq
}

export function foreignClaimOwners(
  teamID: string,
  sessionID: string,
  keys: ReadonlyArray<string>,
): string[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const owners = new Set<string>()
  for (const key of keys) {
    const owner = team.claims.get(key)
    if (owner !== undefined && owner !== sessionID) owners.add(owner)
  }
  return [...owners]
}

export function claimFiles(input: {
  teamID: string
  sessionID: string
  files: ReadonlyArray<TeamFile>
  isLive: (sessionID: string) => boolean
  callID?: string
}): TeamClaimConflict | null {
  const team = getOrCreateTeam(input.teamID)
  for (const file of input.files) {
    const owner = team.claims.get(file.key)
    if (owner !== undefined && owner !== input.sessionID && input.isLive(owner)) {
      return { file, ownerSessionID: owner }
    }
  }
  const claimedKeys: string[] = []
  const claimedSeqs: number[] = []
  for (const file of input.files) {
    if (team.claims.get(file.key) === input.sessionID) continue
    team.claims.set(file.key, input.sessionID)
    claimedKeys.push(file.key)
    claimedSeqs.push(
      appendEvent(team, { sessionID: input.sessionID, kind: 'edit', text: file.display, key: file.key }),
    )
  }
  for (const file of input.files) {
    team.waits.get(input.sessionID)?.delete(file.key)
  }
  if (input.callID !== undefined && claimedKeys.length > 0) {
    store.callClaims.set(input.callID, {
      teamID: input.teamID,
      sessionID: input.sessionID,
      keys: claimedKeys,
      seqs: claimedSeqs,
    })
  }
  return null
}

export function releaseFailedClaims(callID: string): void {
  const entry = store.callClaims.get(callID)
  if (entry === undefined) return
  store.callClaims.delete(callID)
  const team = store.teams.get(entry.teamID)
  if (team === undefined) return
  for (const key of entry.keys) {
    if (team.claims.get(key) === entry.sessionID) team.claims.delete(key)
  }
  const seqs = new Set(entry.seqs)
  team.events = team.events.filter((event) => !seqs.has(event.seq))
}

export function recordWait(
  teamID: string,
  sessionID: string,
  file: TeamFile,
  ownerSessionID: string,
): void {
  const team = getOrCreateTeam(teamID)
  const waits = team.waits.get(sessionID) ?? new Map<string, TeamFile>()
  if (waits.has(file.key)) return
  waits.set(file.key, file)
  team.waits.set(sessionID, waits)
  appendEvent(team, { sessionID, kind: 'wait', text: file.display, to: ownerSessionID })
}

export function hasTeamWaits(teamID: string, sessionID: string): boolean {
  const team = store.teams.get(teamID)
  if (team === undefined) return false
  return (team.waits.get(sessionID)?.size ?? 0) > 0
}

export function takeFreedFiles(input: {
  teamID: string
  sessionID: string
  isLive: (sessionID: string) => boolean
}): TeamFile[] {
  const team = store.teams.get(input.teamID)
  if (team === undefined) return []
  const waits = team.waits.get(input.sessionID)
  if (waits === undefined) return []
  const freed: TeamFile[] = []
  for (const [key, file] of waits) {
    const owner = team.claims.get(key)
    if (owner === undefined || owner === input.sessionID || !input.isLive(owner)) {
      waits.delete(key)
      freed.push(file)
    }
  }
  return freed
}

const TEAM_ACTIVITY_TAG = /<\s*\/?\s*team-activity\s*>/gi

function toSingleLine(text: string): string {
  let current = text
  let previous: string
  do {
    previous = current
    current = current.replace(TEAM_ACTIVITY_TAG, '')
  } while (current !== previous)
  return current.replace(/\s+/g, ' ').trim()
}

export function postNote(teamID: string, sessionID: string, text: string): void {
  appendEvent(getOrCreateTeam(teamID), { sessionID, kind: 'note', text: toSingleLine(text) })
}

function cursorFor(team: Team, sessionID: string): number {
  return team.cursors.get(sessionID) ?? 0
}

export function hasUnseenTeamEvents(teamID: string, sessionID: string): boolean {
  const team = store.teams.get(teamID)
  if (team === undefined) return false
  return team.nextSeq > cursorFor(team, sessionID)
}

function isEventVisible(
  input: { teamID: string; sessionID: string; isLive: (sessionID: string) => boolean },
  event: TeamEvent,
): boolean {
  if (event.sessionID === input.sessionID) return false
  if (event.to !== undefined) return event.to === input.sessionID && input.isLive(event.sessionID)
  if (input.sessionID === input.teamID) return event.kind === 'note'
  return event.kind === 'note' || input.isLive(event.sessionID)
}

export function takeTeamEvents(input: {
  teamID: string
  sessionID: string
  isLive: (sessionID: string) => boolean
  since: number
}): TeamEvent[] {
  const team = store.teams.get(input.teamID)
  if (team === undefined) return []
  const taken = team.events.filter((event) => event.seq >= cursorFor(team, input.sessionID))
  team.cursors.set(input.sessionID, team.nextSeq)
  return taken.filter(
    (event) =>
      (event.at >= input.since ||
        (event.kind === 'edit' &&
          event.key !== undefined &&
          team.claims.get(event.key) === event.sessionID)) &&
      isEventVisible(input, event),
  )
}

export function teamMemberLabel(teamID: string, sessionID: string): string {
  if (sessionID === teamID) return 'orchestrator'
  const title = store.members.get(sessionID)?.title.trim().slice(0, TEAM_LABEL_MAX_LENGTH) ?? ''
  return title === '' ? sessionID : title
}

export function formatTeamEvents(
  teamID: string,
  events: ReadonlyArray<TeamEvent>,
  freedFiles: ReadonlyArray<TeamFile> = [],
): string {
  if (events.length === 0 && freedFiles.length === 0) return ''
  const lines = events.map((event) => {
    const label = teamMemberLabel(teamID, event.sessionID)
    if (event.kind === 'edit') return `- ${label}: editing ${event.text}`
    if (event.kind === 'wait') return `- ${label}: waiting for ${event.text}, which you are editing`
    return `- ${label}: ${event.text}`
  })
  const freed = freedFiles.map(
    (file) => `- ${file.display} is free now: read it again, then retry your edit`,
  )
  return [
    '<team-activity>',
    'Activity from the other agents in this batch:',
    ...lines,
    ...freed,
    '</team-activity>',
  ].join('\n')
}
