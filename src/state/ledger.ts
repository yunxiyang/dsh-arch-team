import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  deliveryOwners,
  specialistRoles,
  teamLedgerChannels,
  type DeliveryKind,
  type Ledger,
  type LedgerChannel,
  type LedgerEntry,
  type LedgerInteraction,
  type LedgerNode,
  type SpecialistRole,
  type TeamLedgerChannel,
} from './schema.ts'
import type { StateStore } from './store.ts'

const routes = new Set([
  'user:architect',
  'architect:user',
  'architect:commander',
  'commander:architect',
  ...specialistRoles.flatMap(role => [`commander:${role}`, `${role}:commander`]),
])

const openingRoutes: Readonly<Record<TeamLedgerChannel, readonly { readonly from: LedgerNode; readonly to: LedgerNode }[]>> = {
  work: [{ from: 'architect', to: 'commander' }],
  task: specialistRoles.map(role => ({ from: 'commander', to: role })),
  blocking_question: specialistRoles.map(role => ({ from: role, to: 'commander' })),
  async_question: [
    { from: 'architect', to: 'commander' },
    { from: 'commander', to: 'architect' },
  ],
}

const singleOpenChannels = new Set<LedgerChannel>(teamLedgerChannels)
const teamChannels: ReadonlySet<LedgerChannel> = new Set<LedgerChannel>(teamLedgerChannels)

export function interactionKey(
  channel: TeamLedgerChannel,
  from: string,
  to: string,
): string {
  return `${channel}:${from}:${to}`
}

/** Whether the channel permits the given peer pair. */
export function channelPairAllowed(channel: LedgerChannel, a: string, b: string): boolean {
  if (channel === 'user') return (a === 'user' && b === 'architect') || (a === 'architect' && b === 'user')
  if (channel === 'work' || channel === 'async_question') {
    return (a === 'architect' && b === 'commander') || (a === 'commander' && b === 'architect')
  }
  return (a === 'commander' && (specialistRoles as readonly string[]).includes(b))
    || (b === 'commander' && (specialistRoles as readonly string[]).includes(a))
}

const keyOf = (entry: Pick<LedgerEntry, 'node' | 'peer' | 'channel'>) =>
  `${entry.node}:${entry.peer}:${entry.channel}`

export interface OpenLedgerInteraction {
  readonly body: string
  readonly delivery?: DeliveryKind
  readonly createdAt?: number
}

export class LedgerError extends Error {
  constructor(message: string, readonly code: string) {
    super(message)
    this.name = 'LedgerError'
  }
}

export class LedgerService {
  constructor(private readonly store: StateStore) {}

  async record(
    rootId: SessionId,
    from: LedgerNode,
    to: LedgerNode,
    channel: LedgerChannel,
    open?: OpenLedgerInteraction,
  ): Promise<Ledger> {
    this.assertRoute(from, to)
    this.assertChannelRoute(channel, from, to, open !== undefined)
    if (channel === 'user' && open !== undefined) {
      throw new LedgerError('user channel does not accept interaction body', 'ARCH_BAD_CALL')
    }
    if (channel !== 'user' && open === undefined) {
      // closing a team interaction: require the reverse entry to be open
    }
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (current) {
        this.assertBalanced(current)
        this.assertSingleOpen(current)
      }
      let interactions: LedgerInteraction[] = current?.interactions ?? []
      if (channel === 'user') {
        if (from === 'architect' && to === 'user') {
          if (current === null || this.entryBalance(current.entries, 'architect', 'user', 'user') <= 0) {
            throw new LedgerError(`Ledger ${rootId}: no open user interaction to close`, 'ARCH_LEDGER_NO_DEBT')
          }
        }
      } else if (open !== undefined) {
        const teamChannel = channel as TeamLedgerChannel
        if (current !== null
          && (this.entryBalance(current.entries, from, to, channel) !== 0
            || this.entryBalance(current.entries, to, from, channel) !== 0)) {
          throw new LedgerError(
            `Ledger ${rootId}: ${channel} between ${from} and ${to} already has an open interaction`,
            'ARCH_LEDGER_OPEN',
          )
        }
        if (interactions.some(item => interactionKey(item.channel, item.from, item.to)
          === interactionKey(teamChannel, from, to))) {
          throw new LedgerError(
            `Ledger ${rootId}: ${channel} between ${from} and ${to} already has an open interaction`,
            'ARCH_LEDGER_OPEN',
          )
        }
        if (teamChannel === 'task') {
          if (open.delivery === undefined || deliveryOwners[open.delivery] !== to) {
            throw new LedgerError(
              `Ledger ${rootId}: task ${from}->${to} requires matching delivery kind`,
              'ARCH_DELIVERY_TARGET',
            )
          }
        }
        interactions = [...interactions, {
          channel: teamChannel,
          from,
          to,
          body: open.body,
          delivery: teamChannel === 'task' ? open.delivery ?? null : null,
          createdAt: open.createdAt ?? Date.now(),
          corrections: [],
        }]
      } else {
        const teamChannel = channel as TeamLedgerChannel
        if (current === null || this.entryBalance(current.entries, to, from, channel) >= 0) {
          throw new LedgerError(
            `Ledger ${rootId}: no open ${channel} interaction from ${to} to ${from} to close`,
            'ARCH_LEDGER_NO_DEBT',
          )
        }
        const key = interactionKey(teamChannel, to, from)
        interactions = interactions.filter(item => interactionKey(item.channel, item.from, item.to) !== key)
      }
      const entries = this.change(current?.entries ?? [], from, to, channel)
      const next: Ledger = {
        schemaVersion: 1,
        revision: (current?.revision ?? 0) + 1,
        balanceRevision: (current?.balanceRevision ?? 0) + 1,
        rootSessionId: rootId,
        entries,
        interactions,
      }
      this.assertBalanced(next)
      this.assertSingleOpen(next)
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  /** Attach a verbatim correction without changing balances or the balance revision. */
  async addCorrection(
    rootId: SessionId,
    channel: 'work' | 'task',
    from: LedgerNode,
    to: LedgerNode,
    by: LedgerNode,
    content: string,
    at = Date.now(),
  ): Promise<Ledger> {
    this.assertRoute(from, to)
    this.assertChannelRoute(channel, from, to, true)
    const expectedBy = channel === 'work' ? 'architect' : 'commander'
    if (by !== expectedBy) {
      throw new LedgerError(`Ledger ${rootId}: ${channel} correction must be sent by ${expectedBy}`, 'ARCH_BAD_CALL')
    }
    return this.store.withTeamLock(rootId, async tx => {
      const current = tx.readLedger(rootId)
      if (current === null) {
        throw new LedgerError(`Ledger ${rootId}: no open ${channel} interaction to correct`, 'ARCH_LEDGER_NO_DEBT')
      }
      this.assertBalanced(current)
      this.assertSingleOpen(current)
      if (this.entryBalance(current.entries, from, to, channel) >= 0) {
        throw new LedgerError(`Ledger ${rootId}: no open ${channel} interaction from ${from} to ${to} to correct`, 'ARCH_LEDGER_NO_DEBT')
      }
      const key = interactionKey(channel, from, to)
      const index = current.interactions.findIndex(item => interactionKey(item.channel, item.from, item.to) === key)
      if (index < 0) {
        throw new LedgerError(`Ledger ${rootId}: open ${channel} interaction has no recorded body to correct`, 'ARCH_LEDGER_INCONSISTENT')
      }
      const base = current.interactions[index]!
      const interaction: LedgerInteraction = {
        ...base,
        corrections: [...base.corrections, { at, by, content }],
      }
      const interactions = [...current.interactions.slice(0, index), interaction, ...current.interactions.slice(index + 1)]
      const next: Ledger = { ...current, revision: current.revision + 1, interactions }
      this.assertBalanced(next)
      this.assertSingleOpen(next)
      await tx.updateLedger(rootId, () => next)
      return next
    })
  }

  async reset(rootId: SessionId): Promise<Ledger | null> {
    return this.store.withTeamLock(rootId, async tx => {
      const raw = tx.readStoredLedger(rootId)
      // Explicit force recovery is the only path that may replace an old or
      // otherwise unreadable ledger record with a fresh settled ledger.
      const next: Ledger = {
        schemaVersion: 1,
        revision: 1,
        balanceRevision: 1,
        rootSessionId: rootId,
        entries: [],
        interactions: [],
      }
      await tx.replaceLedger(rootId, next)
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
        balanceRevision: current.balanceRevision + 1,
        entries: current.entries.map(entry => teamChannels.has(entry.channel)
          ? { ...entry, balance: 0 }
          : entry),
        interactions: [],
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
      const isMemberPair = (entry: Pick<LedgerEntry, 'node' | 'peer'>) =>
        (entry.node === 'commander' && entry.peer === member)
        || (entry.node === member && entry.peer === 'commander')
      const next: Ledger = {
        ...current,
        revision: current.revision + 1,
        balanceRevision: current.balanceRevision + 1,
        entries: current.entries.map(entry => teamChannels.has(entry.channel) && isMemberPair(entry)
          ? { ...entry, balance: 0 }
          : entry),
        interactions: current.interactions.filter(item => !(teamChannels.has(item.channel)
          && isMemberPair({ node: item.from, peer: item.to }))),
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
    return this.read(rootId)?.entries.find(entry => entry.node === node && entry.peer === peer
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
    this.assertSettledChannels(rootId, ledgerChannelsAll)
  }

  assertTeamSettled(rootId: SessionId): void {
    this.assertSettledChannels(rootId, [...teamLedgerChannels])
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
      if (!channelPairAllowed(entry.channel, entry.node, entry.peer)) {
        throw new LedgerError(`Ledger ${ledger.rootSessionId}: ${entry.channel} cannot connect ${entry.node} and ${entry.peer}`, 'ARCH_LEDGER_ROUTE')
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

  private assertChannelRoute(channel: LedgerChannel, from: LedgerNode, to: LedgerNode, opening: boolean): void {
    if (channel === 'user') {
      if ((from === 'user' && to === 'architect') || (from === 'architect' && to === 'user')) return
      throw new LedgerError(`Invalid user channel route ${from} -> ${to}`, 'ARCH_LEDGER_ROUTE')
    }
    const allowed = openingRoutes[channel].some(route => opening
      ? route.from === from && route.to === to
      : route.to === from && route.from === to)
    if (!allowed) {
      throw new LedgerError(
        `Invalid ${channel} ${opening ? 'open' : 'close'} route ${from} -> ${to}`,
        'ARCH_LEDGER_ROUTE',
      )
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

  private entryBalance(
    entries: readonly LedgerEntry[],
    node: LedgerNode,
    peer: LedgerNode,
    channel: LedgerChannel,
  ): number {
    return entries.find(entry => entry.node === node && entry.peer === peer && entry.channel === channel)?.balance ?? 0
  }
}

const ledgerChannelsAll: readonly LedgerChannel[] = [
  ...teamLedgerChannels,
  'user',
]
