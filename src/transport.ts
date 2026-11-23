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
  }
}

export function readRecovery(message: UserMessage) {
  const source = message.source
  if (source.kind !== 'agent-message' && source.kind !== 'arch-team-recovery') return undefined
  const block = message.content[source.kind === 'agent-message' ? 1 : 0]
  if (block?.type !== 'text' || !block.text.startsWith(recoveryPrefix)) return undefined
  const raw = z.strictObject({ recoveryId: z.string(), workId: z.string(), listenerId: z.string() }).parse(JSON.parse(block.text.slice(recoveryPrefix.length)))
  return { ...raw, rootId: source.kind === 'agent-message' ? source.senderSessionId : source.rootId }
}

export function readReference(message: UserMessage) {
  // DSH places its sender label ahead of the caller's content.
  const block = message.content.length === 2 ? message.content[1] : undefined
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
