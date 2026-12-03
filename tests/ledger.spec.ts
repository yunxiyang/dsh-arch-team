import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'
import { LedgerService } from '../src/state/ledger.ts'
import type { Ledger } from '../src/state/schema.ts'
import type { StateStore } from '../src/state/store.ts'

function ledgerFixture() {
  let current: Ledger | null = null
  const store = {
    readLedger: () => current,
    withTeamLock: async <T>(
      _rootId: ReturnType<typeof SessionId>,
      run: (tx: {
        read: () => null
        update: () => Promise<never>
        readLedger: () => Ledger | null
        updateLedger: (_root: ReturnType<typeof SessionId>, change: (previous: Ledger | null) => Ledger) => Promise<Ledger>
      }) => Promise<T>,
    ): Promise<T> => run({
      read: () => null,
      update: () => Promise.reject(new Error('unexpected session update')),
      readLedger: () => current,
      updateLedger: async (_root, change) => {
        current = change(current)
        return current
      },
    }),
  } as unknown as StateStore
  return {
    service: new LedgerService(store),
    current: () => current,
  }
}

describe('team ledger', () => {
  it('records a question credit on the receiving node', async () => {
    const { service } = ledgerFixture()
    const root = SessionId('ledger-direction')

    await service.record(root, 'architect', 'commander', 'question')

    expect(service.balance(root, 'architect', 'commander', 'question')).toBe(-1)
    expect(service.balance(root, 'commander', 'architect', 'question')).toBe(1)
  })

  it('refuses a second open interaction in the same channel', async () => {
    const { service, current } = ledgerFixture()
    const root = SessionId('ledger-single-open')

    await service.record(root, 'architect', 'commander', 'question')
    const before = current()

    await expect(service.record(root, 'architect', 'commander', 'question'))
      .rejects.toThrow(/2 open interactions/)
    expect(current()).toBe(before)
  })

  it('reports member tasks that still block the architect report close', async () => {
    const { service } = ledgerFixture()
    const root = SessionId('ledger-member-task')

    await service.record(root, 'commander', 'executor', 'task')
    expect(service.openTaskRoles(root)).toEqual(['executor'])

    await service.record(root, 'executor', 'commander', 'task')
    expect(service.openTaskRoles(root)).toEqual([])
  })
})
