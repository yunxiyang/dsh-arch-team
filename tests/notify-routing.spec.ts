import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Interactions } from '../src/interactions.ts'

type UserMessage = Parameters<Agent['followup']>[0]

function fixture(input: {
  readonly role: 'architect' | 'commander' | 'executor'
  readonly waitingUser?: boolean
  readonly taskBalance?: number
  readonly workBalance?: number
  readonly openTasks?: string[]
  readonly architectStatus?: 'idle' | 'running'
  readonly architectTurnOpen?: boolean
}) {
  const signal = new AbortController().signal
  const caller = {
    id: input.role === 'architect' ? 'architect-1' : input.role === 'commander' ? 'commander-1' : 'executor-1',
    session: {},
  } as unknown as Agent
  let architectTurnOpen = input.architectTurnOpen ?? false
  let architectStatus = input.architectStatus ?? (architectTurnOpen ? 'running' : 'idle')
  const target = {
    id: input.role === 'commander' ? 'architect-1' : input.role === 'architect' ? 'commander-1' : 'commander-1',
    get status() { return architectStatus },
    get session() { return { id: 'architect-1' } },
    inbox: {
      nextTurn: [] as UserMessage[],
      nextStep: [] as UserMessage[],
      replace: vi.fn((messageId: UserMessage['id'], replacement: UserMessage) => {
        const turnIndex = nextTurn.findIndex(message => message.id === messageId)
        if (turnIndex >= 0) {
          nextTurn[turnIndex] = replacement
          return true
        }
        const stepIndex = nextStep.findIndex(message => message.id === messageId)
        if (stepIndex >= 0) {
          nextStep[stepIndex] = replacement
          return true
        }
        return false
      }),
    },
    followup: vi.fn((message: UserMessage) => {
      nextTurn.push(message)
    }),
    send: vi.fn((message: UserMessage, queue: 'next-turn' | 'next-step', _wakeup: boolean) => {
      if (queue === 'next-turn') nextTurn.push(message)
      else nextStep.push(message)
    }),
    steer: vi.fn((message: UserMessage) => {
      nextStep.push(message)
    }),
  }
  const nextTurn = target.inbox.nextTurn
  const nextStep = target.inbox.nextStep
  const sendMessage = vi.fn(async (
    _sender: unknown,
    _target: unknown,
    _content: unknown,
    _options: unknown,
  ) => 'message-1')
  const root = {
    role: 'architect',
    rootSessionId: 'architect-1',
    sessionId: 'architect-1',
    schemaVersion: 1,
    revision: 1,
    activeTask: true,
    waitingUser: input.waitingUser === true,
    taskList: 'title: task\nnote: n\nactive: true',
    team: {
      state: 'ready',
      members: {
        commander: { childId: 'commander-1', messageId: 'ready-c' },
        executor: { childId: 'executor-1', messageId: 'ready-e' },
      },
    },
  }
  const teams = {
    contextOf: vi.fn(async () => ({
      role: input.role,
      rootId: SessionId('architect-1'),
      root,
      members: root.team.members,
    })),
  }
  const store = {
    read: vi.fn((id: unknown) => {
      if (String(id) === 'architect-1') return root
      return { role: input.role }
    }),
    withTeamLock: vi.fn(async (_id: unknown, run: (tx: {
      update: (id: unknown, next: (current: unknown) => unknown) => Promise<unknown>
    }) => Promise<unknown>) => run({
      update: async (_id, next) => {
        const updated = next(root) as typeof root
        Object.assign(root, updated)
        return updated
      },
    })),
  }
  const ledger = {
    balance: vi.fn((_root: unknown, node: string, peer: string, channel: string) => {
      if (channel === 'task' && node === 'executor' && peer === 'commander') return input.taskBalance ?? 1
      if (channel === 'work' && node === 'architect' && peer === 'commander') return input.workBalance ?? 1
      return 0
    }),
    openTaskRoles: vi.fn(() => input.openTasks ?? []),
    hasCredit: vi.fn(() => true),
    entries: vi.fn(() => []),
    total: vi.fn(() => 0),
    record: vi.fn(async () => {
      throw new Error('notification/correction must not change the ledger')
    }),
    addCorrection: vi.fn(async () => undefined),
  }
  const ctx = {
    on: vi.fn(() => () => undefined),
    agents: {
      get: vi.fn((id: SessionId) => id === target.id ? target : undefined),
      turnBoundaryOf: vi.fn(() => ({
        openTurnStartSeq: architectTurnOpen ? 1 : null,
        lastStepStartSeq: null,
        lastStepBoundary: null,
        lastTurn: architectTurnOpen ? 1 : 0,
      })),
    },
    subagents: { sendMessage },
  }
  const interactions = new Interactions(
    ctx as never,
    store as never,
    teams as never,
    ledger as never,
    async () => undefined,
  )
  const exec = {
    agent: caller,
    signal,
  } as ToolRunContext
  const architectAgent = target as unknown as Agent
  return {
    architectAgent,
    caller,
    ctx,
    exec,
    interactions,
    ledger,
    nextStep,
    nextTurn,
    replace: target.inbox.replace,
    sendMessage,
    signal,
    target,
    teams,
    setArchitectIdle() { architectTurnOpen = false; architectStatus = 'idle' },
  }
}

describe('notify_architect routing', () => {
  it('queues a commander notification for architect next-turn while an active user turn is running', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)

    await f.interactions.notifyArchitect(f.exec, {
      goal: '确认当前实现',
      status: '已读取入口文件，尚未运行测试',
    })

    expect(f.sendMessage).not.toHaveBeenCalled()
    expect(f.target.followup).toHaveBeenCalledOnce()
    expect(f.target.send).not.toHaveBeenCalled()
    const message = f.target.followup.mock.calls[0]?.[0] as unknown as {
      source: {
        kind: string
        form: string
        senderSessionId: string
        notifications: Array<{ goal: string; status: string }>
      }
      content: Array<{ type: string; text?: string }>
    }
    expect(message.source).toEqual({
      kind: 'arch-team-notify',
      form: 'relay',
      senderSessionId: 'commander-1',
      notifications: [{
        goal: '确认当前实现',
        status: '已读取入口文件，尚未运行测试',
      }],
    })
    const text = message.content.map(block => block.text ?? '').join('')
    expect(text).toContain('指挥官 → 架构师 · 阶段通知（1 条）')
    expect(text).toContain('来源：指挥官')
    expect(text).toContain('目标：确认当前实现')
    expect(f.ledger.record).not.toHaveBeenCalled()
  })

  it('holds the notification without waking the architect while waiting for the user', async () => {
    const f = fixture({ role: 'commander', waitingUser: true, architectStatus: 'idle', architectTurnOpen: false })

    await f.interactions.notifyArchitect(f.exec, {
      goal: '目标',
      status: '状态',
    })

    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).not.toHaveBeenCalled()
    expect(f.target.send).toHaveBeenCalledWith(expect.any(Object), 'next-step', false)
    expect(f.nextStep).toHaveLength(1)
    expect(f.nextTurn).toHaveLength(0)
  })

  it('merges consecutive notifications into one next-turn batch while an active user turn runs', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '目标一', status: '状态一' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标二', status: '状态二' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标三', status: '状态三' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标四', status: '状态四' })

    expect(f.target.followup).toHaveBeenCalledOnce()
    expect(f.replace).toHaveBeenCalledTimes(3)
    expect(f.nextTurn).toHaveLength(1)
    const message = f.nextTurn[0]!
    expect(message.source.kind).toBe('arch-team-notify')
    if (message.source.kind === 'arch-team-notify') {
      expect(message.source.notifications).toEqual([
        { goal: '目标一', status: '状态一' },
        { goal: '目标二', status: '状态二' },
        { goal: '目标三', status: '状态三' },
        { goal: '目标四', status: '状态四' },
      ])
    }
    const text = message.content.map(block => block.type === 'text' ? block.text : '').join('')
    expect(text).toContain('（4 条）')
    expect(text.match(/目标：/gu)).toHaveLength(4)
    expect(text).toContain('[4/4]')
  })

  it('merges notifications in next-step while the architect waits for the user', async () => {
    const f = fixture({ role: 'commander', waitingUser: true, architectStatus: 'idle', architectTurnOpen: false })

    await f.interactions.notifyArchitect(f.exec, { goal: '目标一', status: '状态一' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标二', status: '状态二' })

    expect(f.target.steer).not.toHaveBeenCalled()
    expect(f.target.followup).not.toHaveBeenCalled()
    // Second notification merges into the first parked next-step batch via replace().
    expect(f.target.send).toHaveBeenCalledTimes(1)
    expect(f.target.send).toHaveBeenCalledWith(expect.any(Object), 'next-step', false)
    expect(f.replace).toHaveBeenCalledOnce()
    expect(f.nextStep).toHaveLength(1)
    expect(f.nextTurn).toHaveLength(0)
    expect(f.nextStep[0]?.content.map(block => block.type === 'text' ? block.text : '').join(''))
      .toContain('（2 条）')
  })

  it('rejects empty goal or status', async () => {
    const f = fixture({ role: 'commander' })
    await expect(f.interactions.notifyArchitect(f.exec, { goal: ' ', status: 'x' }))
      .rejects.toMatchObject({ code: 'ARCH_BAD_CALL' })
  })

  it('keeps a user-triggered architect turn separate from notifications', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '目标一', status: '状态一' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标二', status: '状态二' })

    expect(f.target.send).not.toHaveBeenCalled()
    expect(f.target.followup).toHaveBeenCalledOnce()
    expect(f.nextTurn).toHaveLength(1)
    expect(f.nextStep).toHaveLength(0)
  })

  it('after a user turn ends idle, the next notification steers and wakes instead of queuing', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)
    await f.interactions.notifyArchitect(f.exec, { goal: '用户轮通知', status: '状态' })
    expect(f.target.followup).toHaveBeenCalledOnce()

    f.setArchitectIdle()
    await f.interactions.notifyArchitect(f.exec, { goal: '空闲通知', status: '状态' })

    expect(f.target.steer).toHaveBeenCalledOnce()
    expect(f.target.followup).toHaveBeenCalledOnce()
  })

  it('steers new notifications to the next step of a notification-triggered architect turn', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'arch-team-notify' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '目标一', status: '状态一' })
    await f.interactions.notifyArchitect(f.exec, { goal: '目标二', status: '状态二' })

    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).toHaveBeenCalledTimes(1)
    expect(f.target.steer).toHaveBeenCalledWith(expect.any(Object))
    expect(f.replace).toHaveBeenCalledOnce()
    expect(f.nextStep).toHaveLength(1)
    if (f.nextStep[0]?.source.kind === 'arch-team-notify') {
      expect(f.nextStep[0].source.notifications).toEqual([
        { goal: '目标一', status: '状态一' },
        { goal: '目标二', status: '状态二' },
      ])
    }
  })

  it('returns notifications to next-turn once user input belongs to an architect turn', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'arch-team-notify' } }] as never)
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'working-directory' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '目标', status: '状态' })

    expect(f.target.send).not.toHaveBeenCalled()
    expect(f.target.followup).toHaveBeenCalledOnce()
  })

  it('does not let a new architect turn inherit the previous notification origin', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'arch-team-notify' } }] as never)
    f.interactions.classifyArchitectTurn(f.architectAgent, 2, [{ source: { kind: 'working-directory' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '目标', status: '状态' })

    // A new non-user turn does not inherit notification/user origin; only
    // user-origin active turns queue next-turn, so this turn is steered.
    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).toHaveBeenCalledOnce()
  })

  it('steers and wakes an idle architect with no active turn or remembered source', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'idle', architectTurnOpen: false })

    await f.interactions.notifyArchitect(f.exec, { goal: '空闲通知', status: '状态' })

    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).toHaveBeenCalledOnce()
    expect(f.nextStep).toHaveLength(1)
    expect(f.nextTurn).toHaveLength(0)
    expect(f.target.steer).toHaveBeenCalledWith(expect.objectContaining({
      source: expect.objectContaining({ kind: 'arch-team-notify' }),
    }))
  })

  it('steers notifications into an active non-user (other) turn', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'running', architectTurnOpen: true })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'subagent-settled' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '其它轮通知', status: '状态' })

    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).toHaveBeenCalledOnce()
    expect(f.nextStep).toHaveLength(1)
    expect(f.nextTurn).toHaveLength(0)
  })

  it('does not reuse a stale user-turn record after a newer user turn is no longer active', async () => {
    const f = fixture({ role: 'commander', architectStatus: 'idle', architectTurnOpen: false })
    f.interactions.classifyArchitectTurn(f.architectAgent, 1, [{ source: { kind: 'user' } }] as never)

    await f.interactions.notifyArchitect(f.exec, { goal: '空闲通知', status: '状态' })

    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.target.steer).toHaveBeenCalledOnce()
  })
})

describe('notify_commander routing', () => {
  it('sends a specialist notification to the commander as a steer message', async () => {
    const f = fixture({ role: 'executor' })

    await f.interactions.notifyCommander(f.exec, {
      goal: '实现工具',
      status: '已改完初版',
    })

    expect(f.sendMessage).toHaveBeenCalledOnce()
    const [sender, target, content, options] = f.sendMessage.mock.calls[0]!
    expect(sender).toBe(f.caller)
    expect(target).toBe(SessionId('commander-1'))
    expect((content as Array<{ text: string }>)[0]!.text).toContain('执行者 → 指挥官 · 阶段通知（1 条）')
    expect((content as Array<{ text: string }>)[0]!.text).toContain('来源：执行者')
    expect((content as Array<{ text: string }>)[0]!.text).not.toContain('架构师')
    expect((content as Array<{ text: string }>)[0]!.text).toContain('目标：实现工具')
    expect(options).toEqual({ signal: f.signal })
    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.ledger.record).not.toHaveBeenCalled()
  })

  it('rejects a specialist notification while the team is not active', async () => {
    const f = fixture({ role: 'executor' })
    ;(f.teams.contextOf as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      role: 'executor',
      rootId: SessionId('architect-1'),
      root: { activeTask: false, waitingUser: false, team: { state: 'ready', members: { commander: { childId: 'commander-1' } } } },
      members: { commander: { childId: 'commander-1' } },
    })

    await expect(f.interactions.notifyCommander(f.exec, { goal: 'g', status: 's' }))
      .rejects.toMatchObject({ code: 'ARCH_WORK_NOT_FOUND' })
    expect(f.sendMessage).not.toHaveBeenCalled()
  })
})

describe('correction routing', () => {
  it('clears the in-memory waiting flag even when persistent waitingUser is already false', async () => {
    const f = fixture({ role: 'architect', waitingUser: false })
    ;(f.interactions as unknown as { waiting: Set<SessionId> }).waiting.add(SessionId('architect-1'))

    await f.interactions.clearWaitingState(SessionId('architect-1'))
    await f.interactions.correctCommander(f.exec, { content: '拉回方向。' })

    expect(f.sendMessage).toHaveBeenCalledOnce()
  })

  it('steers the commander from the architect', async () => {
    const f = fixture({ role: 'architect' })

    await f.interactions.correctCommander(f.exec, {
      content: '范围过广，停止继续探索，只回答当前现状。',
    })

    expect(f.sendMessage).toHaveBeenCalledWith(
      f.caller,
      SessionId('commander-1'),
      [{ type: 'text', text: 'Architect correction\n\n范围过广，停止继续探索，只回答当前现状。' }],
      { signal: f.signal },
    )
    expect(f.target.followup).not.toHaveBeenCalled()
    expect(f.ledger.record).not.toHaveBeenCalled()
  })

  it('rejects correcting the commander without an open work', async () => {
    const f = fixture({ role: 'architect', workBalance: 0 })

    await expect(f.interactions.correctCommander(f.exec, { content: '拉回方向。' }))
      .rejects.toMatchObject({ code: 'ARCH_LEDGER_NO_DEBT' })
    expect(f.sendMessage).not.toHaveBeenCalled()
    expect(f.ledger.record).not.toHaveBeenCalled()
  })

  it('rejects correcting the commander while the team is not active', async () => {
    const f = fixture({ role: 'architect' })
    ;(f.teams.contextOf as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      role: 'architect',
      rootId: SessionId('architect-1'),
      root: { activeTask: false, waitingUser: false, team: { state: 'ready', members: { commander: { childId: 'commander-1' } } } },
      members: { commander: { childId: 'commander-1' } },
    })

    await expect(f.interactions.correctCommander(f.exec, { content: '拉回方向。' }))
      .rejects.toMatchObject({ code: 'ARCH_WORK_NOT_FOUND' })
    expect(f.sendMessage).not.toHaveBeenCalled()
  })

  it('steers a member only when it has an open task', async () => {
    const f = fixture({ role: 'commander' })

    await f.interactions.correctMember(f.exec, {
      target: 'executor',
      content: '停止改动测试目录。',
    })

    expect(f.sendMessage).toHaveBeenCalledWith(
      f.caller,
      SessionId('executor-1'),
      [{ type: 'text', text: 'Commander correction\n\n停止改动测试目录。' }],
      { signal: f.signal },
    )
    expect(f.ledger.record).not.toHaveBeenCalled()
  })

  it('rejects correcting a member without an open task', async () => {
    const f = fixture({ role: 'commander', taskBalance: 0 })

    await expect(f.interactions.correctMember(f.exec, {
      target: 'executor',
      content: '停止改动测试目录。',
    })).rejects.toMatchObject({ code: 'ARCH_LEDGER_NO_DEBT' })
    expect(f.sendMessage).not.toHaveBeenCalled()
  })

  it('rejects correcting a member while the team is not active', async () => {
    const f = fixture({ role: 'commander' })
    ;(f.teams.contextOf as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      role: 'commander',
      rootId: SessionId('architect-1'),
      root: { activeTask: false, waitingUser: false, team: { state: 'ready', members: { commander: { childId: 'commander-1' }, executor: { childId: 'executor-1' } } } },
      members: { commander: { childId: 'commander-1' }, executor: { childId: 'executor-1' } },
    })

    await expect(f.interactions.correctMember(f.exec, { target: 'executor', content: 'x' }))
      .rejects.toMatchObject({ code: 'ARCH_WORK_NOT_FOUND' })
    expect(f.sendMessage).not.toHaveBeenCalled()
  })
})
