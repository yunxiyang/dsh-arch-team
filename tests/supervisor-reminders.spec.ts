import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { renderPersonalLedger } from '../src/ledger-view.ts'
import { LedgerService } from '../src/state/ledger.ts'
import type { Ledger } from '../src/state/schema.ts'
import type { StateStore } from '../src/state/store.ts'
import { Supervisor } from '../src/supervisor.ts'

const rootId = SessionId('root-1')
const commanderId = SessionId('commander-1')

function harness() {
  let ledger: Ledger = {
    schemaVersion: 1,
    revision: 1,
    balanceRevision: 1,
    rootSessionId: rootId,
    entries: [],
    interactions: [],
  }
  let rootState: {
    schemaVersion: 1
    revision: number
    rootSessionId: string
    sessionId: string
    role: 'architect'
    activeTask: boolean
    waitingUser: boolean
    taskList: string
    team: { state: 'ready'; members: Record<string, { childId: string; messageId: string }> }
  } = {
    schemaVersion: 1,
    revision: 1,
    rootSessionId: rootId,
    sessionId: rootId,
    role: 'architect',
    activeTask: true,
    waitingUser: false,
    taskList: '',
    team: {
      state: 'ready',
      members: {
        commander: { childId: commanderId, messageId: 'm-commander' },
      },
    },
  }
  const store = {
    entries: () => new Map<string, typeof rootState>([[rootId, rootState]]),
    read: (id: unknown) => String(id) === String(rootId) ? rootState : null,
    readLedger: () => ledger,
    withTeamLock: async (
      _rootId: unknown,
      run: (tx: {
        read: (id: unknown) => unknown
        update: (id: unknown, change: (current: typeof rootState) => typeof rootState) => Promise<typeof rootState>
        readLedger: () => Ledger
        updateLedger: (_root: unknown, change: (previous: Ledger) => Ledger) => Promise<Ledger>
      }) => Promise<unknown>,
    ) => run({
      read: (id) => String(id) === String(rootId) ? rootState : null,
      update: async (_id, change) => {
        rootState = change(rootState)
        return rootState
      },
      readLedger: () => ledger,
      updateLedger: async (_root, change) => {
        ledger = change(ledger)
        return ledger
      },
    }),
  } as unknown as StateStore
  const ledgerService = new LedgerService(store)
  const sent: { sessionId: string; text: string }[] = []
  const steered: unknown[] = []
  const rootAgent = {
    id: rootId,
    status: 'idle',
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    steer: vi.fn((message: unknown) => { steered.push(message) }),
    cancel: vi.fn(),
    whenIdle: async () => undefined,
  }
  const commanderAgent = {
    id: commanderId,
    status: 'idle',
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    cancel: vi.fn(),
    whenIdle: async () => undefined,
  }
  const agents = new Map<string, typeof rootAgent | typeof commanderAgent>([
    [String(rootId), rootAgent],
    [String(commanderId), commanderAgent],
  ])
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    workspaceRegistry: { archivedSessionIds: [] as string[] },
    agents: {
      list: () => [rootAgent, commanderAgent],
      get: (id: unknown) => agents.get(String(id)),
    },
    subagents: {
      rootOf: () => rootAgent,
      sendMessage: vi.fn(async (_root: unknown, sessionId: unknown, content: { text: string }[]) => {
        sent.push({ sessionId: String(sessionId), text: content.map(block => block.text).join('') })
        return 'msg-1'
      }),
    },
  }
  const teams = { ensureTeam: vi.fn(async () => undefined) }
  const supervisor = new Supervisor(
    ctx as never,
    store,
    ledgerService,
    teams as never,
    vi.fn(),
    () => false,
    vi.fn(),
    async () => undefined,
  )
  async function tick(): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  async function patrol(): Promise<void> {
    supervisor.request()
    await tick()
  }
  return {
    ledger: () => ledger,
    ledgerService,
    rootState: () => rootState,
    sent,
    steered,
    commanderAgent,
    supervisor,
    patrol,
  }
}

async function seedWork(h: ReturnType<typeof harness>): Promise<void> {
  await h.ledgerService.record(rootId, 'architect', 'commander', 'work', { body: '工作原文：完成 XYZ' })
}

async function seedComplex(h: ReturnType<typeof harness>): Promise<void> {
  await h.ledgerService.record(rootId, 'architect', 'commander', 'work', { body: 'WORK-COMPLEX' })
  await h.ledgerService.record(rootId, 'commander', 'executor', 'task', { body: 'TASK-EXEC', delivery: 'code' })
  await h.ledgerService.record(rootId, 'commander', 'operator', 'task', { body: 'TASK-OP', delivery: 'operations' })
  await h.ledgerService.record(rootId, 'executor', 'commander', 'blocking_question', { body: 'Q-EXEC' })
  await h.ledgerService.record(rootId, 'operator', 'commander', 'blocking_question', { body: 'Q-OP' })
}

describe('Supervisor reminders', () => {
  it('sends three progressively firmer reminders, then stops the team on the next eligible wake without a fourth reminder', async () => {
    const h = harness()
    await seedWork(h)

    await h.patrol()
    await h.patrol()
    await h.patrol()

    expect(h.sent).toHaveLength(3)
    expect(h.sent[0]!.text).toContain('第 1/3 次提醒')
    expect(h.sent[0]!.text).toContain('个人账本（以 指挥官 / commander 为中心）')
    expect(h.sent[0]!.text).toContain('工作原文：完成 XYZ')
    expect(h.sent[1]!.text).toContain('第 2/3 次提醒')
    expect(h.sent[1]!.text).toContain('账本余额没有变化')
    expect(h.sent[2]!.text).toContain('第 3/3 次提醒（最后一次）')
    expect(h.sent[2]!.text).toContain('下一次仍满足唤醒条件，Supervisor 将停止整个团队')
    expect(h.steered).toHaveLength(0)
    expect(h.rootState().activeTask).toBe(true)

    await h.patrol()

    expect(h.sent).toHaveLength(3)
    expect(h.steered).toHaveLength(1)
    expect(String((h.steered[0] as { content?: { text?: string }[] }).content?.[0]?.text ?? '')).toContain('连续提醒已经达到 3 次')
    expect(h.rootState().activeTask).toBe(false)
    expect(h.ledger().entries.filter(entry => entry.channel !== 'user').every(entry => entry.balance === 0)).toBe(true)
    expect(h.ledger().interactions).toEqual([])

    // Further patrols do nothing: the team is stopped and no fourth reminder is sent.
    await h.patrol()
    expect(h.sent).toHaveLength(3)
    expect(h.steered).toHaveLength(1)
  })

  it('renders the same personal ledger in a reminder as team_status does', async () => {
    const h = harness()
    await seedComplex(h)
    await h.patrol()
    expect(h.sent).toHaveLength(1)
    const state = h.rootState()
    const expected = renderPersonalLedger({
      role: 'commander',
      ledger: h.ledger(),
      activeTask: state.activeTask,
      waitingUser: state.waitingUser,
    })
    expect(h.sent[0]!.text).toContain(expected)
    expect(expected).toContain('WORK-COMPLEX')
    expect(expected).toContain('TASK-EXEC')
    expect(expected).toContain('Q-EXEC')
    expect(expected).toContain('Q-OP')
  })

  it('resets the reminder count when balance progress changes, but not when only a correction is appended', async () => {
    const h = harness()
    await seedComplex(h)

    await h.patrol()
    await h.patrol()
    expect(h.sent.map(item => item.text.match(/第 (\d)\/3 次提醒/)?.[1])).toEqual(['1', '2'])

    // A correction changes ledger revision but not balances / balanceRevision.
    await h.ledgerService.addCorrection(rootId, 'work', 'architect', 'commander', 'architect', '只追加纠正')
    await h.patrol()
    expect(h.sent).toHaveLength(3)
    expect(h.sent[2]!.text).toContain('第 3/3 次提醒（最后一次）')
    expect(h.sent[2]!.text).toContain('只追加纠正')
  })

  it('resets the count after a balance-changing answer and starts again at 1/3', async () => {
    const h = harness()
    await seedComplex(h)

    await h.patrol()
    await h.patrol()
    expect(h.sent).toHaveLength(2)

    // Answer one of the two blocking questions: net goes +1 -> 0? (work +1, two task -1, two q +1 = +1; after one q it is 0)
    await h.ledgerService.record(rootId, 'commander', 'executor', 'blocking_question')
    await h.patrol()
    expect(h.sent).toHaveLength(2) // net 0 -> commander is not woken

    // Another balance change makes commander net positive again: reopen a question? that changes net to +1.
    await h.ledgerService.record(rootId, 'executor', 'commander', 'blocking_question', { body: 'Q-AGAIN' })
    await h.patrol()
    expect(h.sent).toHaveLength(3)
    expect(h.sent[2]!.text).toContain('第 1/3 次提醒')
    expect(h.sent[2]!.text).toContain('Q-AGAIN')
  })

  it('does not inflate the count during ineffective patrols while the agent is running or inbox is non-empty', async () => {
    const h = harness()
    await seedWork(h)

    h.commanderAgent.status = 'running'
    await h.patrol()
    await h.patrol()
    expect(h.sent).toHaveLength(0)

    h.commanderAgent.status = 'idle'
    await h.patrol()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]!.text).toContain('第 1/3 次提醒')
  })

  it('never wakes when the commander node net is zero even if open questions remain', async () => {
    const h = harness()
    await seedComplex(h)
    await h.ledgerService.record(rootId, 'commander', 'executor', 'blocking_question')

    // work +1, two task -1, one remaining blocking_question +1 => net 0
    const text = renderPersonalLedger({ role: 'commander', ledger: h.ledger() })
    expect(text).toContain('团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：0')
    await h.patrol()
    expect(h.sent).toHaveLength(0)
    expect(h.steered).toHaveLength(0)
  })
})
