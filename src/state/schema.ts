import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const memberRoles = ['commander', 'explorer', 'executor', 'reviewer'] as const
export const memberRoleSchema = z.enum(memberRoles)
export type MemberRole = z.infer<typeof memberRoleSchema>

export const handoffKinds = ['work', 'supplement', 'ask', 'reply', 'report', 'blocked'] as const
export const specialistRoles = ['explorer', 'executor', 'reviewer'] as const
export const deliveryKinds = ['document', 'code', 'review'] as const

const id = z.string().min(1)
const plannedMember = z.strictObject({ childId: id })
const readyMember = plannedMember.extend({ messageId: id })
const initializingTeam = z.strictObject({
  state: z.literal('initializing'),
  members: z.partialRecord(memberRoleSchema, z.union([readyMember, plannedMember])),
  lastError: z.string().min(1).optional(),
})
const readyTeam = z.strictObject({
  state: z.literal('ready'),
  members: z.record(memberRoleSchema, readyMember),
})
const base = z.object({
  schemaVersion: z.literal(1),
  revision: z.int().positive(),
  rootSessionId: id,
  sessionId: id,
})

export const snapshotSchema = z.union([
  base.extend({
    role: z.literal('architect'),
    activeTask: z.boolean().optional(),
    team: z.discriminatedUnion('state', [initializingTeam, readyTeam]),
  }),
  base.extend({ role: memberRoleSchema }),
]).superRefine((state, context) => {
  if (state.role === 'architect') {
    const childIds = new Set<string>([state.sessionId])
    for (const entry of Object.values(state.team.members)) {
      if (childIds.has(entry.childId)) {
        context.addIssue({ code: 'custom', path: ['team', 'members'], message: `Duplicate member Session ${entry.childId}` })
      }
      childIds.add(entry.childId)
    }
  }
  if ((state.role === 'architect') !== (state.sessionId === state.rootSessionId)) {
    context.addIssue({ code: 'custom', path: ['rootSessionId'], message: 'Session does not match its team role' })
  }
})

export type Snapshot = z.infer<typeof snapshotSchema>

export const archTeamDomainSpec = defineDomain({
  name: 'arch_team',
  version: 1,
  layout: 'per-record',
  tables: { sessions: domainTable<SessionId, Snapshot>(snapshotSchema) },
})
