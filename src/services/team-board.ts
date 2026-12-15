import type { ForgeClient, Session, SessionStatusEntry } from '../client/port'
import type { TeamBoardRepo } from '../storage/repos/team-board-repo'
import type { Logger } from '../types'
import { errorMessage } from '../utils/error-message'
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

export const MAX_FILE_HISTORIES_PER_TEAM = 2000
export const MAX_EDITS_PER_FILE = 30
export const MAX_EDITED_FILES_PER_SESSION = 500
export const MAX_DISPLAYED_EDITS_PER_SIBLING = 10
export const MAX_DISPLAYED_EDITS_TOTAL = 40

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
  kind: 'note'
  text: string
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
  authorLabel?: string
  details?: string
  key?: string
  files?: string[]
}

export interface TeamFile {
  key: string
  display: string
}

export interface TeamFileEditRecord {
  rev: number
  at: number
  sessionID: string
}

export interface TeamFileHistory {
  display: string
  rev: number
  lastEditor: string
  lastEditAt: number
  edits: TeamFileEditRecord[]
}

export interface TeamFileReadState {
  file: TeamFile
  readRev: number
}

export interface StaleFileRead {
  file: TeamFile
  editorSessionIDs: string[]
}

export interface ActiveSiblingEdit {
  file: TeamFile
  editorSessionID: string
}

export interface Team {
  fileHistory: LRUCache<TeamFileHistory>
  reads: Map<string, Map<string, TeamFileReadState>>
  pendingStaleNotices: Map<string, Map<string, TeamFile>>
  editedFiles: Map<string, Map<string, TeamFile>>
  events: TeamEvent[]
  entries: TeamEntry[]
  entriesByKey: Map<string, number>
  nextEntryId: number
  nextSeq: number
  cursors: Map<string, number>
  hydrated: boolean
}

export interface TeamBoardRepoBinding {
  repo: TeamBoardRepo
  logger?: Logger
}

export interface TeamBoardStore {
  members: LRUCache<TeamMember>
  teams: LRUCache<Team>
  seededContexts: LRUCache<true>
  pendingReadRevs: LRUCache<Map<string, number>>
  emptyTeams: LRUCache<true>
  repos: TeamBoardRepoBinding[]
}

const MAX_TEAM_EVENTS = 100

const MAX_TEAM_ENTRIES = 100

const MAX_READS_PER_SESSION = 200

const TEAM_LABEL_MAX_LENGTH = 60

const DEFAULT_READ_LIMIT = 20

const MAX_READ_OUTPUT_CHARS = 12000

const TEAM_TAG = /<\s*\/?\s*team-(?:activity|context)\s*>/gi

const store = processShared('team-board.v7', () => ({
  members: new LRUCache<TeamMember>(1000),
  teams: new LRUCache<Team>(200),
  seededContexts: new LRUCache<true>(1000),
  pendingReadRevs: new LRUCache<Map<string, number>>(1000),
  emptyTeams: new LRUCache<true>(1000),
  repos: [],
}))

export function registerTeamBoardRepo(repo: TeamBoardRepo, logger?: Logger): () => void {
  const binding: TeamBoardRepoBinding = { repo, logger }
  store.repos.push(binding)
  store.emptyTeams.clear()
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const index = store.repos.indexOf(binding)
    if (index !== -1) store.repos.splice(index, 1)
    store.emptyTeams.clear()
  }
}

function activeRepoBinding(): TeamBoardRepoBinding | undefined {
  return store.repos[store.repos.length - 1]
}

function logRepoError(operation: string, teamID: string, reason: string, logger?: Logger): void {
  logger?.error(`[team] ${operation} failed for team ${teamID}: ${reason}`)
}

export function resetTeamBoard(): void {
  store.members.clear()
  store.teams.clear()
  store.seededContexts.clear()
  store.pendingReadRevs.clear()
  store.emptyTeams.clear()
  store.repos.length = 0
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
  return hydrateTeamIfPersisted(teamID) !== undefined
}

function createEmptyTeam(hydrated: boolean): Team {
  return {
    fileHistory: new LRUCache<TeamFileHistory>(MAX_FILE_HISTORIES_PER_TEAM),
    reads: new Map(),
    pendingStaleNotices: new Map(),
    editedFiles: new Map(),
    events: [],
    entries: [],
    entriesByKey: new Map(),
    nextEntryId: 1,
    nextSeq: 1,
    cursors: new Map(),
    hydrated,
  }
}

function populateTeamEntries(
  team: Team,
  records: ReturnType<TeamBoardRepo['listEntries']>,
): TeamEntry[] {
  const localEntries = team.entries.slice()
  team.entries = []
  team.entriesByKey.clear()

  let maxId = 0
  for (const record of records) {
    if (record.id > maxId) maxId = record.id
    const entry: TeamEntry = {
      id: record.id,
      at: record.at,
      sessionID: record.sessionID,
      kind: sanitizeKind(record.kind),
      text: record.text,
    }
    if (record.authorLabel !== undefined) entry.authorLabel = record.authorLabel
    if (record.details !== undefined) entry.details = record.details
    if (record.key !== undefined) entry.key = record.key
    if (record.files !== undefined) entry.files = record.files
    team.entries.push(entry)
    if (entry.key !== undefined) team.entriesByKey.set(entry.key, entry.id)
  }
  team.nextEntryId = Math.max(maxId + 1, 1)

  const toPersist: TeamEntry[] = []
  const remappedIds = new Map<number, number>()
  for (const local of localEntries) {
    const existingId = local.key !== undefined ? team.entriesByKey.get(local.key) : undefined
    if (existingId !== undefined) {
      const existingIndex = team.entries.findIndex((candidate) => candidate.id === existingId)
      const existing = existingIndex === -1 ? undefined : team.entries[existingIndex]
      if (existing !== undefined && local.at >= existing.at) {
        const merged: TeamEntry = { ...local, id: existing.id }
        team.entries.splice(existingIndex, 1)
        team.entries.push(merged)
        toPersist.push(merged)
      }
      if (local.id !== existingId) remappedIds.set(local.id, existingId)
      continue
    }
    const assignedId = team.nextEntryId
    team.nextEntryId += 1
    const reassigned: TeamEntry = { ...local, id: assignedId }
    team.entries.push(reassigned)
    if (reassigned.key !== undefined) team.entriesByKey.set(reassigned.key, reassigned.id)
    toPersist.push(reassigned)
    if (local.id !== assignedId) remappedIds.set(local.id, assignedId)
  }

  if (remappedIds.size > 0) {
    for (const event of team.events) {
      if (event.entryId === undefined) continue
      const mapped = remappedIds.get(event.entryId)
      if (mapped !== undefined) event.entryId = mapped
    }
  }

  team.entries.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.id - b.id))

  while (team.entries.length > MAX_TEAM_ENTRIES) {
    const evicted = team.entries.shift()
    if (evicted === undefined) break
    if (evicted.key !== undefined && team.entriesByKey.get(evicted.key) === evicted.id) {
      team.entriesByKey.delete(evicted.key)
    }
  }
  const kept = new Set(team.entries)
  return toPersist.filter((entry) => kept.has(entry))
}

function tryHydrateTeamEntries(teamID: string, team: Team): boolean {
  if (team.hydrated) return true
  const binding = activeRepoBinding()
  if (!binding) return true
  let records: ReturnType<TeamBoardRepo['listEntries']>
  try {
    records = binding.repo.listEntries(teamID)
  } catch (err) {
    logRepoError('listEntries', teamID, errorMessage(err), binding.logger)
    return false
  }
  const toPersist = populateTeamEntries(team, records)
  team.hydrated = true
  store.emptyTeams.delete(teamID)
  for (const entry of toPersist) {
    try {
      binding.repo.upsertEntry(teamID, entry, MAX_TEAM_ENTRIES)
    } catch (err) {
      logRepoError('upsertEntry', teamID, errorMessage(err), binding.logger)
    }
  }
  return true
}

function hydrateTeamIfPersisted(teamID: string): Team | undefined {
  const existing = store.teams.get(teamID)
  if (existing !== undefined) {
    if (!existing.hydrated) tryHydrateTeamEntries(teamID, existing)
    return existing
  }
  if (store.emptyTeams.get(teamID) === true) return undefined
  const binding = activeRepoBinding()
  if (!binding) return undefined
  let records: ReturnType<TeamBoardRepo['listEntries']>
  try {
    records = binding.repo.listEntries(teamID)
  } catch (err) {
    logRepoError('listEntries', teamID, errorMessage(err), binding.logger)
    return undefined
  }
  if (records.length === 0) {
    store.emptyTeams.set(teamID, true)
    return undefined
  }
  const team = createEmptyTeam(true)
  populateTeamEntries(team, records)
  store.teams.set(teamID, team)
  return team
}

function getOrCreateTeam(teamID: string): Team {
  const existing = store.teams.get(teamID)
  if (existing !== undefined) return existing
  if (store.emptyTeams.get(teamID) === true) {
    store.emptyTeams.delete(teamID)
    const team = createEmptyTeam(true)
    store.teams.set(teamID, team)
    return team
  }
  if (activeRepoBinding() === undefined) {
    const team = createEmptyTeam(false)
    store.teams.set(teamID, team)
    return team
  }
  const hydrated = hydrateTeamIfPersisted(teamID)
  if (hydrated !== undefined) return hydrated
  if (store.emptyTeams.get(teamID) === true) {
    store.emptyTeams.delete(teamID)
    const team = createEmptyTeam(true)
    store.teams.set(teamID, team)
    return team
  }
  const team = createEmptyTeam(false)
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

export function captureFileReadRevisions(
  teamID: string,
  callID: string,
  keys: ReadonlyArray<string>,
): void {
  const team = store.teams.get(teamID)
  const revs = new Map<string, number>()
  for (const key of keys) {
    revs.set(key, team?.fileHistory.get(key)?.rev ?? 0)
  }
  store.pendingReadRevs.set(callID, revs)
}

export function clearPendingReadRevisions(callID: string): void {
  store.pendingReadRevs.delete(callID)
}

function buildStaleRead(
  history: TeamFileHistory,
  file: TeamFile,
  baseRev: number,
  readerSessionID: string,
): StaleFileRead {
  const editors = new Set<string>()
  for (const edit of history.edits) {
    if (edit.rev > baseRev && edit.sessionID !== readerSessionID) editors.add(edit.sessionID)
  }
  return { file, editorSessionIDs: editors.size > 0 ? [...editors] : [history.lastEditor] }
}

export function recordFileReads(
  teamID: string,
  sessionID: string,
  files: ReadonlyArray<TeamFile>,
  callID?: string,
): void {
  const team = getOrCreateTeam(teamID)
  let captured: Map<string, number> | undefined
  if (callID !== undefined) {
    captured = store.pendingReadRevs.get(callID)
    store.pendingReadRevs.delete(callID)
  }
  const reads = team.reads.get(sessionID) ?? new Map<string, TeamFileReadState>()
  let pending = team.pendingStaleNotices.get(sessionID)
  for (const file of files) {
    const history = team.fileHistory.get(file.key)
    const currentRev = history?.rev ?? 0
    const readRev = captured?.get(file.key) ?? currentRev
    reads.delete(file.key)
    reads.set(file.key, { file, readRev })
    while (reads.size > MAX_READS_PER_SESSION) {
      const oldest = reads.keys().next().value
      if (oldest === undefined) break
      reads.delete(oldest)
    }
    if (
      history !== undefined &&
      readRev < currentRev &&
      history.edits.some((edit) => edit.rev > readRev && edit.sessionID !== sessionID)
    ) {
      if (pending === undefined) {
        pending = new Map<string, TeamFile>()
        team.pendingStaleNotices.set(sessionID, pending)
      }
      pending.set(file.key, file)
    } else {
      pending?.delete(file.key)
    }
  }
  if (pending !== undefined && pending.size === 0) team.pendingStaleNotices.delete(sessionID)
  team.reads.set(sessionID, reads)
}

export function recordFileEdits(
  teamID: string,
  sessionID: string,
  files: ReadonlyArray<TeamFile>,
): void {
  const team = getOrCreateTeam(teamID)
  for (const file of files) {
    const existing = team.fileHistory.get(file.key)
    const nextRev = (existing?.rev ?? 0) + 1
    const now = Date.now()
    const history: TeamFileHistory =
      existing ??
      {
        display: file.display,
        rev: 0,
        lastEditor: sessionID,
        lastEditAt: now,
        edits: [],
      }
    history.display = file.display
    history.rev = nextRev
    history.lastEditor = sessionID
    history.lastEditAt = now
    history.edits.push({ rev: nextRev, at: now, sessionID })
    if (history.edits.length > MAX_EDITS_PER_FILE) {
      history.edits.splice(0, history.edits.length - MAX_EDITS_PER_FILE)
    }
    team.fileHistory.set(file.key, history)

    const reads = team.reads.get(sessionID) ?? new Map<string, TeamFileReadState>()
    reads.delete(file.key)
    reads.set(file.key, { file, readRev: nextRev })
    while (reads.size > MAX_READS_PER_SESSION) {
      const oldest = reads.keys().next().value
      if (oldest === undefined) break
      reads.delete(oldest)
    }
    team.reads.set(sessionID, reads)
    const ownPending = team.pendingStaleNotices.get(sessionID)
    ownPending?.delete(file.key)
    if (ownPending !== undefined && ownPending.size === 0) team.pendingStaleNotices.delete(sessionID)

    const edited = team.editedFiles.get(sessionID) ?? new Map<string, TeamFile>()
    edited.delete(file.key)
    edited.set(file.key, file)
    while (edited.size > MAX_EDITED_FILES_PER_SESSION) {
      const oldest = edited.keys().next().value
      if (oldest === undefined) break
      edited.delete(oldest)
    }
    team.editedFiles.set(sessionID, edited)

    for (const [readerID, readFiles] of team.reads) {
      if (readerID === sessionID || readerID === teamID) continue
      if (!readFiles.has(file.key)) continue
      const stale = team.pendingStaleNotices.get(readerID) ?? new Map<string, TeamFile>()
      stale.set(file.key, file)
      team.pendingStaleNotices.set(readerID, stale)
    }
  }
}

export function findStaleFilesForWrite(input: {
  teamID: string
  sessionID: string
  files: ReadonlyArray<TeamFile>
  memberCreatedAt: number
}): StaleFileRead[] {
  const team = store.teams.get(input.teamID)
  if (team === undefined) return []
  const stale: StaleFileRead[] = []
  for (const file of input.files) {
    const history = team.fileHistory.get(file.key)
    if (history === undefined) continue
    const readState = team.reads.get(input.sessionID)?.get(file.key)
    if (readState !== undefined) {
      if (readState.readRev >= history.rev) continue
      const hasForeignEdit = history.edits.some(
        (edit) => edit.rev > readState.readRev && edit.sessionID !== input.sessionID,
      )
      if (!hasForeignEdit) continue
      stale.push(buildStaleRead(history, file, readState.readRev, input.sessionID))
      continue
    }
    const earliest = history.edits.find(
      (edit) => edit.at >= input.memberCreatedAt && edit.sessionID !== input.sessionID,
    )
    if (earliest === undefined) continue
    stale.push(buildStaleRead(history, file, earliest.rev - 1, input.sessionID))
  }
  return stale
}

export function hasPendingStaleNotices(teamID: string, sessionID: string): boolean {
  const team = store.teams.get(teamID)
  if (team === undefined) return false
  return (team.pendingStaleNotices.get(sessionID)?.size ?? 0) > 0
}

export function takeStaleReads(teamID: string, sessionID: string): StaleFileRead[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const pending = team.pendingStaleNotices.get(sessionID)
  if (pending === undefined || pending.size === 0) return []
  team.pendingStaleNotices.delete(sessionID)
  const result: StaleFileRead[] = []
  for (const [key, file] of pending) {
    const history = team.fileHistory.get(key)
    if (history === undefined) continue
    const readState = team.reads.get(sessionID)?.get(key)
    if (readState === undefined || readState.readRev >= history.rev) continue
    const hasForeignEdit = history.edits.some(
      (edit) => edit.rev > readState.readRev && edit.sessionID !== sessionID,
    )
    if (!hasForeignEdit) continue
    result.push(buildStaleRead(history, file, readState.readRev, sessionID))
  }
  return result
}

export function listActiveEdits(
  teamID: string,
  isLive: (sessionID: string) => boolean,
  excludeSessionID?: string,
): ActiveSiblingEdit[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const active: ActiveSiblingEdit[] = []
  for (const [sessionID, files] of team.editedFiles) {
    if (sessionID === excludeSessionID) continue
    if (!isLive(sessionID)) continue
    for (const file of files.values()) {
      active.push({ file, editorSessionID: sessionID })
    }
  }
  return active
}

export function getSessionEditedFiles(teamID: string, sessionID: string): string[] {
  const team = store.teams.get(teamID)
  if (team === undefined) return []
  const files = team.editedFiles.get(sessionID)
  if (files === undefined) return []
  const displays = new Set<string>()
  for (const file of files.values()) displays.add(file.display)
  return [...displays]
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
  const existingTeam = store.teams.get(teamID)
  const team = existingTeam ?? getOrCreateTeam(teamID)
  if (activeRepoBinding() !== undefined && !team.hydrated) {
    if (existingTeam === undefined || !tryHydrateTeamEntries(teamID, team)) {
      throw new Error(`Failed to load team board for ${teamID}`)
    }
  }
  const cleanText = toSingleLine(text).slice(0, TEAM_ENTRY_TEXT_MAX_LENGTH)
  const kind = sanitizeKind(options?.kind ?? 'note')
  const details = options?.details !== undefined ? sanitizeDetails(options.details) : undefined
  const key = options?.key?.trim() || undefined
  const files = options?.files !== undefined ? sanitizeFiles(options.files) : undefined
  let authorLabel: string | undefined
  if (sessionID !== teamID) {
    const label = truncateMemberLabel(store.members.get(sessionID)?.title ?? '')
    if (label !== '') authorLabel = label
  }
  const at = Date.now()
  let entry: TeamEntry | undefined
  const existingId = key !== undefined ? team.entriesByKey.get(key) : undefined
  if (existingId !== undefined) {
    const existingIndex = team.entries.findIndex((candidate) => candidate.id === existingId)
    const existing = existingIndex === -1 ? undefined : team.entries[existingIndex]
    if (existing !== undefined) {
      const previousSessionID = existing.sessionID
      existing.at = at
      existing.sessionID = sessionID
      existing.kind = kind
      existing.text = cleanText
      if (authorLabel !== undefined) existing.authorLabel = authorLabel
      else if (previousSessionID !== sessionID || sessionID === teamID) delete existing.authorLabel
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
    if (authorLabel !== undefined) entry.authorLabel = authorLabel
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
  const binding = activeRepoBinding()
  if (binding !== undefined) {
    try {
      binding.repo.upsertEntry(teamID, entry, MAX_TEAM_ENTRIES)
    } catch (err) {
      logRepoError('upsertEntry', teamID, errorMessage(err), binding.logger)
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
  if (input.sessionID === input.teamID) return event.entryKind !== 'completed'
  if (event.entryKind === 'completed' && store.members.get(event.sessionID)?.parentID === input.sessionID) {
    return false
  }
  return true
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
  return taken.filter((event) => event.at >= input.since && isEventVisible(input, event))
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

export function truncateMemberLabel(
  raw: string,
  maxLength = TEAM_LABEL_MAX_LENGTH,
): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLength) return clean
  if (maxLength <= 1) return clean.slice(0, maxLength)
  const limit = maxLength - 1
  let cut = clean.slice(0, limit)
  const nextChar = clean[limit]
  if (nextChar !== undefined && !/\s/.test(nextChar)) {
    const breakAt = Math.max(cut.lastIndexOf(' '), cut.lastIndexOf('/'))
    if (breakAt >= Math.floor(maxLength / 2)) {
      cut = cut.slice(0, breakAt)
    }
  }
  const trimmed = cut.replace(/[\s,;:.\-–—/|([{]+$/, '')
  const base = trimmed === '' ? clean.slice(0, limit).trimEnd() : trimmed
  return `${base}…`
}

export function teamMemberLabel(
  teamID: string,
  sessionID: string,
  readerSessionID?: string,
  fallbackLabel?: string,
): string {
  if (sessionID === teamID) return 'orchestrator'
  if (readerSessionID !== undefined && ancestorSessionIDs(readerSessionID).has(sessionID)) {
    return 'orchestrator'
  }
  const title = truncateMemberLabel(store.members.get(sessionID)?.title ?? '')
  if (title !== '') return title
  if (fallbackLabel !== undefined && fallbackLabel.trim() !== '') {
    return truncateMemberLabel(fallbackLabel)
  }
  return sessionID
}

function formatActiveEditsLines(input: {
  teamID: string
  edits: ReadonlyArray<ActiveSiblingEdit>
  readerSessionID?: string
  formatItem: (fileDisplay: string, label: string) => string
  formatSiblingMore: (count: number, label: string) => string
}): string[] {
  const bySibling = new Map<string, TeamFile[]>()
  for (const edit of input.edits) {
    const files = bySibling.get(edit.editorSessionID)
    if (files === undefined) bySibling.set(edit.editorSessionID, [edit.file])
    else files.push(edit.file)
  }
  const lines: string[] = []
  let shownFiles = 0
  let hiddenOtherSiblings = 0
  for (const [editorSessionID, files] of bySibling) {
    const remaining = MAX_DISPLAYED_EDITS_TOTAL - shownFiles
    if (remaining <= 0) {
      hiddenOtherSiblings += files.length
      continue
    }
    const limit = Math.min(MAX_DISPLAYED_EDITS_PER_SIBLING, remaining)
    const shown = files.slice(-limit)
    const omitted = files.length - shown.length
    const label = teamMemberLabel(input.teamID, editorSessionID, input.readerSessionID)
    for (const file of shown) lines.push(input.formatItem(file.display, label))
    shownFiles += shown.length
    if (omitted > 0) lines.push(input.formatSiblingMore(omitted, label))
  }
  if (hiddenOtherSiblings > 0) {
    lines.push(
      `- (+${hiddenOtherSiblings} more edited ${hiddenOtherSiblings === 1 ? 'file' : 'files'} from other active siblings)`,
    )
  }
  return lines
}

function formatFilesTag(files: ReadonlyArray<string> | undefined): string {
  if (!files || files.length === 0) return ''
  const shown = files.slice(0, 3).join(', ')
  const more = files.length > 3 ? `, +${files.length - 3} more` : ''
  return ` (files: ${shown}${more})`
}

function editorLabels(
  teamID: string,
  editorSessionIDs: ReadonlyArray<string>,
  readerSessionID?: string,
): string {
  return editorSessionIDs
    .map((sessionID) => teamMemberLabel(teamID, sessionID, readerSessionID))
    .join(', ')
}

export function formatStaleWriteError(input: {
  teamID: string
  tool: string
  staleFiles: ReadonlyArray<StaleFileRead>
  readerSessionID?: string
}): string {
  if (input.staleFiles.length === 0) return ''
  if (input.staleFiles.length === 1) {
    const item = input.staleFiles[0]
    const editors = editorLabels(input.teamID, item.editorSessionIDs, input.readerSessionID)
    return `Refusing to ${input.tool} ${item.file.display}: edited by ${editors} since you last read it. Re-read the file (or the section you are editing) and retry — the file is not locked.`
  }
  const lines = [
    `Refusing to ${input.tool}: files edited by siblings since you last read them. Re-read them and retry — none of these files are locked.`,
  ]
  for (const item of input.staleFiles) {
    const editors = editorLabels(input.teamID, item.editorSessionIDs, input.readerSessionID)
    lines.push(`- ${item.file.display} (edited by ${editors})`)
  }
  return lines.join('\n')
}

export function formatTeamEvents(
  teamID: string,
  events: ReadonlyArray<TeamEvent>,
  staleReads: ReadonlyArray<StaleFileRead> = [],
  readerSessionID?: string,
): string {
  if (events.length === 0 && staleReads.length === 0) return ''
  const lines = events.map((event) => {
    const label = teamMemberLabel(teamID, event.sessionID, readerSessionID)
    const idPrefix = event.entryId !== undefined ? `#${event.entryId} ` : ''
    const kindTag =
      event.entryKind !== undefined && event.entryKind !== 'note' ? `[${event.entryKind}] ` : ''
    const detailHint =
      event.hasDetails && event.entryId !== undefined ? ` (team-read id=${event.entryId})` : ''
    const filesTag = formatFilesTag(event.files)
    return `- ${idPrefix}${kindTag}${label}: ${event.text}${filesTag}${detailHint}`
  })
  for (const item of staleReads) {
    const editors = editorLabels(teamID, item.editorSessionIDs, readerSessionID)
    lines.push(
      `- ${item.file.display} was edited by ${editors} since you read it: re-read before relying on or editing it`,
    )
  }
  if (lines.length === 0) return ''
  return [
    '<team-activity>',
    'Activity from the other agents in this batch:',
    ...lines,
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
  const label = teamMemberLabel(teamID, entry.sessionID, readerSessionID, entry.authorLabel)
  const filesTag = entry.files?.length ? ` (files: ${entry.files.join(', ')})` : ''
  return `#${entry.id} [${entry.kind}] ${label}: ${entry.text}${filesTag}`
}

export function readTeamBoard(input: ReadTeamBoardInput): string {
  const team = hydrateTeamIfPersisted(input.teamID)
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
  const edits = hasFilter ? [] : listActiveEdits(input.teamID, input.isLive)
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
        teamMemberLabel(input.teamID, entry.sessionID, input.readerSessionID, entry.authorLabel),
      ]
      if (!haystack.some((value) => value.toLowerCase().includes(needle))) return false
    }
    return true
  })
  const total = entries.length
  const shown = entries.slice(-limit)
  if (shown.length === 0 && edits.length === 0) {
    return hasFilter ? 'No matching team board entries.' : 'No team board entries or active sibling edits.'
  }
  const lines: string[] = []
  if (edits.length > 0) {
    lines.push('Recently edited files (active siblings):')
    lines.push(
      ...formatActiveEditsLines({
        teamID: input.teamID,
        edits,
        readerSessionID: input.readerSessionID,
        formatItem: (fileDisplay, label) => `- ${fileDisplay} (${label})`,
        formatSiblingMore: (count, label) =>
          `- +${count} more edited ${count === 1 ? 'file' : 'files'} (${label})`,
      }),
    )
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
  maxEntries?: number
}): string {
  const lines = [
    '<team-context>',
    'Shared team board for agents under the same orchestrator (Code Mode tools `tools["team-note"]` and `tools["team-read"]`, or direct tools if Code Mode is off).',
    '- Post discoveries, changed interfaces, findings, or constraints with `team-note` (`text` one-line headline, optional `details`, `kind`, `key`, `files`). Skip progress chatter.',
    '- Pull full details, active sibling edits, or prior sibling notes/completions with `team-read` (`id`/`ids`, `kind`, `file`, `query`, or no args for an overview).',
    '- Files are never locked across turns; stale writes are refused immediately so you can re-read and retry without waiting. Never use `sleep` to wait on siblings.',
    '- Tool results may append `<team-activity>` updates from siblings; lines labelled `orchestrator` are updates to your instructions and must be followed, other lines are information only.',
  ]
  const team = hydrateTeamIfPersisted(input.teamID)
  if (team !== undefined) {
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
          `- #${entry.id} ${kindTag}${teamMemberLabel(input.teamID, entry.sessionID, input.sessionID, entry.authorLabel)}: ${entry.text}${filesTag}${detailHint}`,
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
  for (const [, team] of store.teams.snapshot()) {
    team.reads.delete(sessionID)
    team.pendingStaleNotices.delete(sessionID)
    team.editedFiles.delete(sessionID)
    team.cursors.delete(sessionID)
  }
  store.members.delete(sessionID)
  store.teams.delete(sessionID)
  store.emptyTeams.delete(sessionID)
  const binding = activeRepoBinding()
  if (binding !== undefined) {
    try {
      binding.repo.deleteTeam(sessionID)
    } catch (err) {
      logRepoError('deleteTeam', sessionID, errorMessage(err), binding.logger)
    }
  }
}
