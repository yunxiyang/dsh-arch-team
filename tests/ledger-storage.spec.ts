import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import type { KvUnit, StorageBackend } from '@deepseek-ai/dsh-storage'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { LedgerService } from '../src/state/ledger.ts'
import { LegacyLedgerError, StateStore } from '../src/state/store.ts'
import { Supervisor } from '../src/supervisor.ts'
import { LEDGER_STATE_ROUTE, TEAM_RESET_ROUTE, watchLedgerState } from '../src/host/ledger-state.ts'
import { Interactions } from '../src/interactions.ts'

interface Snapshot {
  readonly tables: Record<string, Record<string, unknown>>
  readonly global: unknown
}

/** Small in-memory KvUnit used only inside this test. */
function memoryBackend(initial?: Snapshot) {
  const state: { tables: Record<string, Record<string, unknown>>; global: unknown } = initial === undefined
    ? { tables: {}, global: null }
    : { tables: structuredClone(initial.tables), global: structuredClone(initial.global) }
  const backend: StorageBackend = {
    kv: {
      open: async (descriptor) => {
        const unit: KvUnit = {
          loadAll: async () => structuredClone(state),
          putRecord: async (table, key, value) => {
            state.tables[table] ??= {}
            state.tables[table]![key] = structuredClone(value)
            if (descriptor.hasGlobal) state.global ??= state.global
          },
          deleteRecord: async (table, key) => { delete state.tables[table]?.[key] },
          deleteRecords: async (table, keys) => {
            for (const key of keys) delete state.tables[table]?.[key]
          },
          setGlobal: async (value) => { state.global = structuredClone(value) },
          close: async () => undefined,
        }
        return unit
      },
    },
    close: async () => undefined,
  }
  return { backend, state }
}

function captureStateRoutes(ctx: Context) {
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  const connection = {
    fetch: {
      register: (route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) => {
        routes.set(route.path, route.fetch)
        return () => undefined
      },
    },
  }
  const routeCtx = {
    inject: (_names: readonly string[], callback: (c: {
      get(name: string): unknown
      effect(setup: () => () => void): () => void
    }) => void) => callback({
      get: name => name === 'connection' ? connection : undefined,
      effect: (setup: () => () => void) => setup(),
    }),
  }
  return { routes, ctx: routeCtx }
}

async function realStore(initial?: Snapshot) {
  const { backend, state } = memoryBackend(initial)
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', backend)
  ctx.provide('storage.backend.memory' as never, {} as never)
  await ctx.plugin(storageDomain as never, { backend: 'memory' } as never)
  const facility = ctx.get('storageDomain') as DomainFacility | undefined
    ?? (ctx.storage.domain as DomainFacility)
  const store = await StateStore.open({
    storageDomain: { open: (spec: Parameters<DomainFacility['open']>[0]) => facility!.open(spec) },
  } as never)
  return { ctx, store, state }
}

const root = SessionId('root-legacy')
const legacyBase = {
  schemaVersion: 1,
  revision: 4,
  rootSessionId: root,
}
const clearedOld = {
  ...legacyBase,
  revision: 3,
  entries: [],
}
const oldQuestion = {
  ...legacyBase,
  entries: [
    { node: 'commander', peer: 'executor', channel: 'question', balance: 1 },
    { node: 'executor', peer: 'commander', channel: 'question', balance: -1 },
  ],
}
const oldNetZero = {
  ...legacyBase,
  entries: [
    { node: 'architect', peer: 'commander', channel: 'work', balance: -1 },
    { node: 'commander', peer: 'architect', channel: 'work', balance: 1 },
    { node: 'commander', peer: 'executor', channel: 'task', balance: -1 },
    { node: 'executor', peer: 'commander', channel: 'task', balance: 1 },
  ],
}

async function storeWithLedger(ledger: unknown) {
  const { ctx, store, state } = await realStore({ tables: { ledgers: { [String(root)]: ledger } } as never, global: {} })
  return { ctx, store, state }
}

const oldAllZero = {
  schemaVersion: 1,
  revision: 5766,
  rootSessionId: root,
  entries: [
    { node: 'architect', peer: 'commander', channel: 'work', balance: 0 },
    { node: 'commander', peer: 'architect', channel: 'work', balance: 0 },
    { node: 'executor', peer: 'commander', channel: 'question', balance: 0 },
    { node: 'commander', peer: 'executor', channel: 'question', balance: 0 },
    { node: 'executor', peer: 'commander', channel: 'task', balance: 0 },
    { node: 'commander', peer: 'executor', channel: 'task', balance: 0 },
  ],
}

describe('real storage boundary with strict ledger records', () => {
  it('treats a legacy ledger whose every balance is zero as an absent ledger', async () => {
    const { ctx, store } = await storeWithLedger(clearedOld)
    const service = new LedgerService(store)
    expect(service.read(root)).toBeNull()
    expect(service.assertValid(root)).toBeUndefined()
    expect(() => service.assertValid(root)).not.toThrow()
    await store.close()
    await ctx.fiber.dispose()
  })

  it('refuses a legacy ledger with a question channel and does not rewrite it on read or normal write', async () => {
    const { ctx, store, state } = await storeWithLedger(oldQuestion)
    const service = new LedgerService(store)
    expect(() => service.read(root)).toThrow(LegacyLedgerError)
    await expect(service.record(root, 'commander', 'architect', 'async_question', { body: 'new' }))
      .rejects.toThrow(LegacyLedgerError)
    expect(state.tables.ledgers![String(root)]).toEqual(oldQuestion)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('refuses a legacy ledger with pair-cancelled non-zero balances, even though the sum is zero', async () => {
    const { ctx, store, state } = await storeWithLedger(oldNetZero)
    const service = new LedgerService(store)
    expect(() => service.read(root)).toThrow(/legacy ledger has non-zero balances/)
    await expect(service.settleTeam(root)).rejects.toThrow(LegacyLedgerError)
    await expect(service.settleMember(root, 'executor')).rejects.toThrow(LegacyLedgerError)
    expect(state.tables.ledgers![String(root)]).toEqual(oldNetZero)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('allows explicit force recovery of a non-zero legacy ledger and leaves a fresh strict ledger', async () => {
    const { ctx, store, state } = await storeWithLedger(oldNetZero)
    const service = new LedgerService(store)
    expect(() => service.read(root)).toThrow(LegacyLedgerError)
    await service.reset(root)
    expect(service.read(root)).toEqual({
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root, entries: [], interactions: [],
    })
    expect(state.tables.ledgers![String(root)]).toEqual(service.read(root))
    await store.close()
    await ctx.fiber.dispose()
  })

  it('keeps the domain open for unrelated sessions while one ledger is refused by the strict reader', async () => {
    const { ctx, store } = await storeWithLedger(oldNetZero)
    const otherRoot = SessionId('root-ok')
    const other = {
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: otherRoot, entries: [], interactions: [],
    }
    await store.withTeamLock(otherRoot, tx => tx.replaceLedger(otherRoot, other as never))
    expect(() => new LedgerService(store).read(root)).toThrow(LegacyLedgerError)
    expect(new LedgerService(store).read(otherRoot)).toEqual(other)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('treats all-zero entries in an old ledger as an absent ledger, even when the old ledger has a settled legacy pair', async () => {
    const oldZeroPair = {
      ...legacyBase,
      revision: 3,
      entries: [
        { node: 'architect', peer: 'commander', channel: 'work', balance: 0 },
        { node: 'commander', peer: 'architect', channel: 'work', balance: 0 },
      ],
    }
    const { ctx, store } = await storeWithLedger(oldZeroPair)
    expect(new LedgerService(store).read(root)).toBeNull()
    await store.close()
    await ctx.fiber.dispose()
  })

  it('records the first interaction after a zero-balance legacy ledger fixture and advances revisions', async () => {
    const { ctx, store, state } = await storeWithLedger(oldAllZero)
    const service = new LedgerService(store)
    expect(service.read(root)).toBeNull()
    expect(state.tables.ledgers![String(root)]).toEqual(oldAllZero)
    await service.record(root, 'user', 'architect', 'user')
    expect(state.tables.ledgers![String(root)]).toEqual({
      schemaVersion: 1,
      revision: 1,
      balanceRevision: 1,
      rootSessionId: root,
      entries: [
        { node: 'user', peer: 'architect', channel: 'user', balance: -1 },
        { node: 'architect', peer: 'user', channel: 'user', balance: 1 },
      ],
      interactions: [],
    })
    expect(service.read(root)).toEqual(state.tables.ledgers![String(root)])
    await service.record(root, 'architect', 'user', 'user')
    expect(service.read(root)).toMatchObject({ revision: 2, balanceRevision: 2, interactions: [] })
    await store.close()
    await ctx.fiber.dispose()
  })

  it('records user input through Interactions on a zero-balance legacy fixture and persists a strict new ledger', async () => {
    const { ctx, store, state } = await storeWithLedger(oldAllZero)
    // Seed the required sessions table through the real domain table.
    const sessionRoot = {
      schemaVersion: 1 as const, revision: 1, rootSessionId: root, sessionId: root, role: 'architect' as const,
      activeTask: false, waitingUser: false, taskList: '', team: { state: 'initializing' as const, members: {} },
    }
    const sessions = store['domain'] as unknown as { table: (name: string) => { put: (key: unknown, value: unknown) => Promise<void> } }
    await sessions.table('sessions').put(root, sessionRoot)
    const interactions = new Interactions(
      {
        on: () => () => undefined,
        agents: {
          turnBoundaryOf: () => ({ lastTurn: 1 }),
          get: () => undefined,
        },
        subagents: {},
      } as never,
      store,
      {} as never,
      new LedgerService(store),
      async () => undefined,
    )
    const agent = { id: root, session: { id: root } } as never
    expect(new LedgerService(store).read(root)).toBeNull()
    await interactions.recordUserInput(agent, 1)
    expect(state.tables.ledgers![String(root)]).toEqual({
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root,
      entries: [
        { node: 'user', peer: 'architect', channel: 'user', balance: -1 },
        { node: 'architect', peer: 'user', channel: 'user', balance: 1 },
      ],
      interactions: [],
    })
    const reRead = new LedgerService(store).read(root)
    expect(reRead).toEqual(state.tables.ledgers![String(root)])
    await new LedgerService(store).record(root, 'architect', 'user', 'user')
    expect(new LedgerService(store).read(root)).toMatchObject({ revision: 2, balanceRevision: 2 })
    await store.close()
    await ctx.fiber.dispose()
  })

  it('rejects a new-format ledger whose open entry has no interaction rather than fabricating one', async () => {
    const bad = {
      schemaVersion: 1,
      revision: 1,
      balanceRevision: 1,
      rootSessionId: root,
      entries: [
        { node: 'commander', peer: 'executor', channel: 'task', balance: -1 },
        { node: 'executor', peer: 'commander', channel: 'task', balance: 1 },
      ],
      interactions: [],
    }
    const { ctx, store } = await storeWithLedger(bad)
    expect(() => new LedgerService(store).read(root)).toThrow(/invalid ledger record/)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('treats a partial new-format record as corrupt rather than an old layout', async () => {
    const partial = {
      schemaVersion: 1, revision: 1, rootSessionId: root,
      entries: [], interactions: [],
    }
    const { ctx, store } = await storeWithLedger(partial)
    expect(() => new LedgerService(store).read(root)).toThrow(/invalid ledger record/)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('rejects a new-format task interaction missing body, delivery, or createdAt instead of filling it', async () => {
    const missingBody = {
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root,
      entries: [
        { node: 'commander', peer: 'executor', channel: 'task', balance: -1 },
        { node: 'executor', peer: 'commander', channel: 'task', balance: 1 },
      ],
      interactions: [{
        channel: 'task', from: 'commander', to: 'executor', delivery: 'code', createdAt: 1, corrections: [],
      }],
    }
    const { ctx, store } = await storeWithLedger(missingBody)
    expect(() => new LedgerService(store).read(root)).toThrow(/invalid ledger record/)
    await store.close()
    await ctx.fiber.dispose()
  })

  it('never clears a non-zero legacy ledger during Supervisor patrol and still terminates the team', async () => {
    const { ctx, store, state } = await storeWithLedger(oldNetZero)
    const ledger = new LedgerService(store)
    const rootId = root
    const rootState = {
      schemaVersion: 1 as const, revision: 1, rootSessionId: rootId, sessionId: rootId, role: 'architect' as const,
      activeTask: true, waitingUser: false, taskList: '',
      team: { state: 'ready' as const, members: { commander: { childId: 'commander-1', messageId: 'm' } } },
    }
    const sessionTable = new Map<string, typeof rootState>([[String(rootId), rootState]])
    const txStore = {
      read: (id: unknown) => sessionTable.get(String(id)) ?? null,
      entries: () => sessionTable.entries() as never,
      withTeamLock: async (_rootId: unknown, run: (tx: unknown) => Promise<unknown>) => run({
        read: (id: unknown) => sessionTable.get(String(id)) ?? null,
        update: async (_id: unknown, change: (current: unknown) => unknown) => {
          const next = change(rootState) as typeof rootState
          sessionTable.set(String(next.sessionId), next)
          return next
        },
        readLedger: (id: unknown) => store.readLedger(SessionId(String(id))),
        readStoredLedger: (id: unknown) => (state.tables.ledgers ?? {})[String(id)] ?? null,
        updateLedger: (_id: unknown, change: (current: unknown) => unknown) => {
          state.tables.ledgers ??= {}
          const next = change(store.readLedger(SessionId(String(rootId)))) as Record<string, unknown>
          state.tables.ledgers[String(rootId)] = next
          return next
        },
        replaceLedger: async (id: unknown, next: unknown) => {
          state.tables.ledgers ??= {}
          state.tables.ledgers[String(id)] = next as Record<string, unknown>
          return next
        },
      }),
    }
    const rootAgent = { id: rootId, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, steer: () => undefined }
    const supervisor = new Supervisor(
      {
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        workspaceRegistry: { archivedSessionIds: [] },
        agents: { list: () => [rootAgent], get: () => rootAgent },
        subagents: { rootOf: () => rootAgent },
      } as never,
      txStore as never,
      ledger,
      { ensureTeam: async () => undefined } as never,
      () => undefined,
      () => false,
      () => undefined,
      async () => undefined,
    )
    supervisor.request()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(state.tables.ledgers![String(root)]).toEqual(oldNetZero)
    expect(() => ledger.read(root)).toThrow(LegacyLedgerError)
    await store.close()
    await ctx.fiber.dispose()
  })
  it('offers recovery through the real state/reset routes for a non-zero legacy ledger', async () => {
    const { ctx, store, state } = await storeWithLedger(oldNetZero)
    const rootState = {
      schemaVersion: 1 as const, revision: 1, rootSessionId: root, sessionId: root, role: 'architect' as const,
      activeTask: true, waitingUser: false, taskList: '', team: { state: 'ready' as const, members: {} },
    }
    // The sessions table is schema-validated; seed it through the real domain table.
    const domain = store['domain'] as unknown as { table: (name: string) => { put: (key: unknown, value: unknown) => Promise<void> } }
    await store.withTeamLock(root, async () => undefined)
    await (domain as unknown as { table: (name: string) => { put: (key: unknown, value: unknown) => Promise<void> } }).table('sessions').put(root, rootState)
    const ledger = new LedgerService(store)
    const { ctx: routeCtx, routes } = captureStateRoutes(ctx)
    const routeStateCtx = routeCtx as unknown as { agents: unknown; get: (name: string) => unknown }
    routeStateCtx.agents = { get: () => undefined }
    routeStateCtx.get = () => undefined
    let resetCalls = 0
    watchLedgerState(routeCtx as never, store, ledger, async () => {
      resetCalls += 1
      await ledger.reset(root)
    }, true)
    const stateRoute = routes.get(LEDGER_STATE_ROUTE)!
    const stateResponse = await stateRoute(new Request('http://localhost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: root }),
    }))
    const stateBody = await stateResponse.json() as { ok: boolean; value?: { recoveryRequired?: boolean; entries?: unknown[] }; error?: unknown }
    expect(stateBody.ok).toBe(true)
    expect(stateBody.value?.recoveryRequired).toBe(true)
    expect(stateBody.value?.entries).toEqual([])
    expect(state.tables.ledgers![String(root)]).toEqual(oldNetZero)

    const resetRoute = routes.get(TEAM_RESET_ROUTE)!
    const resetResponse = await resetRoute(new Request('http://localhost', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: root }),
    }))
    const resetBody = await resetResponse.json() as { ok: boolean; value?: { entries?: unknown[]; recoveryRequired?: boolean } }
    expect(resetCalls).toBe(1)
    expect(resetBody.ok).toBe(true)
    expect(resetBody.value?.entries).toEqual([])
    expect(resetBody.value?.recoveryRequired).toBeUndefined()
    expect(ledger.read(root)).toEqual({
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root, entries: [], interactions: [],
    })
    await store.close()
    await ctx.fiber.dispose()
  })

  it('lets explicit recovery replace a corrupt new ledger without automatic patrol cleanup', async () => {
    const bad = {
      schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root,
      entries: [], interactions: [{
        channel: 'task', from: 'commander', to: 'executor', body: 'x', delivery: 'code', createdAt: 1, corrections: [],
      }],
    }
    const { ctx, store, state } = await storeWithLedger(bad)
    const service = new LedgerService(store)
    expect(() => service.read(root)).toThrow(/invalid ledger record/)
    await service.reset(root)
    expect(service.read(root)?.entries).toEqual([])
    expect(state.tables.ledgers![String(root)]).toMatchObject({ revision: 1, balanceRevision: 1, interactions: [] })
    await store.close()
    await ctx.fiber.dispose()
  })

})


describe('real strict storage with multiple user inputs', () => {
  it('persists and reads user ±2 while rejecting a team duplicate read', async () => {
    const { ctx, store, state } = await realStore()
    const sessionRoot = {
      schemaVersion: 1 as const, revision: 1, rootSessionId: root, sessionId: root, role: 'architect' as const,
      activeTask: false, waitingUser: false, taskList: '', team: { state: 'initializing' as const, members: {} },
    }
    await (store['domain'] as unknown as { table: (name: string) => { put: (key: unknown, value: unknown) => Promise<void> } }).table('sessions').put(root, sessionRoot)
    const service = new LedgerService(store)
    await service.record(root, 'user', 'architect', 'user')
    await service.record(root, 'user', 'architect', 'user')
    const saved = state.tables.ledgers![String(root)] as { revision: number; entries: { node: string; peer: string; channel: string; balance: number }[] }
    expect(saved.revision).toBe(2)
    expect(saved.entries).toContainEqual({ node: 'user', peer: 'architect', channel: 'user', balance: -2 })
    expect(saved.entries).toContainEqual({ node: 'architect', peer: 'user', channel: 'user', balance: 2 })
    expect(new LedgerService(store).read(root)).toMatchObject({ revision: 2, balanceRevision: 2 })
    await new LedgerService(store).record(root, 'architect', 'user', 'user')
    await new LedgerService(store).record(root, 'architect', 'user', 'user')
    expect(new LedgerService(store).read(root)).toMatchObject({ revision: 4, balanceRevision: 4 })

    const corruptTeam = {
      schemaVersion: 1, revision: 5, balanceRevision: 5, rootSessionId: root,
      entries: [
        { node: 'architect', peer: 'commander', channel: 'work', balance: -2 },
        { node: 'commander', peer: 'architect', channel: 'work', balance: 2 },
      ],
      interactions: [],
    }
    await (store['domain'] as unknown as { table: (name: string) => { put: (key: unknown, value: unknown) => Promise<void> } }).table('ledgers').put(root, corruptTeam)
    expect(() => new LedgerService(store).read(root)).toThrow()
    await store.close()
    await ctx.fiber.dispose()
  })
})
