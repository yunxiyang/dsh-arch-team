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
export const deliveryKinds = ['document', 'research', 'code', 'review', 'operations'] as const
export const deliveryKindSchema = z.enum(deliveryKinds)
export type DeliveryKind = (typeof deliveryKinds)[number]
export const deliveryOwners: Readonly<Record<DeliveryKind, SpecialistRole>> = {
  document: 'explorer',
  research: 'searcher',
  code: 'executor',
  review: 'reviewer',
  operations: 'operator',
}
export const ledgerNodes = ['user', 'architect', ...memberRoles] as const
export const teamLedgerChannels = ['work', 'task', 'blocking_question', 'async_question'] as const
export const ledgerChannels = [...teamLedgerChannels, 'user'] as const
export const ledgerNodeSchema = z.enum(ledgerNodes)
export const ledgerChannelSchema = z.enum(ledgerChannels)
export const teamLedgerChannelSchema = z.enum(teamLedgerChannels)
export type LedgerNode = z.infer<typeof ledgerNodeSchema>
export type LedgerChannel = z.infer<typeof ledgerChannelSchema>
export type TeamLedgerChannel = z.infer<typeof teamLedgerChannelSchema>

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

export const ledgerCorrectionSchema = z.strictObject({
  at: z.int().nonnegative(),
  by: ledgerNodeSchema,
  content: z.string(),
})

const interactionEndpoints = {
  channel: teamLedgerChannelSchema,
  from: ledgerNodeSchema,
  to: ledgerNodeSchema,
} as const

export const ledgerInteractionSchema = z.strictObject({
  ...interactionEndpoints,
  body: z.string(),
  delivery: deliveryKindSchema.nullable(),
  createdAt: z.int().nonnegative(),
  corrections: z.array(ledgerCorrectionSchema),
}).superRefine((interaction, context) => {
  if (interaction.from === interaction.to) {
    context.addIssue({ code: 'custom', path: ['to'], message: 'Interaction endpoints must differ' })
  }
  if (interaction.channel === 'task') {
    if (interaction.delivery === null) {
      context.addIssue({ code: 'custom', path: ['delivery'], message: 'Task interaction requires delivery kind' })
    }
  } else if (interaction.delivery !== null) {
    context.addIssue({ code: 'custom', path: ['delivery'], message: 'Only task interactions carry delivery kind' })
  }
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
  balanceRevision: z.int().positive(),
  rootSessionId: id,
  entries: z.array(ledgerEntry),
  interactions: z.array(ledgerInteractionSchema),
}).superRefine((ledger, context) => {
  const keys = new Set<string>()
  for (const entry of ledger.entries) {
    const key = `${entry.node}:${entry.peer}:${entry.channel}`
    if (keys.has(key)) context.addIssue({ code: 'custom', path: ['entries'], message: `Duplicate ledger entry ${key}` })
    keys.add(key)
  }
  const interactionKeys = new Set<string>()
  for (const interaction of ledger.interactions) {
    const key = `${interaction.channel}:${interaction.from}:${interaction.to}`
    if (interactionKeys.has(key)) {
      context.addIssue({ code: 'custom', path: ['interactions'], message: `Duplicate ledger interaction ${key}` })
    }
    interactionKeys.add(key)
  }
  assertLedgerState(ledger, context)
})

function assertLedgerState(ledger: z.infer<typeof ledgerSchema>, context: z.RefinementCtx): void {
  const entries = new Map(ledger.entries.map(entry => [`${entry.node}:${entry.peer}:${entry.channel}`, entry]))
  const paired = new Set<string>()
  for (const entry of ledger.entries) {
    const key = `${entry.node}:${entry.peer}:${entry.channel}`
    const reverseKey = `${entry.peer}:${entry.node}:${entry.channel}`
    const reverse = entries.get(reverseKey)
    if (reverse === undefined || reverse.balance !== -entry.balance) {
      context.addIssue({ code: 'custom', path: ['entries'], message: `Entry ${key} has no matching reverse` })
      continue
    }
    if (entry.balance !== 0) {
      if (paired.has(key)) continue
      paired.add(key)
      paired.add(reverseKey)
      if (entry.channel !== 'user' && Math.abs(entry.balance) !== 1) {
        context.addIssue({ code: 'custom', path: ['entries'], message: `Entry ${key} has balance ${entry.balance}` })
      }
      if (entry.channel === 'user' && !Number.isInteger(entry.balance)) {
        context.addIssue({ code: 'custom', path: ['entries'], message: `Entry ${key} has non-integer balance ${entry.balance}` })
      }
      if (!channelPeerAllowed(entry.channel, entry.node, entry.peer)) {
        context.addIssue({ code: 'custom', path: ['entries'], message: `Entry ${key} has an invalid channel route` })
      }
      if (entry.channel !== 'user') {
        const from = entry.balance > 0 ? entry.peer : entry.node
        const to = entry.balance > 0 ? entry.node : entry.peer
        if (!openingRouteAllowed(entry.channel, from, to)) {
          context.addIssue({ code: 'custom', path: ['entries'], message: `Entry ${key} has an invalid opening direction` })
        }
        if (!ledger.interactions.some(item => item.channel === entry.channel && item.from === from && item.to === to)) {
          context.addIssue({ code: 'custom', path: ['interactions'], message: `Missing interaction for ${entry.channel}:${from}:${to}` })
        }
      }
    }
  }
  for (const interaction of ledger.interactions) {
    const fromEntry = entries.get(`${interaction.from}:${interaction.to}:${interaction.channel}`)
    const toEntry = entries.get(`${interaction.to}:${interaction.from}:${interaction.channel}`)
    if (fromEntry === undefined || fromEntry.balance !== -1 || toEntry === undefined || toEntry.balance !== 1) {
      context.addIssue({ code: 'custom', path: ['interactions'], message: `Interaction ${interaction.channel}:${interaction.from}:${interaction.to} has no open balance` })
    }
    if (!openingRouteAllowed(interaction.channel, interaction.from, interaction.to)) {
      context.addIssue({ code: 'custom', path: ['interactions'], message: `Interaction ${interaction.channel}:${interaction.from}:${interaction.to} has an invalid route` })
    }
    if (interaction.channel === 'task'
      && interaction.delivery !== null
      && deliveryOwners[interaction.delivery] !== interaction.to) {
      context.addIssue({ code: 'custom', path: ['interactions'], message: `Interaction ${interaction.channel}:${interaction.from}:${interaction.to} has a mismatched delivery` })
    }
  }
}

function channelPeerAllowed(channel: LedgerChannel, a: string, b: string): boolean {
  if (channel === 'user') return (a === 'user' && b === 'architect') || (a === 'architect' && b === 'user')
  if (channel === 'work' || channel === 'async_question') return (a === 'architect' && b === 'commander') || (a === 'commander' && b === 'architect')
  return (a === 'commander' && (specialistRoles as readonly string[]).includes(b))
    || (b === 'commander' && (specialistRoles as readonly string[]).includes(a))
}

function openingRouteAllowed(channel: TeamLedgerChannel, from: string, to: string): boolean {
  if (channel === 'work') return from === 'architect' && to === 'commander'
  if (channel === 'task') return from === 'commander' && (specialistRoles as readonly string[]).includes(to)
  if (channel === 'blocking_question') return (specialistRoles as readonly string[]).includes(from) && to === 'commander'
  return (from === 'architect' && to === 'commander') || (from === 'commander' && to === 'architect')
}

export type Ledger = z.infer<typeof ledgerSchema>
export type LedgerEntry = z.infer<typeof ledgerEntry>
export type LedgerInteraction = z.infer<typeof ledgerInteractionSchema>
export type LedgerCorrection = z.infer<typeof ledgerCorrectionSchema>

/**
 * Storage-domain validates every stored ledger record at open time. Keep that
 * boundary permissive so an old/irregular record cannot reject the entire
 * domain (and unrelated sessions); StateStore validates the strict runtime
 * shape when a ledger is read or written.
 */
export const storedLedgerRecordSchema = z.record(z.string(), z.unknown())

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
    ledgers: domainTable<SessionId, Record<string, unknown>>(storedLedgerRecordSchema),
    checkpoints: domainTable<SessionId, CheckpointState>(checkpointStateSchema),
  },
})
