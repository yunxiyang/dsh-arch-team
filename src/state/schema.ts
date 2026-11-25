import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

export const memberRoles = ['commander', 'explorer', 'executor', 'reviewer'] as const
export const memberRoleSchema = z.enum(memberRoles)
export type MemberRole = z.infer<typeof memberRoleSchema>

const id = z.string().min(1)
export const handoffKinds = ['work', 'supplement', 'ask', 'reply', 'report', 'blocked'] as const
export const handoffKindSchema = z.enum(handoffKinds)
export const specialistRoles = ['explorer', 'executor', 'reviewer'] as const
export const deliveryKinds = ['document', 'code', 'review'] as const
export const deliveryKindSchema = z.enum(deliveryKinds)
export type DeliveryKind = z.infer<typeof deliveryKindSchema>
const workSchema = z.strictObject({ workId: id, startedAt: z.int(), endedAt: z.int().optional(),
  stopReason: z.enum(['finished', 'stopped', 'archived']).optional() })
const interactionSchema = z.strictObject({
  interactionId: id, workId: id, senderSessionId: id, targetSessionId: id,
  kind: z.enum([...handoffKinds, 'delegate', 'question', 'result', 'failure', 'member_reply']),
  content: z.string().min(1), createdAt: z.int(), callId: id,
  delivery: deliveryKindSchema.optional(),
  parentInteractionId: id.optional(), replyToInteractionId: id.optional(),
  attemptId: id, messageId: id.optional(),
  deliveryState: z.enum(['dispatching', 'accepted', 'failed', 'unknown', 'recorded']),
  error: z.string().optional(),
})
export const notificationSchema = z.strictObject({
  notificationId: id, peer: id, expected: z.int(), rootId: id, nodeId: id, text: id, state: z.enum(['pending', 'delivered']),
  messageId: id.optional(), type: z.enum(['user/message', 'agent-message']),
})
const listenerSchema = z.strictObject({
  listenerId: id, sessionId: id, workId: id, interactionId: id, peerSessionId: id,
  until: z.enum(['handoff', 'reply', 'member_outcome', 'user_request']), registeredTurn: z.int().positive(),
  registeredAfter: z.int().nonnegative(), status: z.enum(['active', 'triggered', 'cancelled']),
  triggerReason: z.string().optional(), triggeredAt: z.int().optional(), messageId: id.optional(),
  consumedAt: z.int().optional(), cancelledAt: z.int().optional(),
})
const userRequestSchema = z.strictObject({
  requestId: id, question: id, workId: id.optional(), parentInteractionId: id.optional(),
  registeredTurn: z.int().positive(), answer: id.optional(), userMessageId: id.optional(),
})
const recoverySchema = z.strictObject({
  recoveryId: id, listenerId: id.optional(), workId: id, interactionId: id, ownerSessionId: id, targetSessionId: id,
  targetTurn: z.int().nonnegative(), reason: id, createdAt: z.int(),
  purpose: z.enum(['deliver', 'resume', 'failure', 'member_reply']).optional(),
  messageId: id.optional(), error: z.string().optional(), handledAt: z.int().optional(),
})

/**
 * The user-side ledger cell key. The user is not a Session, so §6.5.9 R5 asks
 * how its cell is keyed. We use this reserved key: it can never collide with a
 * SessionId (the `user:` prefix is outside the `session-…` id space).
 */
export const USER_PEER_KEY = 'user:user'

/**
 * Per-node, per-peer signed ledger cell (§6.5.1).
 * `balance[node][peer] = received(peer) − sent(peer)`; any non-zero cell is an
 * unsettled debt. Stored as a flat record keyed by peer id so the durable shape
 * stays JSON-stable.
 */
const balanceSchema = z.record(id, z.int())

export type Interaction = z.infer<typeof interactionSchema>
export type Listener = z.infer<typeof listenerSchema>
export type Work = z.infer<typeof workSchema>
export type UserRequest = z.infer<typeof userRequestSchema>
export type Recovery = z.infer<typeof recoverySchema>
export type Balance = z.infer<typeof balanceSchema>
export type Notification = z.infer<typeof notificationSchema>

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
const base = z.strictObject({
  schemaVersion: z.literal(1),
  revision: z.int().positive(),
  rootSessionId: id,
  sessionId: id,
  interactions: z.array(interactionSchema).optional(),
  notifications: z.array(notificationSchema).optional(),
  listeners: z.array(listenerSchema).optional(),
  received: z.array(id).optional(),
  /**
   * §6.5.1 per-peer net balance for THIS node. Persisted in the same record as
   * `interactions` so a debit/credit lands in the very write that records the
   * interaction (§6.5.2 "same write" discipline — see R1 in §6.5.9).
   */
  balance: balanceSchema.optional(),
})

export const snapshotSchema = z.union([
  base.extend({ role: z.literal('architect'), team: z.discriminatedUnion('state', [initializingTeam, readyTeam]),
    works: z.array(workSchema).optional(), userRequests: z.array(userRequestSchema).optional(), recoveries: z.array(recoverySchema).optional() }),
  base.extend({ role: memberRoleSchema }),
]).superRefine((state, context) => {
  for (const interaction of state.interactions ?? []) {
    if (interaction.senderSessionId !== state.sessionId || interaction.targetSessionId === state.sessionId) {
      context.addIssue({ code: 'custom', path: ['interactions'], message: `Invalid owner for ${interaction.interactionId}` })
    }
  }
  const outgoingIds = new Set(state.interactions?.map(record => record.interactionId) ?? [])
  for (const listener of state.listeners ?? []) {
    if (listener.sessionId !== state.sessionId) {
      context.addIssue({ code: 'custom', path: ['listeners'], message: `Listener ${listener.listenerId} belongs to another Session` })
    }
  }
  for (const [field, ids] of [
    ['interactions', [...outgoingIds]],
    ['notifications', state.notifications?.map(record => record.notificationId)],
    ['listeners', state.listeners?.map(record => record.listenerId)],
    ['received', state.received],
  ] as const) {
    if (ids && new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', path: [field], message: 'Duplicate identifier' })
  }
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
