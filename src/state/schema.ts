import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const specialistRoles = ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const
export type SpecialistRole = (typeof specialistRoles)[number]
export const memberRoles = ['commander', ...specialistRoles] as const
export const memberRoleSchema = z.enum(memberRoles)
export type MemberRole = z.infer<typeof memberRoleSchema>
export const teamRoles = ['architect', ...memberRoles] as const
export const teamRoleSchema = z.enum(teamRoles)
export type TeamRole = z.infer<typeof teamRoleSchema>
export const rolePromptOverridesSchema = z.partialRecord(teamRoleSchema, z.string())
export type RolePromptOverrides = z.infer<typeof rolePromptOverridesSchema>

export const architectHandoffKinds = ['work', 'ask', 'reply'] as const
export const commanderHandoffKinds = ['ask', 'reply'] as const
export const deliveryKinds = ['document', 'research', 'code', 'review', 'operations'] as const
export type DeliveryKind = (typeof deliveryKinds)[number]
export const deliveryOwners: Readonly<Record<DeliveryKind, SpecialistRole>> = {
  document: 'explorer',
  research: 'searcher',
  code: 'executor',
  review: 'reviewer',
  operations: 'operator',
}
export const ledgerNodes = ['user', 'architect', ...memberRoles] as const
export const ledgerChannels = ['work', 'question', 'task', 'user'] as const
export const ledgerNodeSchema = z.enum(ledgerNodes)
export const ledgerChannelSchema = z.enum(ledgerChannels)
export type LedgerNode = z.infer<typeof ledgerNodeSchema>
export type LedgerChannel = z.infer<typeof ledgerChannelSchema>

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
  members: z.partialRecord(memberRoleSchema, readyMember),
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
    waitingUser: z.boolean().optional(),
    taskList: z.string().optional(),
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
    if (state.team.state === 'ready') {
      for (const role of memberRoles) {
        if (state.team.members[role] === undefined) {
          context.addIssue({ code: 'custom', path: ['team', 'members', role], message: `Missing fixed team member ${role}` })
        }
      }
    }
  }
  if ((state.role === 'architect') !== (state.sessionId === state.rootSessionId)) {
    context.addIssue({ code: 'custom', path: ['rootSessionId'], message: 'Session does not match its team role' })
  }
})

export type Snapshot = z.infer<typeof snapshotSchema>

const ledgerEntry = z.strictObject({
  node: ledgerNodeSchema,
  peer: ledgerNodeSchema,
  channel: ledgerChannelSchema,
  balance: z.int(),
})

export const checkpointStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  anchorTokens: z.number().int().nonnegative(),
  pending: z.boolean(),
  reanchor: z.boolean(),
  interrupted: z.array(z.strictObject({
    name: z.string().min(1),
    arguments: z.unknown(),
  })),
})

export type CheckpointState = z.infer<typeof checkpointStateSchema>

export const ledgerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().positive(),
  rootSessionId: id,
  entries: z.array(ledgerEntry),
}).superRefine((ledger, context) => {
  const keys = new Set<string>()
  for (const entry of ledger.entries) {
    const key = `${entry.node}:${entry.peer}:${entry.channel}`
    if (keys.has(key)) context.addIssue({ code: 'custom', path: ['entries'], message: `Duplicate ledger entry ${key}` })
    keys.add(key)
  }
})

export type Ledger = z.infer<typeof ledgerSchema>
export type LedgerEntry = z.infer<typeof ledgerEntry>

export const archTeamDomainSpec = defineDomain({
  name: 'arch_team',
  version: 1,
  layout: 'per-record',
  global: {
    schema: rolePromptOverridesSchema,
    initial: {},
  },
  tables: {
    sessions: domainTable<SessionId, Snapshot>(snapshotSchema),
    ledgers: domainTable<SessionId, Ledger>(ledgerSchema),
    checkpoints: domainTable<SessionId, CheckpointState>(checkpointStateSchema),
  },
})
