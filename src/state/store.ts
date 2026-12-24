import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  archTeamDomainSpec,
  ledgerChannels,
  ledgerSchema,
  rolePromptOverridesSchema,
  checkpointStateSchema,
  snapshotSchema,
  type CheckpointState,
  type Ledger,
  type RolePromptOverrides,
  type Snapshot,
  type TeamRole,
} from './schema.ts'

type Change = (previous: Snapshot | null) => Snapshot
type LedgerChange = (previous: Ledger | null) => Ledger
type SessionRef = Session | SessionId

/** Old-format ledger with any non-zero balance requires explicit force recovery. */
export class LegacyLedgerError extends Error {
  constructor(readonly rootId: SessionId) {
    super(`Ledger ${rootId}: legacy ledger has non-zero balances; explicit force recovery is required`)
    this.name = 'LegacyLedgerError'
  }
}

type StoredLedgerShape =
  | { readonly kind: 'new'; readonly value: Ledger }
  | { readonly kind: 'old'; readonly value: Record<string, unknown> }
  | { readonly kind: 'corrupt' }

/** Detect an old-format ledger without inferring new fields from it. */
function ledgerShapeOf(raw: unknown): StoredLedgerShape {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'corrupt' }
  const record = raw as Record<string, unknown>
  if (record.schemaVersion !== 1) return { kind: 'corrupt' }
  if (typeof record.rootSessionId !== 'string' || record.rootSessionId.length === 0) return { kind: 'corrupt' }
  if (typeof record.revision !== 'number' || !Number.isInteger(record.revision) || record.revision < 1) {
    return { kind: 'corrupt' }
  }
  if (!Array.isArray(record.entries)) return { kind: 'corrupt' }
  const parsed = ledgerSchema.safeParse(record)
  if (parsed.success) return { kind: 'new', value: parsed.data }
  const hasInteractions = Object.hasOwn(record, 'interactions')
  const hasBalanceRevision = Object.hasOwn(record, 'balanceRevision')
  let oldChannel = false
  for (const entry of record.entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    if ((entry as Record<string, unknown>).channel === 'question') oldChannel = true
  }
  if (oldChannel) return { kind: 'old', value: record }
  // The legacy ledger predates both new fields; if either is present while
  // the strict shape still fails, this is a damaged new ledger, not migration.
  if (hasInteractions || hasBalanceRevision) return { kind: 'corrupt' }
  return { kind: 'old', value: record }
}

/** Whether every balance item in an old ledger has been settled to zero. */
function legacyLedgerSettled(raw: Record<string, unknown>): boolean {
  const entries = raw.entries
  if (!Array.isArray(entries)) return false
  return entries.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as Record<string, unknown>).balance === 'number'
    && (entry as Record<string, unknown>).balance === 0)
}

/** Parse a stored ledger into the current strict shape. */
function readStoredLedger(rootId: SessionId, raw: unknown): Ledger | null {
  if (raw === undefined || raw === null) return null
  const shape = ledgerShapeOf(raw)
  if (shape.kind === 'new') return shape.value
  if (shape.kind === 'old') {
    if (legacyLedgerSettled(shape.value)) {
      return { schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: rootId, entries: [], interactions: [] }
    }
    throw new LegacyLedgerError(rootId)
  }
  throw new Error(`Ledger ${rootId}: invalid ledger record`)
}

function sessionIdOf(session: SessionRef): SessionId {
  return typeof session === 'string' ? session : session.id
}

export class StateStore {
  private readonly locks = new Map<SessionId, Promise<void>>()
  private globalWriteChain: Promise<void> = Promise.resolve()
  private constructor(
    private readonly domain: Domain<typeof archTeamDomainSpec>,
    private readonly table: KvTable<SessionId, Snapshot>,
    private readonly ledgerTable: KvTable<SessionId, Record<string, unknown>>,
    private readonly checkpointTable: KvTable<SessionId, CheckpointState>,
    private readonly global: Domain<typeof archTeamDomainSpec>['global'],
  ) {}

  static async open(ctx: Pick<Context, 'storageDomain'>): Promise<StateStore> {
    const domain = await ctx.storageDomain.open(archTeamDomainSpec)
    return new StateStore(domain, domain.table('sessions'), domain.table('ledgers'), domain.table('checkpoints'), domain.global)
  }

  withTeamLock<T>(rootId: SessionId, run: (tx: {
    read: (session: SessionRef) => Snapshot | null
    update: (session: SessionRef, change: Change) => Promise<Snapshot>
    readLedger: (root: SessionId) => Ledger | null
    readStoredLedger: (root: SessionId) => unknown
    updateLedger: (root: SessionId, change: LedgerChange) => Promise<Ledger>
    replaceLedger: (root: SessionId, ledger: Ledger) => Promise<Ledger>
  }) => Promise<T>): Promise<T> {
    const result = (this.locks.get(rootId) ?? Promise.resolve()).then(() => run({
      read: session => this.read(session),
      update: (session, change) => this.update(rootId, session, change),
      readLedger: root => this.readLedger(root),
      readStoredLedger: root => this.ledgerTable.get(root) ?? null,
      updateLedger: (root, change) => this.updateLedger(rootId, root, change),
      replaceLedger: (root, ledger) => this.replaceLedger(rootId, root, ledger),
    }))
    const settled = result.then(() => undefined, () => undefined)
    this.locks.set(rootId, settled)
    void settled.then(() => {
      if (this.locks.get(rootId) === settled) this.locks.delete(rootId)
    })
    return result
  }

  read(session: SessionRef): Snapshot | null {
    return this.table.get(sessionIdOf(session)) ?? null
  }

  async readStored(id: SessionId): Promise<Snapshot | null> {
    return this.read(id)
  }

  readLedger(rootId: SessionId): Ledger | null {
    return readStoredLedger(rootId, this.ledgerTable.get(rootId))
  }

  readCheckpoint(sessionId: SessionId): CheckpointState | null {
    return this.checkpointTable.get(sessionId) ?? null
  }

  async writeCheckpoint(sessionId: SessionId, state: CheckpointState): Promise<void> {
    const parsed = checkpointStateSchema.parse(state)
    await this.checkpointTable.put(sessionId, parsed)
  }

  rolePromptOverrides(): RolePromptOverrides {
    return this.global.get()
  }

  updateRolePrompt(role: TeamRole, prompt: string | null): Promise<RolePromptOverrides> {
    const result = this.globalWriteChain.then(async () => {
      const next = { ...this.rolePromptOverrides() }
      if (prompt === null) delete next[role]
      else next[role] = prompt
      const parsed = rolePromptOverridesSchema.parse(next)
      await this.global.set(parsed)
      return parsed
    })
    this.globalWriteChain = result.then(() => undefined, () => undefined)
    return result
  }

  async create(session: Session | SessionId, build: (previous: null) => Snapshot): Promise<Snapshot> {
    const sessionId = sessionIdOf(session)
    const next = snapshotSchema.parse(build(null))
    if (next.sessionId !== sessionId || next.rootSessionId !== next.sessionId) {
      throw new Error(`Session ${sessionId}: invalid new arch-team root identity`)
    }
    await this.table.put(sessionId, next)
    return next
  }

  entries(): IterableIterator<[SessionId, Snapshot]> {
    return this.table.entries()
  }

  async close(): Promise<void> {
    await this.domain.close()
  }

  private async update(rootId: SessionId, session: SessionRef, change: Change): Promise<Snapshot> {
    const sessionId = sessionIdOf(session)
    const previous = this.read(sessionId)
    const next = snapshotSchema.parse(change(previous))
    if (next.rootSessionId !== rootId || next.sessionId !== sessionId || next.revision !== (previous?.revision ?? 0) + 1
      || (previous && (previous.rootSessionId !== rootId || previous.role !== next.role))) {
      throw new Error(`Session ${sessionId}: invalid arch-team identity or revision`)
    }
    await this.table.put(sessionId, next)
    return next
  }

  private async replaceLedger(rootId: SessionId, root: SessionId, ledger: Ledger): Promise<Ledger> {
    if (root !== rootId) throw new Error(`Ledger ${root}: root lock mismatch ${rootId}`)
    const next = ledgerSchema.parse(ledger)
    if (next.rootSessionId !== root) throw new Error(`Ledger ${root}: invalid root identity`)
    await this.ledgerTable.put(root, next)
    return next
  }

  private async updateLedger(rootId: SessionId, root: SessionId, change: LedgerChange): Promise<Ledger> {
    if (root !== rootId) throw new Error(`Ledger ${root}: root lock mismatch ${rootId}`)
    const raw = this.ledgerTable.get(root) ?? null
    let previous: Ledger | null
    let legacy = false
    if (raw === null) {
      previous = null
    } else {
      const shape = ledgerShapeOf(raw)
      if (shape.kind === 'old') {
        if (!legacyLedgerSettled(shape.value)) throw new LegacyLedgerError(root)
        previous = null
        legacy = true
      } else if (shape.kind === 'new') {
        previous = shape.value
      } else {
        throw new Error(`Ledger ${root}: invalid ledger record`)
      }
    }
    const next = ledgerSchema.parse(change(previous))
    const previousBalanceRevision = previous?.balanceRevision
    const balanceRevisionOk = previous === null
      ? next.balanceRevision === 1
      : next.balanceRevision === previousBalanceRevision
        || next.balanceRevision === (previousBalanceRevision ?? 0) + 1
    const revisionOk = legacy || previous === null
      ? next.revision === 1
      : next.revision === previous.revision + 1
    if (next.rootSessionId !== root || !revisionOk || !balanceRevisionOk) {
      throw new Error(`Ledger ${root}: invalid root identity or revision`)
    }
    await this.ledgerTable.put(root, next)
    return next
  }
}
