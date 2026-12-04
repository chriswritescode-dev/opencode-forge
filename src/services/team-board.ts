import type { ForgeClient, Session, SessionStatusEntry } from '../client/port'
import { LRUCache } from '../utils/lru-cache'
import { processShared } from '../utils/process-shared'
import { MAX_SESSION_ANCESTOR_DEPTH } from '../utils/session-ancestry'

export const TEAM_NOTE_KINDS = ['note', 'fact', 'interface', 'finding', 'correction', 'blocker'] as const
export type TeamNoteKind = (typeof TEAM_NOTE_KINDS)[number]
export const TEAM_ENTRY_KINDS = [...TEAM_NOTE_KINDS, 'completed'] as const
export type TeamEntryKind = (typeof TEAM_ENTRY_KINDS)[number]

export const TEAM_ENTRY_TEXT_MAX_LENGTH = 500
export const TEAM_ENTRY_DETAILS_MAX_LENGTH = 4000
export const TEAM_ENTRY_MAX_FILES = 20
export const TEAM_TOOL_NAMES = ['team-note', 'team-read'] as const

export interface TeamMember {
  sessionID: string
  parentID: string | null
  rootID: string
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
  entryId?: number
  entryKind?: TeamEntryKind
  hasDetails?: boolean
  files?: string[]
}

export interface TeamEntry {
  id: number
  at: number
  sessionID: string
  kind: TeamEntryKind
  text: string
  details?: string
  key?: string
  files?: string[]
}

export interface TeamFile {
  key: string
  display: string
}

export interface TeamClaim {
  sessionID: string
  display: string
}

export interface TeamClaimConflict {
  file: TeamFile
  ownerSessionID: string
}

export interface StaleFileRead {
  file: TeamFile
  editorSessionID: string
}

export interface Team {
  claims: Map<string, TeamClaim>
  reads: Map<string, Map<string, TeamFile>>
  staleReads: Map<string, Map<string, StaleFileRead>>
  events: TeamEvent[]
  entries: TeamEntry[]
  entriesByKey: Map<string, number>
  nextEntryId: number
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
  seededContexts: LRUCache<true>
}

const MAX_TEAM_EVENTS = 100

const MAX_TEAM_ENTRIES = 100

const MAX_READS_PER_SESSION = 200

const TEAM_LABEL_MAX_LENGTH = 60

const DEFAULT_READ_LIMIT = 20

const MAX_READ_OUTPUT_CHARS = 12000

const TEAM_TAG = /<\s*\/?\s*team-(?:activity|context)\s*>/gi

const store = processShared('team-board.v4', () => ({
  members: new LRUCache<TeamMember>(1000),
  teams: new LRUCache<Team>(200),
  callClaims: new LRUCache<ClaimedCall>(1000),
  seededContexts: new LRUCache<true>(1000),
}))

export function resetTeamBoard(): void {
  store.members.clear()
  store.teams.clear()
  store.callClaims.clear()
  store.seededContexts.clear()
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
  const walked: Session[] = [session]
  const seen = new Set<string>([sessionID])
  let rootID = sessionID
  let parentID = session.parentID ?? null
  let depth = 0
  let failedParentLookup = false
  while (parentID !== null && depth < MAX_SESSION_ANCESTOR_DEPTH && !seen.has(parentID)) {
    seen.add(parentID)
    const cachedParent = store.members.get(parentID)
    if (cachedParent !== undefined) {
      rootID = cachedParent.rootID
      break
    }
    const parent = await fetchSession(client, parentID)
    if (!parent) {
      rootID = parentID
      failedParentLookup = true
      break
    }
    walked.push(parent)
    rootID = parent.id
    parentID = parent.parentID ?? null
    depth += 1
  }
  if (failedParentLookup) {
    return {
      sessionID,
      parentID: session.parentID ?? null,
      rootID,
      title: session.title,
      createdAt: session.time.created,
    }
  }
  for (const item of walked) {
    store.members.set(item.id, {
      sessionID: item.id,
      parentID: item.parentID ?? null,
      rootID,
      title: item.title,
      createdAt: item.time.created,
    })
  }
  return store.members.get(sessionID)!
}

export function teamIdFor(member: TeamMember): string {
  return member.rootID
}

export async function resolveTeamLiveness(
  client: Pick<ForgeClient, 'session'>,
): Promise<(sessionID: string) => boolean> {
  const statuses = await client.session.status()
  return (sessionID: string): boolean => {
    const entry: SessionStatusEntry | undefined = statuses[sessionID]
    return entry !== undefined && entry.type !== 'idle'
  }
}

export function hasTeam(teamID: string): boolean {
  return store.teams.get(teamID) !== undefined
}

function getOrCreateTeam(teamID: string): Team {
  const existing = store.teams.get(teamID)
  if (existing !== undefined) return existing
  const team: Team = {
    claims: new Map(),
    reads: new Map(),
    staleReads: new Map(),
    events: [],
    entries: [],
    entriesByKey: new Map(),
    nextEntryId: 1,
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
    const claim = team.claims.get(key)
    if (claim !== undefined && claim.sessionID !== sessionID) owners.add(claim.sessionID)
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
    const claim = team.claims.get(file.key)
    if (claim !== undefined && claim.sessionID !== input.sessionID && input.isLive(claim.sessionID)) {
      return { file, ownerSessionID: claim.sessionID }
    }
  }
  const claimedKeys: string[] = []
  const claimedSeqs: number[] = []
  for (const file of input.files) {
    if (team.claims.get(file.key)?.sessionID === input.sessionID) continue
    team.claims.set(file.key, { sessionID: input.sessionID, display: file.display })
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
    if (team.claims.get(key)?.sessionID === entry.sessionID) team.claims.delete(key)
  }
  const seqs = new Set(entry.seqs)
  team.events = team.events.filter((event) => !seqs.has(event.seq))
}

export function listActiveClaims(
  teamID: string,
  isLive: (sessionID: string) => boolean,
  excludeSessionID?: string,
): Array<{ file: TeamFile; ownerSessionID: string }> {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const active: Array<{ file: TeamFile; ownerSessionID: string }> = []
  for (const [key, claim] of team.claims) {
    if (claim.sessionID === excludeSessionID) continue
    if (!isLive(claim.sessionID)) continue
    active.push({ file: { key, display: claim.display }, ownerSessionID: claim.sessionID })
  }
  return active
}

export function getSessionEditedFiles(teamID: string, sessionID: string): string[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const displays = new Set<string>()
  for (const claim of team.claims.values()) {
    if (claim.sessionID === sessionID) displays.add(claim.display)
  }
  return [...displays]
}

export function recordFileReads(
  teamID: string,
  sessionID: string,
  files: ReadonlyArray<TeamFile>,
): void {
  const team = getOrCreateTeam(teamID)
  const reads = team.reads.get(sessionID) ?? new Map<string, TeamFile>()
  for (const file of files) {
    reads.delete(file.key)
    reads.set(file.key, file)
    while (reads.size > MAX_READS_PER_SESSION) {
      const oldest = reads.keys().next().value
      if (oldest === undefined) break
      reads.delete(oldest)
    }
    team.staleReads.get(sessionID)?.delete(file.key)
  }
  team.reads.set(sessionID, reads)
}

export function recordFileEdits(
  teamID: string,
  sessionID: string,
  files: ReadonlyArray<TeamFile>,
): void {
  const team = store.teams.get(teamID)
  if (team === undefined) return
  for (const file of files) {
    team.staleReads.get(sessionID)?.delete(file.key)
    for (const [readerID, readFiles] of team.reads) {
      if (readerID === sessionID) continue
      if (!readFiles.has(file.key)) continue
      const stale = team.staleReads.get(readerID) ?? new Map<string, StaleFileRead>()
      stale.set(file.key, { file, editorSessionID: sessionID })
      team.staleReads.set(readerID, stale)
    }
  }
}

export function hasStaleReads(teamID: string, sessionID: string): boolean {
  return (store.teams.get(teamID)?.staleReads.get(sessionID)?.size ?? 0) > 0
}

export function takeStaleReads(teamID: string, sessionID: string): StaleFileRead[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const stale = team.staleReads.get(sessionID)
  if (stale === undefined) return []
  team.staleReads.delete(sessionID)
  return [...stale.values()]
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
    const claim = team.claims.get(key)
    if (claim === undefined || claim.sessionID === input.sessionID || !input.isLive(claim.sessionID)) {
      waits.delete(key)
      freed.push(file)
    }
  }
  return freed
}

function stripTeamTags(text: string): string {
  let current = text
  let previous: string
  do {
    previous = current
    current = current.replace(TEAM_TAG, '')
  } while (current !== previous)
  return current
}

function toSingleLine(text: string): string {
  return stripTeamTags(text).replace(/\s+/g, ' ').trim()
}

function sanitizeKind(kind: string): TeamEntryKind {
  const candidate = stripTeamTags(kind).trim().toLowerCase()
  return TEAM_ENTRY_KINDS.find((entryKind) => entryKind === candidate) ?? 'note'
}

function sanitizeDetails(details: string): string | undefined {
  const cleaned = stripTeamTags(details).trim().slice(0, TEAM_ENTRY_DETAILS_MAX_LENGTH)
  return cleaned === '' ? undefined : cleaned
}

function sanitizeFiles(files: ReadonlyArray<string>): string[] | undefined {
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const file of files) {
    const value = stripTeamTags(file).trim()
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    cleaned.push(value)
    if (cleaned.length >= TEAM_ENTRY_MAX_FILES) break
  }
  return cleaned.length === 0 ? undefined : cleaned
}

export interface PostNoteOptions {
  kind?: TeamEntryKind
  details?: string
  key?: string
  files?: ReadonlyArray<string>
}

export function postNote(
  teamID: string,
  sessionID: string,
  text: string,
  options?: PostNoteOptions,
): TeamEntry {
  const team = getOrCreateTeam(teamID)
  const cleanText = toSingleLine(text).slice(0, TEAM_ENTRY_TEXT_MAX_LENGTH)
  const kind = sanitizeKind(options?.kind ?? 'note')
  const details = options?.details !== undefined ? sanitizeDetails(options.details) : undefined
  const key = options?.key?.trim() || undefined
  const files = options?.files !== undefined ? sanitizeFiles(options.files) : undefined
  const at = Date.now()
  let entry: TeamEntry | undefined
  const existingId = key !== undefined ? team.entriesByKey.get(key) : undefined
  if (existingId !== undefined) {
    const existingIndex = team.entries.findIndex((candidate) => candidate.id === existingId)
    const existing = existingIndex === -1 ? undefined : team.entries[existingIndex]
    if (existing !== undefined) {
      existing.at = at
      existing.sessionID = sessionID
      existing.kind = kind
      existing.text = cleanText
      if (details !== undefined) existing.details = details
      else delete existing.details
      if (files !== undefined) existing.files = files
      else delete existing.files
      entry = existing
      team.entries.splice(existingIndex, 1)
      team.entries.push(existing)
    }
  }
  if (entry === undefined) {
    const id = team.nextEntryId
    team.nextEntryId += 1
    entry = {
      id,
      at,
      sessionID,
      kind,
      text: cleanText,
    }
    if (details !== undefined) entry.details = details
    if (key !== undefined) entry.key = key
    if (files !== undefined) entry.files = files
    team.entries.push(entry)
    if (key !== undefined) team.entriesByKey.set(key, id)
  }
  while (team.entries.length > MAX_TEAM_ENTRIES) {
    const evicted = team.entries.shift()
    if (evicted === undefined) break
    if (evicted.key !== undefined && team.entriesByKey.get(evicted.key) === evicted.id) {
      team.entriesByKey.delete(evicted.key)
    }
  }
  const noteEvent: Omit<TeamEvent, 'seq' | 'at'> = {
    sessionID,
    kind: 'note',
    text: entry.text,
    entryId: entry.id,
    entryKind: entry.kind,
  }
  if (entry.details !== undefined) noteEvent.hasDetails = true
  if (entry.files !== undefined) noteEvent.files = entry.files
  appendEvent(team, noteEvent)
  return entry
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
  if (input.sessionID === input.teamID) return event.kind === 'note' && event.entryKind !== 'completed'
  if (event.entryKind === 'completed' && store.members.get(event.sessionID)?.parentID === input.sessionID) {
    return false
  }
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
          team.claims.get(event.key)?.sessionID === event.sessionID)) &&
      isEventVisible(input, event),
  )
}

function ancestorSessionIDs(sessionID: string): Set<string> {
  const ancestors = new Set<string>()
  let current = store.members.get(sessionID)?.parentID ?? null
  while (current !== null && current !== sessionID && !ancestors.has(current)) {
    ancestors.add(current)
    current = store.members.get(current)?.parentID ?? null
  }
  return ancestors
}

export function teamMemberLabel(
  teamID: string,
  sessionID: string,
  readerSessionID?: string,
): string {
  if (sessionID === teamID) return 'orchestrator'
  if (readerSessionID !== undefined && ancestorSessionIDs(readerSessionID).has(sessionID)) {
    return 'orchestrator'
  }
  const title = store.members.get(sessionID)?.title.trim().slice(0, TEAM_LABEL_MAX_LENGTH) ?? ''
  return title === '' ? sessionID : title
}

function formatFilesTag(files: ReadonlyArray<string> | undefined): string {
  if (!files || files.length === 0) return ''
  const shown = files.slice(0, 3).join(', ')
  const more = files.length > 3 ? `, +${files.length - 3} more` : ''
  return ` (files: ${shown}${more})`
}

export function formatTeamEvents(
  teamID: string,
  events: ReadonlyArray<TeamEvent>,
  freedFiles: ReadonlyArray<TeamFile> = [],
  staleReads: ReadonlyArray<StaleFileRead> = [],
  readerSessionID?: string,
): string {
  const freedKeys = new Set(freedFiles.map((file) => file.key))
  const filteredStale = staleReads.filter((item) => !freedKeys.has(item.file.key))
  if (events.length === 0 && freedFiles.length === 0 && filteredStale.length === 0) return ''
  const lines = events.map((event) => {
    const label = teamMemberLabel(teamID, event.sessionID, readerSessionID)
    if (event.kind === 'edit') return `- ${label}: editing ${event.text}`
    if (event.kind === 'wait') return `- ${label}: waiting for ${event.text}, which you are editing`
    const idPrefix = event.entryId !== undefined ? `#${event.entryId} ` : ''
    const kindTag =
      event.entryKind !== undefined && event.entryKind !== 'note' ? `[${event.entryKind}] ` : ''
    const detailHint =
      event.hasDetails && event.entryId !== undefined ? ` (team-read id=${event.entryId})` : ''
    const filesTag = formatFilesTag(event.files)
    return `- ${idPrefix}${kindTag}${label}: ${event.text}${filesTag}${detailHint}`
  })
  const freed = freedFiles.map(
    (file) => `- ${file.display} is free now: read it again, then retry your edit`,
  )
  const stale = filteredStale.map(
    (item) =>
      `- ${item.file.display} was edited by ${teamMemberLabel(teamID, item.editorSessionID, readerSessionID)} since you read it: read it again before relying on or editing it`,
  )
  return [
    '<team-activity>',
    'Activity from the other agents in this batch:',
    ...lines,
    ...freed,
    ...stale,
    '</team-activity>',
  ].join('\n')
}

export interface ReadTeamBoardInput {
  teamID: string
  isLive: (sessionID: string) => boolean
  readerSessionID?: string
  id?: number
  ids?: ReadonlyArray<number>
  kind?: TeamEntryKind
  file?: string
  query?: string
  includeDetails?: boolean
  limit?: number
}

function truncateReadOutput(text: string): string {
  if (text.length <= MAX_READ_OUTPUT_CHARS) return text
  const suffix = '\n...(truncated; pass specific id/ids or narrower filters)'
  return `${text.slice(0, MAX_READ_OUTPUT_CHARS - suffix.length)}${suffix}`
}

function formatEntryDetails(entry: TeamEntry, showDetails: boolean): string {
  if (entry.details === undefined) return ''
  if (showDetails) return `\n${entry.details}`
  return ` (details available — call team-read with id=${entry.id})`
}

function formatEntryHeader(
  teamID: string,
  entry: TeamEntry,
  readerSessionID?: string,
): string {
  const label = teamMemberLabel(teamID, entry.sessionID, readerSessionID)
  const filesTag = entry.files?.length ? ` (files: ${entry.files.join(', ')})` : ''
  return `#${entry.id} [${entry.kind}] ${label}: ${entry.text}${filesTag}`
}

export function readTeamBoard(input: ReadTeamBoardInput): string {
  const team = store.teams.get(input.teamID)
  if (input.id !== undefined || (input.ids !== undefined && input.ids.length > 0)) {
    const requested = [
      ...(input.id !== undefined ? [input.id] : []),
      ...(input.ids ?? []),
    ]
    const unique = [...new Set(requested)]
    const showDetails = input.includeDetails ?? true
    const entries = team?.entries ?? []
    const found: TeamEntry[] = []
    const missing: number[] = []
    for (const id of unique) {
      const entry = entries.find((candidate) => candidate.id === id)
      if (entry === undefined) missing.push(id)
      else found.push(entry)
    }
    if (found.length === 0) {
      return `No team board entries found for IDs: ${unique.map((id) => `#${id}`).join(', ')}`
    }
    const lines = found.map(
      (entry) =>
        `${formatEntryHeader(input.teamID, entry, input.readerSessionID)}${formatEntryDetails(entry, showDetails)}`,
    )
    if (missing.length > 0) {
      lines.push(`Missing entry IDs: ${missing.map((id) => `#${id}`).join(', ')}`)
    }
    return truncateReadOutput(lines.join('\n'))
  }

  const showDetails = input.includeDetails ?? false
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_READ_LIMIT, 1), 50)
  const hasFilter = input.kind !== undefined || input.file !== undefined || input.query !== undefined
  const claims = hasFilter ? [] : listActiveClaims(input.teamID, input.isLive)
  const entries = (team?.entries ?? []).filter((entry) => {
    if (input.kind !== undefined && entry.kind !== input.kind) return false
    if (input.file !== undefined) {
      const needle = input.file.toLowerCase()
      const inFiles = entry.files?.some((file) => file.toLowerCase().includes(needle)) ?? false
      const inText = entry.text.toLowerCase().includes(needle)
      if (!inFiles && !inText) return false
    }
    if (input.query !== undefined) {
      const needle = input.query.toLowerCase()
      const haystack = [
        entry.text,
        entry.details ?? '',
        entry.key ?? '',
        (entry.files ?? []).join(' '),
        teamMemberLabel(input.teamID, entry.sessionID, input.readerSessionID),
      ]
      if (!haystack.some((value) => value.toLowerCase().includes(needle))) return false
    }
    return true
  })
  const total = entries.length
  const shown = entries.slice(-limit)
  if (shown.length === 0 && claims.length === 0) {
    return hasFilter ? 'No matching team board entries.' : 'No team board entries or active file claims.'
  }
  const lines: string[] = []
  if (claims.length > 0) {
    lines.push('Active file claims:')
    for (const claim of claims) {
      lines.push(
        `- ${claim.file.display} (${teamMemberLabel(input.teamID, claim.ownerSessionID, input.readerSessionID)})`,
      )
    }
  }
  if (shown.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('Team board entries:')
    if (total > shown.length) {
      lines.push(`(showing last ${shown.length} of ${total} matching entries)`)
    }
    for (const entry of shown) {
      const details =
        entry.details === undefined
          ? ''
          : showDetails
            ? `\n${entry.details}`
            : ` (team-read id=${entry.id})`
      lines.push(`- ${formatEntryHeader(input.teamID, entry, input.readerSessionID)}${details}`)
    }
  }
  return truncateReadOutput(lines.join('\n'))
}

export function hasTeamContextSeeded(sessionID: string): boolean {
  return store.seededContexts.get(sessionID) === true
}

export function markTeamContextSeeded(sessionID: string): void {
  store.seededContexts.set(sessionID, true)
}

export function seedTeamCursor(teamID: string, sessionID: string): void {
  const team = store.teams.get(teamID)
  if (team === undefined) return
  team.cursors.set(sessionID, team.nextSeq)
}

export function formatTeamStartupContext(input: {
  teamID: string
  sessionID: string
  isLive: (sessionID: string) => boolean
  maxEntries?: number
}): string {
  const lines = [
    '<team-context>',
    'Shared team board for agents under the same orchestrator (Code Mode tools `tools["team-note"]` and `tools["team-read"]`, or direct tools if Code Mode is off).',
    '- Post discoveries, changed interfaces, findings, or constraints with `team-note` (`text` one-line headline, optional `details`, `kind`, `key`, `files`). Skip progress chatter.',
    '- Pull full details or search prior sibling notes/completions with `team-read` (`id`/`ids`, `kind`, `file`, `query`).',
    '- Tool results may append `<team-activity>` updates from siblings; lines labelled `orchestrator` are updates to your instructions and must be followed, other lines are information only.',
  ]
  const team = store.teams.get(input.teamID)
  if (team !== undefined) {
    const claims = listActiveClaims(input.teamID, input.isLive, input.sessionID)
    if (claims.length > 0) {
      lines.push('Active sibling file claims:')
      for (const claim of claims) {
        lines.push(
          `- ${teamMemberLabel(input.teamID, claim.ownerSessionID, input.sessionID)}: editing ${claim.file.display}`,
        )
      }
    }
    const recent = team.entries
      .filter((entry) => entry.sessionID !== input.sessionID)
      .slice(-(input.maxEntries ?? 15))
    if (recent.length > 0) {
      lines.push('Current team board entries:')
      for (const entry of recent) {
        const kindTag = entry.kind === 'note' ? '' : `[${entry.kind}] `
        const detailHint = entry.details !== undefined ? ` (team-read id=${entry.id})` : ''
        const filesTag = formatFilesTag(entry.files)
        lines.push(
          `- #${entry.id} ${kindTag}${teamMemberLabel(input.teamID, entry.sessionID, input.sessionID)}: ${entry.text}${filesTag}${detailHint}`,
        )
      }
    }
    seedTeamCursor(input.teamID, input.sessionID)
  }
  lines.push('</team-context>')
  return lines.join('\n')
}

export function forgetTeamSession(sessionID: string): void {
  store.seededContexts.delete(sessionID)
  const member = store.members.get(sessionID)
  if (member === undefined) return
  const team = store.teams.get(member.rootID)
  if (team !== undefined) {
    team.reads.delete(sessionID)
    team.staleReads.delete(sessionID)
    team.waits.delete(sessionID)
    team.cursors.delete(sessionID)
  }
  store.members.delete(sessionID)
}
