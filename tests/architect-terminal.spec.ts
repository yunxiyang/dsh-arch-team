import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  ReasoningEffortId,
  createAssistantMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it, vi } from 'vitest'
import {
  actionContent,
  appendUserDisplay,
  parseRecoveryDecision,
  recordTerminalIntent,
  recoveryPrompt,
  terminalRecoveryRequest,
  terminalIntentFor,
  terminalOptions,
  terminalPreStepDecision,
  type ArchitectRecoveryDecision,
} from '../src/architect-terminal.ts'

function agentWith(session: Session): Agent {
  return {
    id: session.id,
    session,
    model: {
      current: () => ({ provider: 'mock', model: 'mock' }),
      select: () => undefined,
    },
  } as unknown as Agent
}

function createSession(id: string): Session {
  const sessionId = SessionId(id)
  const data = new ArraySessionData(
    checkSessionLog(sessionId, undefined, undefined, undefined, 'snapshot'),
    {} as SessionDataService,
  )
  return Session.fromData(data, { mode: 'create' })
}

function decision(overrides: Partial<ArchitectRecoveryDecision> = {}): ArchitectRecoveryDecision {
  return {
    kind: 'reply_user',
    display: { source: 'existing', supplement: null },
    actionSupplement: null,
    reason: null,
    ...overrides,
  }
}

describe('architect terminal contract', () => {
  it('offers only terminal intents that fit the current team state', () => {
    const idle = terminalOptions({
      teamReady: true,
      activeTask: false,
      taskListActive: 1,
      openWork: false,
      openQuestion: false,
      openTeamInteraction: false,
      teamSettled: true,
    }).map(option => option.kind)
    expect(idle).toEqual(['reply_user', 'waiting_user', 'start_work', 'unknown'])

    const waitingForQuestion = terminalOptions({
      teamReady: true,
      activeTask: true,
      taskListActive: 1,
      openWork: true,
      openQuestion: true,
      openTeamInteraction: true,
      teamSettled: false,
    }).map(option => option.kind)
    expect(waitingForQuestion).toEqual([
      'reply_user',
      'waiting_user',
      'team_stop',
      'reply_commander',
      'unknown',
    ])

    const waitingOnCommander = terminalOptions({
      teamReady: true,
      activeTask: true,
      taskListActive: 1,
      openWork: true,
      openQuestion: false,
      openTeamInteraction: true,
      teamSettled: false,
    }).map(option => option.kind)
    expect(waitingOnCommander).toContain('wait_team')

    const noActiveTask = terminalOptions({
      teamReady: true,
      activeTask: false,
      taskListActive: 0,
      openWork: false,
      openQuestion: false,
      openTeamInteraction: false,
      teamSettled: true,
    }).map(option => option.kind)
    expect(noActiveTask).not.toContain('start_work')
  })

  it('accepts existing display without asking the model to repeat it', () => {
    const parsed = parseRecoveryDecision(JSON.stringify({
      kind: 'waiting_user',
      display: { source: 'existing', supplement: null },
      actionSupplement: null,
      reason: null,
    }), ['waiting_user'], '请确认是否继续')
    expect(parsed.display).toEqual({ source: 'existing', supplement: null })
  })

  it('accepts one incremental display supplement and rejects duplicate text', () => {
    const parsed = parseRecoveryDecision(JSON.stringify({
      kind: 'waiting_user',
      display: { source: 'supplement', supplement: '是否确认删除 dsh.client？' },
      actionSupplement: null,
      reason: null,
    }), ['waiting_user'], '我需要你确认一下。')
    expect(parsed.display.supplement).toBe('是否确认删除 dsh.client？')

    expect(() => parseRecoveryDecision(JSON.stringify({
      kind: 'waiting_user',
      display: { source: 'supplement', supplement: '我需要你确认一下。' },
      actionSupplement: null,
      reason: null,
    }), ['waiting_user'], '我需要你确认一下。')).toThrow(/重复输出/)

    expect(() => parseRecoveryDecision(JSON.stringify({
      kind: 'start_work',
      display: { source: 'supplement', supplement: '部署后检查 /api/health。' },
      actionSupplement: '部署后检查 /api/health。',
      reason: null,
    }), ['start_work'], '完成部署。')).toThrow(/display 和 actionSupplement/)
  })

  it('requires a reason for unknown and rejects unavailable actions', () => {
    expect(() => parseRecoveryDecision(JSON.stringify({
      kind: 'unknown',
      display: { source: 'none', supplement: null },
      actionSupplement: null,
      reason: null,
    }), ['unknown'], '')).toThrow(/没有说明原因/)

    expect(() => parseRecoveryDecision(JSON.stringify({
      kind: 'team_finish',
      display: { source: 'none', supplement: null },
      actionSupplement: null,
      reason: null,
    }), ['reply_user', 'unknown'], '')).toThrow(/不允许/)
  })

  it('does not repeat existing user-visible text in the recovery prompt', () => {
    const prompt = recoveryPrompt({
      turn: 8,
      existingDisplay: '这是一段用户已经看过的正文',
      options: terminalOptions({
        teamReady: true,
        activeTask: false,
        taskListActive: 0,
        openWork: false,
        openQuestion: false,
        openTeamInteraction: false,
        teamSettled: true,
      }),
    })
    expect(prompt).not.toContain('这是一段用户已经看过的正文')
    expect(prompt).toContain('位于当前上下文末尾附近')
  })

  it('lists only terminal intents available in the current state', () => {
    const prompt = recoveryPrompt({
      turn: 9,
      existingDisplay: '我已经回答了指挥官的问题。',
      options: terminalOptions({
        teamReady: true,
        activeTask: true,
        taskListActive: 1,
        openWork: true,
        openQuestion: true,
        openTeamInteraction: true,
        teamSettled: false,
      }),
    })

    expect(prompt).toContain('reply_commander')
    expect(prompt).not.toContain('wait_team')
    expect(prompt).not.toContain('start_work')
  })

  it('merges only an action increment for team delivery', () => {
    expect(actionContent(decision({ actionSupplement: '部署后检查 /api/health。' }), '完成部署。'))
      .toBe('完成部署。\n\n部署后检查 /api/health。')
    expect(actionContent(decision({ actionSupplement: null }), '完成部署。')).toBe('完成部署。')
    expect(actionContent(decision({
      display: { source: 'supplement', supplement: '部署后检查 /api/health。' },
    }), '完成部署。')).toBe('完成部署。\n\n部署后检查 /api/health。')
  })

  it('reuses the normal request envelope for terminal recovery', () => {
    const headerTool = {
      name: 'reply_user',
      description: 'reply to the user',
      parameters: { type: 'object' as const, properties: {} },
    }
    const prior = createUserMessage({
      content: [{ type: 'text', text: 'existing context' }],
      source: { kind: 'user' },
    })
    const recovery = createUserMessage({
      content: [{ type: 'text', text: 'recover terminal intent' }],
      source: {
        kind: 'arch-team-terminal-recovery',
        form: 'notice',
        summary: 'terminal recovery',
      },
    })
    const request = terminalRecoveryRequest({
      header: {
        config: {
          provider: 'gpt',
          model: 'gpt-test',
          reasoningEffort: ReasoningEffortId('high'),
          maxTokens: 128_000,
        },
        tools: [headerTool],
      },
      messages: [prior],
      toolHistory: { tools: [headerTool], updates: [] },
      recovery,
      sessionId: SessionId('terminal-request'),
      signal: new AbortController().signal,
    })

    expect(request).toMatchObject({
      provider: 'gpt',
      model: 'gpt-test',
      reasoningEffort: ReasoningEffortId('high'),
      maxTokens: 128_000,
      tools: [headerTool],
      toolHistory: { tools: [headerTool], updates: [] },
      messages: [prior, recovery],
      sessionId: SessionId('terminal-request'),
    })
    expect(request).not.toHaveProperty('temperature')
    expect(request).not.toHaveProperty('purpose')
  })

  it('records one terminal intent per turn and appends a non-model display after turn end', () => {
    const session = createSession('terminal-record')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text: '我先确认当前状态。' }],
        source: { provider: 'mock', model: 'mock' },
      }),
      stream: [],
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const agent = agentWith(session)

    recordTerminalIntent(agent, 1, 'waiting_user', '是否继续？')
    expect(terminalIntentFor(agent, 1)).toEqual({
      turn: 1,
      kind: 'waiting_user',
      display: '是否继续？',
    })
    expect(session.snapshotEvents().at(-1)).toMatchObject({
      type: 'plugin:dsh-arch-team/terminal',
      ignorable: true,
      data: { turn: 1, kind: 'waiting_user', display: '是否继续？' },
    })
    expect(() => recordTerminalIntent(agent, 1, 'reply_user')).toThrow(/已经提交过/)

    appendUserDisplay(agent, 1, '请确认是否删除旧配置。')
    expect(session.snapshotEvents().at(-1)).toMatchObject({
      type: 'plugin:dsh-arch-team/user-display',
      ignorable: true,
      data: { turn: 1, step: 1, text: '请确认是否删除旧配置。' },
    })
    expect(session.deriveMessages()).toHaveLength(1)
  })

  it('defers claimed next-step input after a terminal intent into a new turn', () => {
    const session = createSession('terminal-next-turn')
    session.append('turn/start', { turn: 1 })
    const prepend = vi.fn()
    const agent = { ...agentWith(session), inbox: { prepend } } as unknown as Agent
    const first = createUserMessage({
      content: [{ type: 'text', text: 'late user input' }],
      source: { kind: 'user' },
    })
    const second = createUserMessage({
      content: [{ type: 'text', text: 'late team input' }],
      source: { kind: 'user' },
    })

    expect(terminalPreStepDecision(agent, 1, [first, second])).toBeNull()
    recordTerminalIntent(agent, 1, 'wait_team')

    expect(terminalPreStepDecision(agent, 1, [first, second])).toEqual({
      kind: 'enter',
      messages: [],
    })
    expect(prepend.mock.calls).toEqual([
      ['next-step', second],
      ['next-step', first],
    ])
    expect(terminalPreStepDecision(agent, 2, [first, second])).toBeNull()
    expect(prepend).toHaveBeenCalledTimes(2)
  })

  it('keeps recovery messages distinct from real user input', () => {
    const session = createSession('terminal-message')
    const message = createUserMessage({
      content: [{ type: 'text', text: 'classify' }],
      source: {
        kind: 'arch-team-terminal-recovery',
        form: 'notice',
        summary: 'recovery',
      },
    })
    expect(message.source.kind).toBe('arch-team-terminal-recovery')
    expect(session.deriveMessages()).toEqual([])
  })
})
