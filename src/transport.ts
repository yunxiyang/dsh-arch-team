import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent, type UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type { Interaction, Recovery } from './state/schema.ts'

const prefix = 'arch-team/v1 '
const referenceSchema = z.strictObject({ rootId: z.string(), workId: z.string(), interactionId: z.string(), attemptId: z.string() })
const recoveryPrefix = 'arch-team/recovery/v2 '

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'arch-team-recovery': { kind: 'arch-team-recovery'; rootId: SessionId }
    /**
     * A self-contained net-balance notice (§6.5.3). Distinct from
     * `arch-team-recovery` because it references no interaction and therefore
     * must not enter the recovery-validation path in `admit()`.
     */
    'arch-team-ledger': { kind: 'arch-team-ledger'; rootId: SessionId }
  }
}

export const ledgerPrefix = 'arch-team/ledger/v2 '
const noticePrefix = 'arch-team-notice/v1 '

export function ledgerRequest(rootId: SessionId, nodeId: string, peer: string, expected: number, text: string) {
  return {
    source: { kind: 'arch-team-ledger' as const, rootId },
    content: [
      { type: 'text' as const, text: '系统账本通知: ' },
      { type: 'text' as const, text: ledgerPrefix + JSON.stringify({ nodeId, peer, expected, text }) },
    ],
  }
}

export function readLedger(message: UserMessage): { nodeId: string; peer: string; expected: number; text: string } | undefined {
  // Same-session delivery uses the custom source; subagent delivery wraps the
  // content in an `agent-message` relay and carries no session payload.
  if (message.source.kind !== 'arch-team-ledger' && message.source.kind !== 'agent-message') return undefined
  const block = message.content.find(item => item.type === 'text' && item.text.startsWith(ledgerPrefix))
  if (block?.type !== 'text') return undefined
  if (!block.text.startsWith(ledgerPrefix)) return undefined
  return z.strictObject({ nodeId: z.string(), peer: z.string(), expected: z.number().int(),
    text: z.string() }).parse(JSON.parse(block.text.slice(ledgerPrefix.length)))
}

export function readLedgerRelay(message: UserMessage): { nodeId: string; peer: string; expected: number; text: string } | undefined {
  if (message.source.kind !== 'agent-message') return undefined
  const block = message.content.find(item => item.type === 'text' && item.text.startsWith(noticePrefix))
  if (block?.type !== 'text') return undefined
  return z.strictObject({ nodeId: z.string(), peer: z.string(), expected: z.number().int(),
    text: z.string() }).parse(JSON.parse(block.text.slice(noticePrefix.length)))
}

export function readRecovery(message: UserMessage) {
  const source = message.source
  if (source.kind !== 'agent-message' && source.kind !== 'arch-team-recovery') return undefined
  const block = message.content.find(item => item.type === 'text' && item.text.startsWith(recoveryPrefix))
  if (block?.type !== 'text' || !block.text.startsWith(recoveryPrefix)) return undefined
  const raw = z.strictObject({ recoveryId: z.string(), workId: z.string(), listenerId: z.string() }).parse(JSON.parse(block.text.slice(recoveryPrefix.length)))
  return { ...raw, rootId: source.kind === 'agent-message' ? source.senderSessionId : source.rootId }
}

export function relayAsRecovery(rootId: SessionId, message: UserMessage): UserMessage {
  if (message.source.kind !== 'agent-message') return message
  const payload = message.content.find(item => item.type === 'text' && item.text.startsWith(recoveryPrefix))
  if (payload?.type !== 'text') return message
  return { ...message, source: { kind: 'arch-team-recovery', rootId }, content: [payload] }
}

export function readReference(message: UserMessage) {
  // DSH places its sender label ahead of the caller's content.
  const block = message.content.find(item => item.type === 'text' && item.text.startsWith(prefix))
  if (message.source.kind !== 'agent-message' || block?.type !== 'text' || !block.text.startsWith(prefix)) return undefined
  return { ...referenceSchema.parse(JSON.parse(block.text.slice(prefix.length))), senderId: message.source.senderSessionId }
}

export function receivedMessageIds(agent: Agent): Set<string> {
  return new Set(agent.session.snapshotEvents().flatMap(event => event.type === 'user/message' ? [event.data.id] : []))
}

const readyWaitSchema = z.object({ state: z.literal('ready'), interactionId: z.string() })

export function readyWaitResults(events: readonly SessionEvent[]): Map<string, string> {
  const calls = new Set<string>()
  const outcomes = new Map<string, string>()
  for (const event of events) {
    if (event.type === 'tool/call' && event.data.name === 'wait_for') calls.add(event.data.callId)
    if (event.type !== 'tool/result' || event.data.message.isError || !calls.has(event.data.message.toolCallId)) continue
    const block = event.data.message.content[0]
    if (block?.type !== 'text') continue
    let value: unknown
    try { value = JSON.parse(block.text) } catch { continue }
    const ready = readyWaitSchema.safeParse(value)
    if (ready.success) outcomes.set(event.data.message.toolCallId, ready.data.interactionId)
  }
  return outcomes
}

export function renderInteraction(message: UserMessage, interaction: Interaction): UserMessage {
  const relation = interaction.replyToInteractionId ?? interaction.parentInteractionId
  return { ...message, content: [{ type: 'text', text: [
    `Team ${interaction.kind} (${interaction.interactionId})`, `workId: ${interaction.workId}`,
    ...relation ? [`Related interaction: ${relation}`] : [], '', interaction.content,
  ].join('\n') }] }
}

export class TeamDeliveryReceiptError extends Error {}

export class Transport {
  constructor(private readonly ctx: Context) {}

  async recover(root: Agent, recovery: Recovery, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const content = [{ type: 'text' as const, text: recoveryPrefix + JSON.stringify({ recoveryId: recovery.recoveryId,
      workId: recovery.workId, listenerId: recovery.listenerId ?? recovery.interactionId }) }]
    const targetId = SessionId(recovery.targetSessionId)
    if (targetId !== root.id) {
      const messageId = await this.ctx.subagents.sendMessage(root, targetId, content, { signal })
      await this.confirmReceipt(targetId, messageId)
      return messageId
    }
    const message = createUserMessage({ source: { kind: 'arch-team-recovery', rootId: root.id }, content })
    root.followup(message)
    await this.confirmReceipt(targetId, message.id)
    return message.id
  }

  /**
   * Deliver a self-contained net-balance notice (§6.5.3).
   *
   * Unlike {@link recover}, this carries no `interactionId`: the ledger branch
   * fires precisely when there is a debt rather than a message, so there is no
   * interaction to re-deliver. `admit()` passes a plain user message through
   * untouched, which is exactly what this notice is.
   *
   * @param root - the architect whose ledger is unbalanced.
   * @param text - runtime facts only, already built by the ledger module.
   * @param signal - cancellation for the delivery.
   * @returns the delivered inbox message id.
   */
  async noticeLedger(root: Agent, targetId: SessionId, nodeId: string, peer: string, expected: number,
    text: string, signal: AbortSignal): Promise<{ messageId: string; type: 'user/message' | 'agent-message' }> {
    signal.throwIfAborted()
    const message = createUserMessage(ledgerRequest(root.id, nodeId, peer, expected, text))
    if (targetId === root.id) {
      root.followup(message)
      await this.confirmReceipt(targetId, message.id)
      return { messageId: message.id, type: 'user/message' }
    }
    const messageId = await this.ctx.subagents.sendMessage(root, targetId, [
      { type: 'text', text: '系统账本通知: ' },
      { type: 'text', text: `${noticePrefix}${JSON.stringify({ nodeId, peer, expected, text })}` },
    ], { signal })
    await this.confirmReceipt(targetId, messageId)
    return { messageId, type: 'agent-message' }
  }

  async deliverBusiness(root: Agent, targetId: SessionId, content: Parameters<Context['subagents']['sendMessage']>[2],
    signal: AbortSignal): Promise<string> {
    if (targetId === root.id) {
      const message = createUserMessage({ content, source: { kind: 'user' } })
      root.send(message, 'next-turn', true)
      await this.confirmReceipt(targetId, message.id)
      return message.id
    }
    const messageId = await this.ctx.subagents.sendMessage(root, targetId, content, { signal })
    await this.confirmReceipt(targetId, messageId)
    return messageId
  }

  async send(agent: Agent, rootId: string, interaction: Interaction, signal: AbortSignal): Promise<string> {
    const text = prefix + JSON.stringify({ rootId, workId: interaction.workId,
      interactionId: interaction.interactionId, attemptId: interaction.attemptId })
    const targetId = SessionId(interaction.targetSessionId)
    const messageId = await this.ctx.subagents.sendMessage(agent, targetId, [{ type: 'text', text }], { signal })
    await this.confirmReceipt(targetId, messageId)
    return messageId
  }

  private async confirmReceipt(targetId: SessionId, messageId: string): Promise<void> {
    try {
      const target = this.ctx.agents.get(targetId)
      if (target && !await this.ctx.sessions.flush(target.session)) throw new Error(`Session ${targetId}: no inbox durability listener`)
      const handle = await this.ctx.sessionPersistence.open(targetId, 'read')
      try {
        const { events } = await handle.read()
        if (!events.some(event => event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === messageId))) {
          throw new Error(`Session ${targetId}: inbox receipt ${messageId} is unconfirmed`)
        }
      } finally {
        await handle.close()
      }
    } catch (cause) {
      throw new TeamDeliveryReceiptError(`Session ${targetId}: could not confirm accepted inbox message ${messageId}`, { cause })
    }
  }
}
