import type { SessionId } from '@deepseek-ai/dsh-session'
import { specialistRoles, type SpecialistRole } from './schema.ts'
import type { Ledger, LedgerChannel, LedgerEntry, LedgerNode } from './schema.ts'
import type { StateStore } from './store.ts'

const routes = new Set([
  'user:architect',
  'architect:user',
  'architect:commander',
  'commander:architect',
  ...specialistRoles.flatMap(role => [`commander:${role}`, `${role}:commander`]),
])

const singleOpenChannels = new Set(['work', 'question', 'task'])
const teamChannels = new Set<LedgerChannel>(['work', 'question', 'task'])

const keyOf = (entry: Pick<LedgerEntry, 'node' | 'peer' | 'channel'>) =>
  `${entry.node}:${entry.peer}:${entry.channel}`

export class LedgerError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'LedgerError'
  }
}

export class LedgerService {
  constructor(private readonly store: StateStore) {}

  async record(rootId: SessionId, from: LedgerNode, to: LedgerNode, channel: LedgerChannel): Promise<Ledger> {
    this.assertRoute(from, to)
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (current) {
        this.assertBalanced(current)
        this.assertSingleOpen(current)
      }
      const entries = this.change(current?.entries ?? [], from, to, channel)
      const next: Ledger = {
        schemaVersion: 1,
        revision: (current?.revision ?? 0) + 1,
        rootSessionId: rootId,
        entries,
      }
      this.assertBalanced(next)
      this.assertSingleOpen(next)
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  async reset(rootId: SessionId): Promise<Ledger | null> {
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (!current) return null
      const next: Ledger = {
        ...current,
        revision: current.revision + 1,
        entries: current.entries.map(entry => ({ ...entry, balance: 0 })),
      }
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  async settleTeam(rootId: SessionId): Promise<Ledger | null> {
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (!current) return null
      this.assertBalanced(current)
      this.assertSingleOpen(current)
      const next: Ledger = {
        ...current,
        revision: current.revision + 1,
        entries: current.entries.map(entry => teamChannels.has(entry.channel)
          ? { ...entry, balance: 0 }
          : entry),
      }
      this.assertBalanced(next)
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  async settleMember(rootId: SessionId, member: LedgerNode): Promise<Ledger | null> {
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (!current) return null
      this.assertBalanced(current)
      this.assertSingleOpen(current)
      const next: Ledger = {
        ...current,
        revision: current.revision + 1,
        entries: current.entries.map(entry => teamChannels.has(entry.channel)
          && ((entry.node === 'commander' && entry.peer === member)
            || (entry.node === member && entry.peer === 'commander'))
          ? { ...entry, balance: 0 }
          : entry),
      }
      this.assertBalanced(next)
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  read(rootId: SessionId): Ledger | null {
    return this.store.readLedger(rootId)
  }

  entries(rootId: SessionId): LedgerEntry[] {
    return [...(this.read(rootId)?.entries ?? [])]
  }

  total(rootId: SessionId): number {
    return this.entries(rootId).reduce((sum, entry) => sum + entry.balance, 0)
  }

  balance(rootId: SessionId, node: LedgerNode, peer: LedgerNode, channel: LedgerChannel): number {
    return this.entries(rootId).find(entry => entry.node === node && entry.peer === peer
      && entry.channel === channel)?.balance ?? 0
  }

  openTaskRoles(rootId: SessionId): SpecialistRole[] {
    const specialists = new Set<string>(specialistRoles)
    const roles = new Set<SpecialistRole>()
    for (const entry of this.entries(rootId)) {
      if (entry.channel !== 'task' || entry.balance === 0) continue
      const role = entry.node === 'commander' ? entry.peer : entry.node
      if (specialists.has(role)) roles.add(role as SpecialistRole)
    }
    return [...roles]
  }

  hasCredit(rootId: SessionId, node: LedgerNode, peer: LedgerNode, channel: LedgerChannel): boolean {
    return this.entries(rootId).some(entry => entry.node === node && entry.peer === peer
      && entry.channel === channel && entry.balance > 0)
  }

  assertValid(rootId: SessionId): void {
    const ledger = this.read(rootId)
    if (!ledger) return
    this.assertBalanced(ledger)
    this.assertSingleOpen(ledger)
  }

  assertSettled(rootId: SessionId): void {
    this.assertSettledChannels(rootId, ['work', 'question', 'task', 'user'])
  }

  assertTeamSettled(rootId: SessionId): void {
    this.assertSettledChannels(rootId, ['work', 'question', 'task'])
  }

  private assertSettledChannels(rootId: SessionId, channels: readonly LedgerChannel[]): void {
    const ledger = this.read(rootId)
    if (!ledger) return
    this.assertBalanced(ledger)
    const unsettled = ledger.entries.filter(entry => entry.balance !== 0 && channels.includes(entry.channel))
    if (unsettled.length > 0) {
      throw new LedgerError(`Team ${rootId}: interactions are still open`, 'ARCH_LEDGER_OPEN')
    }
  }

  assertBalanced(ledger: Ledger): void {
    const entries = new Map(ledger.entries.map(entry => [keyOf(entry), entry]))
    let total = 0
    for (const entry of ledger.entries) {
      if (!routes.has(`${entry.node}:${entry.peer}`)) {
        throw new LedgerError(`Ledger ${ledger.rootSessionId}: invalid route ${entry.node} -> ${entry.peer}`, 'ARCH_LEDGER_ROUTE')
      }
      const reverse = entries.get(keyOf({ ...entry, node: entry.peer, peer: entry.node }))
      if (!reverse || reverse.balance !== -entry.balance) {
        throw new LedgerError(`Ledger ${ledger.rootSessionId}: ${keyOf(entry)} has no matching reverse entry`, 'ARCH_LEDGER_UNBALANCED')
      }
      total += entry.balance
    }
    if (total !== 0) {
      throw new LedgerError(`Ledger ${ledger.rootSessionId}: total balance is ${total}`, 'ARCH_LEDGER_UNBALANCED')
    }
  }

  private assertSingleOpen(ledger: Ledger): void {
    const multiple = ledger.entries.find(entry => singleOpenChannels.has(entry.channel)
      && Math.abs(entry.balance) > 1)
    if (multiple) {
      throw new LedgerError(
        `Ledger ${ledger.rootSessionId}: ${keyOf(multiple)} has ${multiple.balance} open interactions`,
        'ARCH_LEDGER_MULTIPLE',
      )
    }
  }

  private assertRoute(from: LedgerNode, to: LedgerNode): void {
    if (from === to || !routes.has(`${from}:${to}`)) {
      throw new LedgerError(`Invalid team interaction ${from} -> ${to}`, 'ARCH_LEDGER_ROUTE')
    }
  }

  private change(entries: readonly LedgerEntry[], from: LedgerNode, to: LedgerNode, channel: LedgerChannel): LedgerEntry[] {
    const next = new Map(entries.map(entry => [keyOf(entry), { ...entry }]))
    this.add(next, from, to, channel, -1)
    this.add(next, to, from, channel, 1)
    return [...next.values()]
  }

  private add(
    entries: Map<string, LedgerEntry>,
    node: LedgerNode,
    peer: LedgerNode,
    channel: LedgerChannel,
    delta: number,
  ): void {
    const key = keyOf({ node, peer, channel })
    const current = entries.get(key)
    if (current) {
      current.balance += delta
      return
    }
    entries.set(key, { node, peer, channel, balance: delta })
  }
}
