import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import type { Logger } from '../../types'

const planAmendmentRowSchema = z.object({
  id: z.number(),
  project_id: z.string(),
  loop_name: z.string(),
  source: z.string(),
  rationale: z.string(),
  applied_at_section: z.number(),
  sections_before: z.string(),
  sections_after: z.string(),
  created_at: z.number(),
})
const planAmendmentRowsSchema = z.array(planAmendmentRowSchema)

export interface PlanAmendmentRow {
  id: number
  projectId: string
  loopName: string
  source: string
  rationale: string
  appliedAtSection: number
  sectionsBefore: string
  sectionsAfter: string
  createdAt: number
}

export interface PlanAmendmentsRepo {
  insert(row: Omit<PlanAmendmentRow, 'id' | 'createdAt'>): void
  listForLoop(projectId: string, loopName: string): PlanAmendmentRow[]
  get(projectId: string, loopName: string, id: number): PlanAmendmentRow | null
}

const amendmentSectionSchema = z.object({
  index: z.number(),
  id: z.string().optional(),
  title: z.string(),
  content: z.string(),
})

export type AmendmentSection = z.infer<typeof amendmentSectionSchema>

export function parseAmendmentSections(json: string): AmendmentSection[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  const items = z.array(z.unknown()).safeParse(parsed)
  if (!items.success) return []
  const sections: AmendmentSection[] = []
  for (const entry of items.data) {
    const validated = amendmentSectionSchema.safeParse(entry)
    if (validated.success) sections.push(validated.data)
  }
  return sections
}

export function didAmendmentEditSection(
  amendment: Pick<PlanAmendmentRow, 'sectionsBefore' | 'sectionsAfter'>,
  sectionIndex: number,
): boolean {
  const before = parseAmendmentSections(amendment.sectionsBefore)
  const beforeSection = before.find((section) => section.index === sectionIndex)
  if (!beforeSection) return false
  const after = parseAmendmentSections(amendment.sectionsAfter)
  const afterSection = after.find((section) => section.index === sectionIndex)
  if (!afterSection) return true
  return afterSection.title !== beforeSection.title || afterSection.content !== beforeSection.content
}

export function summarizeAmendmentChanges(
  amendment: Pick<PlanAmendmentRow, 'sectionsBefore' | 'sectionsAfter'>,
): string {
  const before = parseAmendmentSections(amendment.sectionsBefore)
  const after = parseAmendmentSections(amendment.sectionsAfter)
  const changes: string[] = []
  const allHaveIds = before.every((section) => section.id !== undefined) && after.every((section) => section.id !== undefined)
  if (allHaveIds) {
    const beforeById = new Map<string, AmendmentSection>()
    for (const section of before) {
      if (section.id !== undefined) beforeById.set(section.id, section)
    }
    const afterById = new Map<string, AmendmentSection>()
    for (const section of after) {
      if (section.id !== undefined) afterById.set(section.id, section)
    }
    for (const section of before) {
      if (section.id === undefined) continue
      const updated = afterById.get(section.id)
      if (!updated) {
        changes.push(`removed section ${section.index + 1} (${section.id})`)
      } else if (updated.title !== section.title || updated.content !== section.content) {
        changes.push(`updated section ${updated.index + 1} (${section.id})`)
      }
    }
    for (const section of after) {
      if (section.id === undefined) continue
      if (!beforeById.has(section.id)) changes.push(`added section ${section.index + 1} (${section.id})`)
    }
    return changes.join('; ')
  }
  const afterByIndex = new Map(after.map((section) => [section.index, section]))
  const beforeIndexes = new Set(before.map((section) => section.index))
  for (const section of before) {
    const updated = afterByIndex.get(section.index)
    if (!updated) {
      changes.push(`removed section ${section.index + 1}`)
    } else if (updated.title !== section.title || updated.content !== section.content) {
      changes.push(`updated section ${section.index + 1}`)
    }
  }
  for (const section of after) {
    if (!beforeIndexes.has(section.index)) changes.push(`added section ${section.index + 1}`)
  }
  if (before.length !== after.length && changes.length > 0) {
    changes.push('section numbers may have shifted')
  }
  return changes.join('; ')
}

export function createPlanAmendmentsRepo(db: Database, _logger?: Logger): PlanAmendmentsRepo {
  const stmtInsert = db.prepare(`
    INSERT INTO plan_amendments (
      project_id, loop_name, source, rationale, applied_at_section, sections_before, sections_after, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtList = db.prepare(`
    SELECT id, project_id, loop_name, source, rationale, applied_at_section, sections_before, sections_after, created_at
    FROM plan_amendments
    WHERE project_id = ? AND loop_name = ?
    ORDER BY id ASC
  `)

  const stmtGet = db.prepare(`
    SELECT id, project_id, loop_name, source, rationale, applied_at_section, sections_before, sections_after, created_at
    FROM plan_amendments
    WHERE project_id = ? AND loop_name = ? AND id = ?
  `)

  function mapRow(row: z.infer<typeof planAmendmentRowSchema>): PlanAmendmentRow {
    return {
      id: row.id,
      projectId: row.project_id,
      loopName: row.loop_name,
      source: row.source,
      rationale: row.rationale,
      appliedAtSection: row.applied_at_section,
      sectionsBefore: row.sections_before,
      sectionsAfter: row.sections_after,
      createdAt: row.created_at,
    }
  }

  return {
    insert(row) {
      stmtInsert.run(
        row.projectId,
        row.loopName,
        row.source,
        row.rationale,
        row.appliedAtSection,
        row.sectionsBefore,
        row.sectionsAfter,
        Date.now(),
      )
    },

    listForLoop(projectId, loopName) {
      const rows = planAmendmentRowsSchema.parse(stmtList.all(projectId, loopName))
      return rows.map(mapRow)
    },

    get(projectId, loopName, id) {
      const row = planAmendmentRowSchema.nullish().parse(stmtGet.get(projectId, loopName, id))
      return row ? mapRow(row) : null
    },
  }
}
