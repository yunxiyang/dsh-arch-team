import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import {
  archTeamDomainSpec,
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

function sessionIdOf(session: SessionRef): SessionId {
  return typeof session === 'string' ? session : session.id
}

export class StateStore {
  private readonly locks = new Map<SessionId, Promise<void>>()
  private globalWriteChain: Promise<void> = Promise.resolve()
  private constructor(
    private readonly domain: Domain<typeof archTeamDomainSpec>,
    private readonly table: KvTable<SessionId, Snapshot>,
    private readonly ledgerTable: KvTable<SessionId, Ledger>,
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
    updateLedger: (root: SessionId, change: LedgerChange) => Promise<Ledger>
  }) => Promise<T>): Promise<T> {
    const result = (this.locks.get(rootId) ?? Promise.resolve()).then(() => run({
      read: session => this.read(session),
      update: (session, change) => this.update(rootId, session, change),
      readLedger: root => this.readLedger(root),
      updateLedger: (root, change) => this.updateLedger(rootId, root, change),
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
    return this.ledgerTable.get(rootId) ?? null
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

  private async updateLedger(rootId: SessionId, root: SessionId, change: LedgerChange): Promise<Ledger> {
    if (root !== rootId) throw new Error(`Ledger ${root}: root lock mismatch ${rootId}`)
    const previous = this.readLedger(root)
    const next = ledgerSchema.parse(change(previous))
    if (next.rootSessionId !== root || next.revision !== (previous?.revision ?? 0) + 1) {
      throw new Error(`Ledger ${root}: invalid root identity or revision`)
    }
    await this.ledgerTable.put(root, next)
    return next
  }
}
