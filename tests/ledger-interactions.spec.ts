import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { Interactions } from '../src/interactions.ts'
import { LedgerService } from '../src/state/ledger.ts'
import type { Ledger } from '../src/state/schema.ts'
import type { StateStore } from '../src/state/store.ts'

const rootId = SessionId('root-1')
const commanderId = SessionId('commander-1')
const executorId = SessionId('executor-1')
const operatorId = SessionId('operator-1')

function harness() {
  let ledger: Ledger = {
    schemaVersion: 1,
    revision: 1,
    balanceRevision: 1,
    rootSessionId: rootId,
    entries: [],
    interactions: [],
  }
  const members = {
    commander: { childId: commanderId, messageId: 'm-commander' },
    executor: { childId: executorId, messageId: 'm-executor' },
    operator: { childId: operatorId, messageId: 'm-operator' },
  }
  const rootState = {
    schemaVersion: 1,
    revision: 1,
    rootSessionId: rootId,
    sessionId: rootId,
    role: 'architect',
    activeTask: true,
    waitingUser: false,
    taskList: '',
    team: { state: 'ready', members },
  }
  const memberStates = new Map<string, unknown>([
    [String(commanderId), { role: 'commander', rootSessionId: rootId, sessionId: commanderId }],
    [String(executorId), { role: 'executor', rootSessionId: rootId, sessionId: executorId }],
    [String(operatorId), { role: 'operator', rootSessionId: rootId, sessionId: operatorId }],
  ])
  const store = {
    read: (id: unknown) => String((id as { id?: unknown })?.id ?? id) === String(rootId) ? rootState : memberStates.get(String((id as { id?: unknown })?.id ?? id)) ?? null,
    readLedger: () => ledger,
    withTeamLock: async (
      _rootId: unknown,
      run: (tx: {
        read: (id: unknown) => unknown
        update: (id: unknown, change: (current: unknown) => unknown) => Promise<unknown>
        readLedger: () => Ledger
        readStoredLedger: () => unknown
        updateLedger: (_root: unknown, change: (previous: Ledger) => Ledger) => Promise<Ledger>
        replaceLedger: (_root: unknown, ledger: Ledger) => Promise<Ledger>
      }) => Promise<unknown>,
    ) => run({
      read: (id) => String(id) === String(rootId) ? rootState : null,
      update: async (_id, change) => change(rootState),
      readLedger: () => ledger,
      readStoredLedger: () => ledger,
      updateLedger: async (_root, change) => {
        ledger = change(ledger)
        return ledger
      },
      replaceLedger: async (_root, next) => {
        ledger = next
        return ledger
      },
    }),
  } as unknown as StateStore
  const ledgerService = new LedgerService(store)
  const sent: { target: string; text: string }[] = []
  const agents = new Map<string, unknown>([
    [String(rootId), { id: rootId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, steer: vi.fn(), cancel: vi.fn(), whenIdle: async () => undefined, session: { id: rootId, seq: 1, snapshotEvents: () => [] } }],
    [String(commanderId), { id: commanderId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn(), whenIdle: async () => undefined, session: { seq: 1 } }],
    [String(executorId), { id: executorId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn(), whenIdle: async () => undefined, session: { seq: 1 } }],
    [String(operatorId), { id: operatorId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn(), whenIdle: async () => undefined, session: { seq: 1 } }],
  ])
  const ctx = {
    on: vi.fn(() => () => undefined),
    agents: { get: (id: unknown) => agents.get(String(id)), turnBoundaryOf: () => ({ lastTurn: 1, openTurnStartSeq: null }) },
    subagents: {
      sendMessage: vi.fn(async (_from: unknown, target: unknown, content: { text: string }[]) => {
        sent.push({ target: String(target), text: content.map(block => block.text).join('') })
        return 'msg-1'
      }),
      interrupt: vi.fn(),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }
  const roles = new Map<string, string>([
    [String(rootId), 'architect'],
    [String(commanderId), 'commander'],
    [String(executorId), 'executor'],
    [String(operatorId), 'operator'],
  ])
  const teams = {
    contextOf: async (agent: { id: string }) => ({
      role: roles.get(String(agent.id)),
      rootId,
      root: rootState,
      members,
    }),
  }
  const interactions = new Interactions(
    ctx as never,
    store,
    teams as never,
    ledgerService,
    async () => undefined,
  )
  const architectAgent = agents.get(String(rootId)) as { id: string }
  const commanderAgent = agents.get(String(commanderId)) as { id: string }
  const executorAgent = agents.get(String(executorId)) as { id: string }
  const signal = new AbortController().signal
  const exec = (agent: { id: string }) => ({ agent, signal }) as never
  return {
    ledger: () => ledger,
    ledgerService,
    interactions,
    sent,
    architectAgent,
    commanderAgent,
    executorAgent,
    exec,
  }
}

async function tick(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 5))
}

describe('ledger-backed interactions', () => {
  it('commander ask_architect opens async_question with the full body and reply_architect closes it', async () => {
    const h = harness()
    await h.interactions.askArchitect(h.exec(h.commanderAgent), { content: '完整问题原文\n第二行' })
    expect(h.sent.at(-1)).toEqual({ target: String(rootId), text: 'Team ask\n\n完整问题原文\n第二行' })
    expect(h.ledgerService.balance(rootId, 'commander', 'architect', 'async_question')).toBe(-1)
    expect(h.ledgerService.balance(rootId, 'architect', 'commander', 'async_question')).toBe(1)
    expect(h.ledger().interactions[0]).toMatchObject({
      channel: 'async_question', from: 'commander', to: 'architect', body: '完整问题原文\n第二行',
    })

    // Simulate the architect's reply being open: replace the open commander->architect question with architect->commander.
    h.ledgerService.reset(rootId)
    await h.ledgerService.record(rootId, 'architect', 'commander', 'async_question', { body: '架构师问题' })
    await h.interactions.replyArchitect(h.exec(h.commanderAgent), { content: '完整答复原文' })
    expect(h.sent.at(-1)).toEqual({ target: String(rootId), text: 'Team reply\n\n完整答复原文' })
    expect(h.ledgerService.balance(rootId, 'architect', 'commander', 'async_question')).toBe(0)
    expect(h.ledgerService.balance(rootId, 'commander', 'architect', 'async_question')).toBe(0)
    expect(h.ledger().interactions).toEqual([])
  })

  it('architect ask via handoff creates async_question and commander reply_architect closes the other direction', async () => {
    const h = harness()
    await h.interactions.handoff(h.exec(h.architectAgent), { kind: 'ask', content: '架构师向指挥官提问全文' })
    expect(h.sent.at(-1)).toEqual({ target: String(commanderId), text: 'Team ask\n\n架构师向指挥官提问全文' })
    expect(h.ledgerService.balance(rootId, 'architect', 'commander', 'async_question')).toBe(-1)
    expect(h.ledger().interactions[0]).toMatchObject({
      channel: 'async_question', from: 'architect', to: 'commander', body: '架构师向指挥官提问全文',
    })
    await h.interactions.replyArchitect(h.exec(h.commanderAgent), { content: '指挥官答复' })
    expect(h.ledgerService.balance(rootId, 'architect', 'commander', 'async_question')).toBe(0)
    expect(h.ledger().interactions).toEqual([])
  })

  it('specialist ask_commander stores blocking_question and member_reply resolves and closes it', async () => {
    const h = harness()
    const pending = h.interactions.askCommander(h.exec(h.executorAgent), { question: '成员阻塞问题原文' })
    await tick()
    expect(h.sent.at(-1)).toEqual({ target: String(commanderId), text: 'Team question\n\n成员阻塞问题原文' })
    expect(h.ledgerService.balance(rootId, 'executor', 'commander', 'blocking_question')).toBe(-1)
    expect(h.ledgerService.balance(rootId, 'commander', 'executor', 'blocking_question')).toBe(1)
    expect(h.ledger().interactions[0]).toMatchObject({
      channel: 'blocking_question', from: 'executor', to: 'commander', body: '成员阻塞问题原文',
    })

    await h.interactions.replyToMember(h.exec(h.commanderAgent), { target: 'executor', content: '答复全文' })
    await expect(pending).resolves.toEqual({ accepted: true, content: '答复全文' })
    expect(h.ledgerService.balance(rootId, 'executor', 'commander', 'blocking_question')).toBe(0)
    expect(h.ledger().interactions).toEqual([])
  })

  it('delegate stores task body/delivery and report_commander_result closes it without leaving old content', async () => {
    const h = harness()
    await h.interactions.delegate(h.exec(h.commanderAgent), {
      target: 'executor', delivery: 'code', work: '任务完整原文：实现 X',
    })
    expect(h.sent.at(-1)?.text).toContain('Team delegate')
    expect(h.sent.at(-1)?.text).toContain('任务完整原文：实现 X')
    expect(h.ledger().interactions[0]).toMatchObject({
      channel: 'task', from: 'commander', to: 'executor', body: '任务完整原文：实现 X', delivery: 'code',
    })

    await h.interactions.reportCommanderResult(h.exec(h.executorAgent), { content: '交付结果' })
    expect(h.ledgerService.balance(rootId, 'commander', 'executor', 'task')).toBe(0)
    expect(h.ledger().interactions).toEqual([])

    // The next task gets its own body; the previous body is gone.
    await h.interactions.delegate(h.exec(h.commanderAgent), {
      target: 'executor', delivery: 'code', work: '第二项任务原文',
    })
    expect(h.ledger().interactions).toHaveLength(1)
    expect(h.ledger().interactions[0]).toMatchObject({ body: '第二项任务原文' })
    expect(JSON.stringify(h.ledger().interactions)).not.toContain('任务完整原文：实现 X')
  })

  it('correct_commander/correct_member append verbatim corrections without changing balances or balanceRevision', async () => {
    const h = harness()
    await h.ledgerService.record(rootId, 'architect', 'commander', 'work', { body: 'work 原始说明', createdAt: 100 })
    await h.ledgerService.record(rootId, 'commander', 'executor', 'task', {
      body: 'task 原始说明', delivery: 'code', createdAt: 100,
    })
    await h.ledgerService.record(rootId, 'executor', 'commander', 'blocking_question', { body: '问题', createdAt: 100 })
    const before = h.ledger()
    expect(before.balanceRevision).toBe(4)

    await h.interactions.correctCommander(h.exec(h.architectAgent), { content: '架构师纠正原文' })
    await h.interactions.correctMember(h.exec(h.commanderAgent), { target: 'executor', content: '指挥官纠正原文' })

    const after = h.ledger()
    expect(after.balanceRevision).toBe(4)
    expect(after.revision).toBe(6)
    expect(after.entries).toEqual(before.entries)
    expect(after.interactions.find(item => item.channel === 'work')?.corrections).toEqual([
      expect.objectContaining({ by: 'architect', content: '架构师纠正原文' }),
    ])
    expect(after.interactions.find(item => item.channel === 'task')?.corrections).toEqual([
      expect.objectContaining({ by: 'commander', content: '指挥官纠正原文' }),
    ])
    const workCorrection = after.interactions.find(item => item.channel === 'work')!
    const taskCorrection = after.interactions.find(item => item.channel === 'task')!
    expect(workCorrection.body).toBe('work 原始说明')
    expect(taskCorrection.body).toBe('task 原始说明')
    expect(h.sent.map(item => item.text)).toEqual([
      'Architect correction\n\n架构师纠正原文',
      'Commander correction\n\n指挥官纠正原文',
    ])
  })

  it('does not treat persisted blocking_question text as a recovered waiter or success after restart', async () => {
    const h = harness()
    await h.ledgerService.record(rootId, 'executor', 'commander', 'blocking_question', { body: '重启前留下的问题原文' })
    await expect(h.interactions.replyToMember(h.exec(h.commanderAgent), { target: 'executor', content: '试图回答' }))
      .rejects.toThrow(/没有等待回复的问题/)
    expect(h.ledgerService.balance(rootId, 'executor', 'commander', 'blocking_question')).toBe(-1)
    expect(h.ledgerService.balance(rootId, 'commander', 'executor', 'blocking_question')).toBe(1)
    expect(h.ledger().interactions[0]).toMatchObject({ body: '重启前留下的问题原文' })

    // async_question is ledger-only and can still be answered after restart.
    await h.ledgerService.record(rootId, 'architect', 'commander', 'async_question', { body: '重启前的架构师问题' })
    await h.interactions.replyArchitect(h.exec(h.commanderAgent), { content: '重启后的回答' })
    expect(h.ledgerService.balance(rootId, 'architect', 'commander', 'async_question')).toBe(0)
    expect(h.ledger().interactions.map(item => item.channel)).toEqual(['blocking_question'])
  })

  it('refuses duplicate delegation without overwriting the open task body', async () => {
    const h = harness()
    await h.interactions.delegate(h.exec(h.commanderAgent), { target: 'executor', delivery: 'code', work: '第一笔任务原文' })
    await expect(h.interactions.delegate(h.exec(h.commanderAgent), {
      target: 'executor', delivery: 'code', work: '第二笔任务原文',
    })).rejects.toThrow(/已经存在|开放|未结束|已有一个|拒绝/)
    expect(h.ledger().interactions).toHaveLength(1)
    expect(h.ledger().interactions[0]).toMatchObject({ body: '第一笔任务原文' })
    expect(JSON.stringify(h.ledger().interactions)).not.toContain('第二笔任务原文')
  })

  it('does not record an interaction when the send itself fails', async () => {
    const h = harness()
    const send = (h as unknown as { sent: unknown }).sent
    void send
    // Replace the send mock behavior for one call through the public ctx reference captured in harness.
    const ctx = (h.interactions as unknown as { ctx: { subagents: { sendMessage: ReturnType<typeof vi.fn> } } }).ctx
    ctx.subagents.sendMessage.mockRejectedValueOnce(new Error('send failed'))
    await expect(h.interactions.askArchitect(h.exec(h.commanderAgent), { content: '不会落账的问题' })).rejects.toThrow(/send failed/)
    expect(h.ledger().entries).toEqual([])
    expect(h.ledger().interactions).toEqual([])
  })

  it('team_status returns a personal ledger scoped to the caller while keeping compatible entries', async () => {
    const h = harness()
    await h.ledgerService.record(rootId, 'architect', 'commander', 'work', { body: 'WORK-STATUS' })
    await h.ledgerService.record(rootId, 'commander', 'executor', 'task', { body: 'TASK-STATUS', delivery: 'code' })
    await h.ledgerService.record(rootId, 'executor', 'commander', 'blocking_question', { body: 'Q-STATUS' })

    const commander = await h.interactions.status(h.exec(h.commanderAgent)) as { entries: unknown[]; personalLedger: string }
    expect(commander.entries).toHaveLength(6)
    expect(commander.personalLedger).toContain('WORK-STATUS')
    expect(commander.personalLedger).toContain('TASK-STATUS')
    expect(commander.personalLedger).toContain('Q-STATUS')
    expect(commander.personalLedger).toContain('团队净额')

    const architect = await h.interactions.status(h.exec(h.architectAgent)) as { entries: unknown[]; personalLedger: string }
    expect(architect.entries).toHaveLength(6)
    expect(architect.personalLedger).toContain('WORK-STATUS')
    expect(architect.personalLedger).not.toContain('TASK-STATUS')
    expect(architect.personalLedger).not.toContain('Q-STATUS')
    expect(architect.personalLedger).toContain('由对方（commander）调用 report_architect_result')

    const executor = await h.interactions.status(h.exec(h.executorAgent)) as { entries: unknown[]; personalLedger: string }
    expect(executor.personalLedger).toContain('TASK-STATUS')
    expect(executor.personalLedger).toContain('Q-STATUS')
    expect(executor.personalLedger).not.toContain('WORK-STATUS')
  })

  it('member_stop force-settles task and blocking_question records for that member only', async () => {
    const h = harness()
    await h.ledgerService.record(rootId, 'architect', 'commander', 'work', { body: 'work' })
    await h.ledgerService.record(rootId, 'commander', 'executor', 'task', { body: 'executor task', delivery: 'code' })
    await h.ledgerService.record(rootId, 'commander', 'operator', 'task', { body: 'operator task', delivery: 'operations' })
    const pending = h.interactions.askCommander(h.exec(h.executorAgent), { question: 'executor question' })
    pending.catch(() => undefined)
    await tick()

    await h.interactions.stopMember(h.exec(h.commanderAgent), { target: 'executor', reason: '停止执行者' })
    expect(h.ledgerService.balance(rootId, 'commander', 'executor', 'task')).toBe(0)
    expect(h.ledgerService.balance(rootId, 'executor', 'commander', 'blocking_question')).toBe(0)
    expect(h.ledgerService.balance(rootId, 'commander', 'operator', 'task')).toBe(-1)
    expect(h.ledger().interactions.map(item => item.channel).sort()).toEqual(['task', 'work'])
    expect(h.ledger().interactions.some(item => item.to === 'executor' || item.from === 'executor')).toBe(false)
    await expect(pending).rejects.toThrow(/cancelled|停止|stopped/i)
  })
})


describe('user-channel lifecycle through Interactions', () => {
  it('accumulates two input events and closes one user debt per terminal turn', async () => {
    const h = harness()
    await h.interactions.recordUserInput(h.architectAgent as never, 2)
    expect(h.ledgerService.balance(rootId, 'user', 'architect', 'user')).toBe(-2)
    expect(h.ledgerService.balance(rootId, 'architect', 'user', 'user')).toBe(2)
    const session = (h.architectAgent as unknown as { session: { snapshotEvents: () => unknown[] } }).session
    session.snapshotEvents = () => [{
      type: 'plugin:dsh-arch-team/terminal', ignorable: true, seq: 1, time: 1,
      data: { turn: 1, kind: 'reply_user' },
    }]
    await h.interactions.recordUserReply(h.architectAgent as never, 1)
    expect(h.ledgerService.balance(rootId, 'architect', 'user', 'user')).toBe(1)
    session.snapshotEvents = () => []
    await h.interactions.recordUserReply(h.architectAgent as never, 1)
    expect(h.ledgerService.balance(rootId, 'architect', 'user', 'user')).toBe(1)
    await h.interactions.recordUserReply(h.architectAgent as never, 2)
    expect(h.ledgerService.balance(rootId, 'architect', 'user', 'user')).toBe(1)
    // A normal assistant text response closes the second debt once (no terminal record needed).
    session.snapshotEvents = () => [{
      type: 'assistant/message', seq: 2, time: 2,
      data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
    }]
    await h.interactions.recordUserReply(h.architectAgent as never, 2)
    expect(h.ledgerService.balance(rootId, 'architect', 'user', 'user')).toBe(0)
    expect(h.ledgerService.balance(rootId, 'user', 'architect', 'user')).toBe(0)
  })
})
