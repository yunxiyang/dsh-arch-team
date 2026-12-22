import {
  createUserMessage,
  type GenerateOptions,
  type RequestMessage,
  type ToolHistory,
} from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import {
  type EpochHeader,
  type Session,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'

export const architectTerminalKinds = [
  'reply_user',
  'waiting_user',
  'wait_team',
  'start_work',
  'ask_commander',
  'reply_commander',
  'team_finish',
  'team_stop',
] as const

export type ArchitectTerminalKind = (typeof architectTerminalKinds)[number]

export const architectRecoveryKinds = [...architectTerminalKinds, 'unknown'] as const
export type ArchitectRecoveryKind = (typeof architectRecoveryKinds)[number]

const displaySchema = z.strictObject({
  source: z.enum(['existing', 'supplement', 'none']),
  supplement: z.string().nullable(),
})

const decisionSchema = z.strictObject({
  kind: z.enum(architectRecoveryKinds),
  display: displaySchema,
  actionSupplement: z.string().nullable(),
  reason: z.string().nullable(),
})

export interface TerminalDisplayDecision {
  readonly source: 'existing' | 'supplement' | 'none'
  readonly supplement: string | null
}

export interface ArchitectRecoveryDecision {
  readonly kind: ArchitectRecoveryKind
  readonly display: TerminalDisplayDecision
  readonly actionSupplement: string | null
  readonly reason: string | null
}

export interface StoredTerminalIntent {
  readonly turn: number
  readonly kind: ArchitectTerminalKind
  readonly display: string | null
}

export interface TerminalAvailability {
  readonly teamReady: boolean
  readonly activeTask: boolean
  readonly taskListActive: number
  readonly openWork: boolean
  readonly openQuestion: boolean
  readonly openTeamInteraction: boolean
  readonly teamSettled: boolean
}

export interface TerminalOption {
  readonly kind: ArchitectRecoveryKind
  readonly description: string
}

export class TerminalContractError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'TerminalContractError'
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:dsh-arch-team/terminal': {
      turn: number
      kind: ArchitectTerminalKind
      display?: string
    }
    'plugin:dsh-arch-team/user-display': {
      turn: number
      step: number
      text: string
    }
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'arch-team-terminal-recovery': {
      kind: 'arch-team-terminal-recovery'
      form: 'notice'
      summary: string
    }
  }
}

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'arch-team-terminal-recovery': true
  }
}

export function terminalOptions(state: TerminalAvailability): TerminalOption[] {
  const options: TerminalOption[] = [
    { kind: 'reply_user', description: '回答用户，本轮不需要团队继续处理。' },
    { kind: 'waiting_user', description: '向用户提出当前问题，并等待真实用户输入。' },
  ]
  if (state.teamReady && !state.openWork && !state.openQuestion && state.taskListActive === 1) {
    options.push({
      kind: 'start_work',
      description: '把本次工作交给指挥官。',
    })
  }
  if (state.activeTask) {
    options.push({ kind: 'team_stop', description: '停止当前团队工作并结清本轮团队交互。' })
    if (state.openQuestion) {
      options.push({ kind: 'reply_commander', description: '回答指挥官当前等待的问题。' })
    } else {
      options.push({ kind: 'ask_commander', description: '向指挥官提出一个需要回答的问题。' })
      if (state.openTeamInteraction) {
        options.push({ kind: 'wait_team', description: '本轮不需要进一步动作，结束 turn 并等待团队后续。' })
      }
    }
    if (state.teamSettled) {
      options.push({ kind: 'team_finish', description: '团队交互已经全部结清，正常结束本次团队活动。' })
    }
  }
  options.push({ kind: 'unknown', description: '现有信息无法确定唯一终止目的，需要程序显式处理异常。' })
  return options
}

export function recoveryPrompt(input: {
  readonly turn: number
  readonly existingDisplay: string
  readonly options: readonly TerminalOption[]
}): string {
  const existing = input.existingDisplay.trim() === ''
    ? '最后一个 turn 没有用户可见的 assistant 文本。'
    : '最后一个 turn 已有用户可见的 assistant 文本，位于当前上下文末尾附近。'
  const allowedKinds = input.options.map(option => option.kind)
  const choices = input.options.map(option => `- ${option.kind}: ${option.description}`).join('\n')
  return [
    '这是插件注入的一次结构化判定请求，不是用户的新指令。',
    `架构师第 ${input.turn} 个 turn 已经结束，但最后一个 step 没有提交终止意图。`,
    '',
    '请根据当前完整上下文和本 turn 的实际行为，选择这次 turn 唯一的终止目的。',
    '只输出 JSON，不要 Markdown，不要解释，不要调用工具。',
    '',
    '当前可选择的终止目的：',
    choices,
    `kind 只能选择以下值之一：${allowedKinds.join(' | ')}。`,
    '',
    '用户可见信息的判定：',
    '- 先检查最后一个 turn 中最后一条用户可见的 assistant 文本。',
    '- source=existing：已有文本已经包含全部需要展示的信息，程序会直接复用已有文本。',
    '- source=supplement：已有信息不足，supplement 只写用户尚未看到的新增部分。',
    '- source=none：这次终止不需要额外的用户可见信息。',
    '已有文本状态：',
    existing,
    '',
    'actionSupplement 只承载终止动作本身缺少的新增信息。已有文本已经完整表达动作时填 null；',
    '需要追加动作信息时，只写追加部分，不重复已有用户可见文本。',
    'reason 仅在选择 unknown 时填写无法确定终止目的的原因，其他情况填 null。',
    '',
    '输出结构：',
    JSON.stringify({
      kind: allowedKinds.join(' | '),
      display: { source: 'existing | supplement | none', supplement: 'string | null' },
      actionSupplement: 'string | null',
      reason: 'string | null',
    }, null, 2),
  ].join('\n')
}

export function parseRecoveryDecision(
  raw: string,
  allowed: readonly ArchitectRecoveryKind[],
  existingDisplay: string,
): ArchitectRecoveryDecision {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new TerminalContractError('终止意图恢复没有返回 JSON object。', 'ARCH_TERMINAL_RESPONSE')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch (error: unknown) {
    throw new TerminalContractError('终止意图恢复返回了无效 JSON。', 'ARCH_TERMINAL_RESPONSE', { cause: error } as ErrorOptions)
  }
  const result = decisionSchema.safeParse(parsed)
  if (!result.success) {
    throw new TerminalContractError(
      `终止意图恢复不符合输出结构：${result.error.issues.map(issue => issue.message).join('; ')}`,
      'ARCH_TERMINAL_RESPONSE',
    )
  }
  const decision = result.data
  if (!allowed.includes(decision.kind)) {
    throw new TerminalContractError(
      `终止意图恢复选择了当前状态不允许的动作 ${decision.kind}。`,
      'ARCH_TERMINAL_UNAVAILABLE',
    )
  }
  const supplement = decision.display.supplement?.trim() || null
  if (decision.display.source === 'supplement' && supplement === null) {
    throw new TerminalContractError('终止意图恢复选择 supplement，但没有给出补充内容。', 'ARCH_TERMINAL_RESPONSE')
  }
  if (decision.display.source === 'existing' && existingDisplay.trim() === '') {
    throw new TerminalContractError('终止意图恢复选择 existing，但最后一个 turn 没有用户可见文本。', 'ARCH_TERMINAL_RESPONSE')
  }
  if (supplement !== null && normalizeText(supplement) === normalizeText(existingDisplay)) {
    throw new TerminalContractError('终止意图恢复重复输出了已有用户可见文本。', 'ARCH_TERMINAL_DUPLICATE')
  }
  const actionSupplement = decision.actionSupplement?.trim() || null
  if (actionSupplement !== null && supplement !== null
    && normalizeText(actionSupplement) === normalizeText(supplement)) {
    throw new TerminalContractError('终止意图恢复在 display 和 actionSupplement 中重复输出了同一段内容。', 'ARCH_TERMINAL_DUPLICATE')
  }
  if (decision.kind === 'unknown' && (decision.reason?.trim() ?? '') === '') {
    throw new TerminalContractError('终止意图恢复选择 unknown，但没有说明原因。', 'ARCH_TERMINAL_RESPONSE')
  }
  return {
    kind: decision.kind,
    display: {
      source: decision.display.source,
      supplement: decision.display.source === 'supplement' ? supplement : null,
    },
    actionSupplement,
    reason: decision.reason?.trim() || null,
  }
}

export function terminalIntentFor(agent: Agent, turn: number): StoredTerminalIntent | null {
  let found: StoredTerminalIntent | null = null
  for (const event of agent.session.snapshotEvents()) {
    const record = pluginRecordOf(event)
    if (record?.type === 'plugin:dsh-arch-team/terminal'
      && typeof record.data === 'object' && record.data !== null
      && 'turn' in record.data && record.data.turn === turn) {
      const data = record.data as { turn: number; kind: ArchitectTerminalKind; display?: string }
      found = {
        turn: data.turn,
        kind: data.kind,
        display: data.display ?? null,
      }
    }
  }
  return found
}

/**
 * A concluding tool does not cancel input already queued for the next step.
 * Re-stage that claimed batch so the current turn closes without another model
 * step and DSH claims the batch at the start of the next turn.
 */
export function terminalPreStepDecision(
  agent: Agent,
  turn: number,
  messages: readonly UserMessage[],
): PreStepDecision | null {
  if (terminalIntentFor(agent, turn) === null) return null
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    agent.inbox.prepend('next-step', messages[index]!)
  }
  return { kind: 'enter', messages: [] }
}

export function recordTerminalIntent(
  agent: Agent,
  turn: number,
  kind: ArchitectTerminalKind,
  display?: string | undefined,
): StoredTerminalIntent {
  const existing = terminalIntentFor(agent, turn)
  if (existing) {
    throw new TerminalContractError(
      `架构师第 ${turn} 个 turn 已经提交过终止意图 ${existing.kind}。`,
      'ARCH_TERMINAL_DUPLICATE',
    )
  }
  const text = display?.trim() || ''
  appendPluginRecord(agent.session, 'plugin:dsh-arch-team/terminal', {
    turn,
    kind,
    ...text === '' ? {} : { display: text },
  })
  return { turn, kind, display: text === '' ? null : text }
}

export function lastAssistantVisibleText(agent: Agent, turn: number): string {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message' || event.data.turn !== turn) continue
    const text = event.data.message.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text !== '') return text
  }
  return ''
}

export function visibleDisplay(
  decision: ArchitectRecoveryDecision,
  existingDisplay: string,
): string {
  switch (decision.display.source) {
    case 'existing': return existingDisplay.trim()
    case 'supplement': return decision.display.supplement?.trim() ?? ''
    case 'none': return ''
  }
}

export function actionContent(
  decision: ArchitectRecoveryDecision,
  existingDisplay: string,
): string {
  const displayIncrement = decision.display.source === 'supplement' ? decision.display.supplement : null
  return joinIncrements(existingDisplay, displayIncrement, decision.actionSupplement)
}

export function appendUserDisplay(agent: Agent, turn: number, text: string): void {
  const content = text.trim()
  if (content === '' || normalizeText(content) === normalizeText(lastAssistantVisibleText(agent, turn))) return
  const events = agent.session.snapshotEvents()
  let step = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if ((event?.type === 'step/start' || event?.type === 'step/end') && event.data.turn === turn) {
      step = event.data.step
      break
    }
  }
  appendPluginRecord(agent.session, 'plugin:dsh-arch-team/user-display', {
    turn,
    step,
    text: content,
  })
}

export function recoveryMessage(input: {
  readonly turn: number
  readonly existingDisplay: string
  readonly options: readonly TerminalOption[]
}) {
  return createUserMessage({
    content: [{ type: 'text', text: recoveryPrompt(input) }],
    source: {
      kind: 'arch-team-terminal-recovery',
      form: 'notice',
      summary: `Architect turn ${input.turn} ended without a terminal intent`,
    },
  })
}

export function terminalRecoveryRequest(input: {
  readonly header: EpochHeader | undefined
  readonly messages: readonly RequestMessage[]
  readonly toolHistory: ToolHistory
  readonly recovery: RequestMessage
  readonly sessionId: Session['id']
  readonly signal: AbortSignal
}): GenerateOptions {
  if (input.header === undefined) {
    throw new Error(`Session ${input.sessionId}: terminal recovery has no request header`)
  }
  return {
    ...input.header.config,
    messages: [...input.messages, input.recovery],
    toolHistory: input.toolHistory,
    ...input.header.tools === undefined ? {} : { tools: input.header.tools },
    sessionId: input.sessionId,
    signal: input.signal,
  }
}

function joinIncrements(existing: string, ...increments: readonly (string | null)[]): string {
  let result = existing.trim()
  const seen = new Set<string>()
  for (const increment of increments) {
    const text = increment?.trim() ?? ''
    if (text === '') continue
    const normalized = normalizeText(text)
    if (normalized === normalizeText(result) || seen.has(normalized)) continue
    seen.add(normalized)
    result = result === '' ? text : `${result}\n\n${text}`
  }
  return result
}

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}
