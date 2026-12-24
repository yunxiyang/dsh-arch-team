import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { LedgerService } from '../src/state/ledger.ts'
import { ledgerSchema, type Ledger } from '../src/state/schema.ts'
import type { StateStore } from '../src/state/store.ts'

function ledgerFixture(initial: Ledger | null = null) {
  let current: Ledger | null = initial
  const store = {
    readLedger: () => current,
    withTeamLock: async (
      _rootId: ReturnType<typeof SessionId>,
      run: (tx: {
        read: () => null
        update: () => Promise<never>
        readLedger: () => Ledger | null
        readStoredLedger: () => unknown
        updateLedger: (_root: ReturnType<typeof SessionId>, change: (previous: Ledger | null) => Ledger) => Promise<Ledger>
        replaceLedger: (_root: ReturnType<typeof SessionId>, ledger: Ledger) => Promise<Ledger>
      }) => Promise<unknown>,
    ) => run({
      read: () => null,
      update: () => Promise.reject(new Error('unexpected session update')),
      readLedger: () => current,
      readStoredLedger: () => current,
      updateLedger: async (_root, change) => {
        const next = change(current as Ledger | null)
        current = next
        return next
      },
      replaceLedger: async (_root, ledger) => {
        current = ledger
        return ledger
      },
    }),
  } as unknown as StateStore
  return {
    service: new LedgerService(store),
    current: () => current as Ledger | null,
  }
}

const root = SessionId('ledger-root')

function entry(node: string, peer: string, channel: string, balance: number) {
  return { node, peer, channel, balance } as never
}

describe('team ledger', () => {
  it('opens and closes async_question with direction and original body', async () => {
    const { service, current } = ledgerFixture()

    await service.record(root, 'architect', 'commander', 'async_question', {
      body: '完整问题正文\n第二行',
      createdAt: 1_000,
    })

    expect(service.balance(root, 'architect', 'commander', 'async_question')).toBe(-1)
    expect(service.balance(root, 'commander', 'architect', 'async_question')).toBe(1)
    expect(current()?.interactions).toEqual([{
      channel: 'async_question',
      from: 'architect',
      to: 'commander',
      body: '完整问题正文\n第二行',
      delivery: null,
      createdAt: 1_000,
      corrections: [],
    }])

    await service.record(root, 'commander', 'architect', 'async_question')
    expect(service.balance(root, 'architect', 'commander', 'async_question')).toBe(0)
    expect(service.balance(root, 'commander', 'architect', 'async_question')).toBe(0)
    expect(current()?.interactions).toEqual([])
  })

  it('refuses a second open interaction in the same channel direction', async () => {
    const { service, current } = ledgerFixture()

    await service.record(root, 'architect', 'commander', 'async_question', { body: 'first' })
    const before = current()

    await expect(service.record(root, 'architect', 'commander', 'async_question', { body: 'second' }))
      .rejects.toThrow(/already has an open interaction|2 open interactions/)
    expect(current()).toBe(before)
  })

  it('refuses opening the reverse async_question while one direction is open', async () => {
    const { service } = ledgerFixture()
    await service.record(root, 'architect', 'commander', 'async_question', { body: 'Q' })

    await expect(service.record(root, 'commander', 'architect', 'async_question', { body: 'Q2' }))
      .rejects.toThrow(/already has an open interaction/)
  })

  it('refuses closing an interaction that is not open', async () => {
    const { service } = ledgerFixture()
    await expect(service.record(root, 'commander', 'architect', 'async_question'))
      .rejects.toThrow(/no open async_question interaction/)
  })

  it('records blocking_question bodies and closes through commander->specialist', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'executor', 'commander', 'blocking_question', { body: '成员问题原文', createdAt: 2_000 })
    expect(current()?.interactions[0]).toMatchObject({
      channel: 'blocking_question',
      from: 'executor',
      to: 'commander',
      body: '成员问题原文',
    })
    await service.record(root, 'commander', 'executor', 'blocking_question')
    expect(service.balance(root, 'executor', 'commander', 'blocking_question')).toBe(0)
    expect(current()?.interactions).toEqual([])
  })

  it('records task delivery kind and reports open task roles', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'commander', 'executor', 'task', {
      body: '任务完整原文',
      delivery: 'code',
      createdAt: 3_000,
    })
    expect(service.openTaskRoles(root)).toEqual(['executor'])
    expect(current()?.interactions[0]).toMatchObject({
      channel: 'task',
      from: 'commander',
      to: 'executor',
      body: '任务完整原文',
      delivery: 'code',
    })
    await expect(service.record(root, 'commander', 'explorer', 'task', {
      body: 'x',
      delivery: 'code',
    })).rejects.toThrow(/matching delivery kind/)

    await service.record(root, 'executor', 'commander', 'task')
    expect(service.openTaskRoles(root)).toEqual([])
    expect(current()?.interactions).toEqual([])
  })

  it('attaches corrections without changing balances or balanceRevision', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'architect', 'commander', 'work', { body: 'work 原文', createdAt: 4_000 })
    const before = current()!
    expect(before.balanceRevision).toBe(1)
    expect(before.revision).toBe(1)

    await service.addCorrection(root, 'work', 'architect', 'commander', 'architect', '第一处纠正', 5_000)
    await service.addCorrection(root, 'work', 'architect', 'commander', 'architect', '第二处纠正', 6_000)

    const after = current()!
    expect(after.balanceRevision).toBe(1)
    expect(after.revision).toBe(3)
    expect(after.entries).toEqual(before.entries)
    expect(after.interactions[0]).toMatchObject({
      body: 'work 原文',
      corrections: [
        { at: 5_000, by: 'architect', content: '第一处纠正' },
        { at: 6_000, by: 'architect', content: '第二处纠正' },
      ],
    })
  })

  it('reset replaces the ledger with a fresh settled record', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'architect', 'commander', 'work', { body: 'work' })
    await service.record(root, 'commander', 'executor', 'task', { body: 'task', delivery: 'code' })
    await service.record(root, 'executor', 'commander', 'blocking_question', { body: 'question' })
    const before = current()!
    expect(before.interactions).toHaveLength(3)

    await service.reset(root)
    const after = current()!
    expect(after).toEqual({
      schemaVersion: 1,
      revision: 1,
      balanceRevision: 1,
      rootSessionId: root,
      entries: [],
      interactions: [],
    })
  })

  it('explicit reset creates a fresh ledger when no ledger record exists', async () => {
    const { service, current } = ledgerFixture(null)
    await service.reset(root)
    expect(current()).toEqual({
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root, entries: [], interactions: [],
    })
  })

  it('settleMember clears only commander<->member task/blocking_question records', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'architect', 'commander', 'work', { body: 'work' })
    await service.record(root, 'commander', 'executor', 'task', { body: 'task', delivery: 'code' })
    await service.record(root, 'operator', 'commander', 'blocking_question', { body: 'operator question' })
    await service.record(root, 'architect', 'commander', 'async_question', { body: 'async' })

    await service.settleMember(root, 'executor')
    const read = service.read(root)!
    expect(service.balance(root, 'commander', 'executor', 'task')).toBe(0)
    expect(read.interactions.map(item => item.channel).sort()).toEqual([
      'async_question', 'blocking_question', 'work',
    ])
    expect(service.balance(root, 'architect', 'commander', 'work')).toBe(-1)
    expect(service.balance(root, 'operator', 'commander', 'blocking_question')).toBe(-1)

    await service.settleTeam(root)
    expect(service.read(root)!.interactions).toEqual([])
    expect(service.entries(root).filter(e => e.channel !== 'user').every(e => e.balance === 0)).toBe(true)
  })
})


describe('user-channel accumulation and strict schema boundaries', () => {
  it('permits multiple real user inputs to accumulate and replies to close them one at a time', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'user', 'architect', 'user')
    await service.record(root, 'user', 'architect', 'user')
    expect(service.balance(root, 'user', 'architect', 'user')).toBe(-2)
    expect(service.balance(root, 'architect', 'user', 'user')).toBe(2)
    expect(service.total(root)).toBe(0)
    expect(ledgerSchema.safeParse(current()).success).toBe(true)

    await service.record(root, 'architect', 'user', 'user')
    expect(service.balance(root, 'user', 'architect', 'user')).toBe(-1)
    expect(service.balance(root, 'architect', 'user', 'user')).toBe(1)
    expect(ledgerSchema.safeParse(current()).success).toBe(true)
    await service.record(root, 'architect', 'user', 'user')
    expect(service.balance(root, 'user', 'architect', 'user')).toBe(0)
    expect(service.balance(root, 'architect', 'user', 'user')).toBe(0)
    await expect(service.record(root, 'architect', 'user', 'user')).rejects.toThrow('no open user interaction to close')
  })

  it('accepts a new user input when one user debt is already open, and settles each debt separately', async () => {
    const { service, current } = ledgerFixture()
    await service.record(root, 'user', 'architect', 'user')
    await service.record(root, 'user', 'architect', 'user')
    expect(service.balance(root, 'user', 'architect', 'user')).toBe(-2)
    await service.record(root, 'architect', 'user', 'user')
    expect(service.balance(root, 'user', 'architect', 'user')).toBe(-1)
    await service.record(root, 'architect', 'user', 'user')
    expect(ledgerSchema.safeParse(current()).success).toBe(true)
  })

  it('still rejects multi-open balances on every team channel and user imbalance or non-integer schema data', () => {
    const base = { schemaVersion: 1 as const, revision: 1, balanceRevision: 1, rootSessionId: root }
    for (const channel of ['work', 'task', 'blocking_question', 'async_question'] as const) {
      const [a, b] = channel === 'work' || channel === 'async_question'
        ? ['architect', 'commander']
        : ['commander', 'executor']
      const ledger = {
        ...base, interactions: [],
        entries: [
          { node: a, peer: b, channel, balance: -2 },
          { node: b, peer: a, channel, balance: 2 },
        ],
      }
      const parsed = ledgerSchema.safeParse(ledger)
      expect(parsed.success).toBe(false)
      if (!parsed.success) expect(parsed.error.issues.some(issue => issue.message.includes('has balance -2'))).toBe(true)
    }
    expect(ledgerSchema.safeParse({
      ...base, interactions: [],
      entries: [
        { node: 'user', peer: 'architect', channel: 'user', balance: -2 },
        { node: 'architect', peer: 'user', channel: 'user', balance: 1 },
      ],
    }).success).toBe(false)
    expect(ledgerSchema.safeParse({
      ...base, interactions: [],
      entries: [
        { node: 'user', peer: 'architect', channel: 'user', balance: -1.5 },
        { node: 'architect', peer: 'user', channel: 'user', balance: 1.5 },
      ],
    }).success).toBe(false)
  })
})
