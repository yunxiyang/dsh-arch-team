import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LEDGER_VIEW_ROUTE, watchLedgerView } from '../src/host/ledger-view.ts'
import type { RolePromptClientContext } from '../src/client/role-prompt.tsx'
import { LEDGER_VIEW_ID, registerLedgerView } from '../src/client/role-prompt.tsx'
import { LedgerPanel, LedgerViewContent } from '../src/client/ledger-view.tsx'
vi.mock('@deepseek-ai/dsh-client-ui-primitives', async () => {
  return {
    IconWorkspaceTreeOutlineRegular: () => null,
    StateDot: () => null,
    MarkdownText: ({ text }: { text: string }) => createElement('span', { 'data-markdown-text': text }, text),
  }
})
import { AgentNetworkCard } from '../src/client/agent-network/card.tsx'
import type { Ledger, LedgerInteraction, Snapshot } from '../src/state/schema.ts'
import { memberRoles, type MemberRole } from '../src/state/schema.ts'
import { LedgerService } from '../src/state/ledger.ts'
import { LegacyLedgerError, StateStore } from '../src/state/store.ts'

const root = 'architect-1'
const allRoles: readonly ['architect', ...MemberRole[]] = ['architect', ...memberRoles]

function teamStates(): [string, Snapshot][] {
  const members = Object.fromEntries(memberRoles.map(role => [role, { childId: `${role}-1`, messageId: 'm' }])) as Record<MemberRole, { childId: string; messageId: string }>
  return [
    [root, {
      schemaVersion: 1, revision: 2, rootSessionId: root, sessionId: root, role: 'architect',
      activeTask: true, waitingUser: false, team: { state: 'ready', members },
    }],
    ...memberRoles.map(role => [
      `${role}-1`,
      { schemaVersion: 1, revision: 1, rootSessionId: root, sessionId: `${role}-1`, role } as Snapshot,
    ] as [string, Snapshot]),
  ]
}

function ledgerOf(): Ledger {
  const interactions: LedgerInteraction[] = [
    {
      channel: 'blocking_question', from: 'executor', to: 'commander', body: '执行者长问题\n' + '细节-'.repeat(300),
      delivery: null, createdAt: 10, corrections: [
        { at: 11, by: 'executor', content: '第一条纠正\n含换行' },
        { at: 12, by: 'commander', content: '第二条纠正' },
      ],
    },
    {
      channel: 'async_question', from: 'architect', to: 'commander', body: '架构师问题', delivery: null,
      createdAt: 20, corrections: [],
    },
    {
      channel: 'task', from: 'commander', to: 'executor', body: '执行任务全文', delivery: 'code', createdAt: 30, corrections: [],
    },
    { channel: 'work', from: 'architect', to: 'commander', body: '本轮工作', delivery: null, createdAt: 40, corrections: [] },
  ]
  const entries = new Map<string, Ledger['entries'][number]>()
  for (const item of interactions) {
    entries.set(`${item.to}:${item.from}:${item.channel}`, { node: item.to, peer: item.from, channel: item.channel, balance: 1 })
    entries.set(`${item.from}:${item.to}:${item.channel}`, { node: item.from, peer: item.to, channel: item.channel, balance: -1 })
  }
  // User channel is settled and carries no body. It must not affect team net or render as an item.
  entries.set('architect:user:user', { node: 'architect', peer: 'user', channel: 'user', balance: 0 })
  entries.set('user:architect:user', { node: 'user', peer: 'architect', channel: 'user', balance: 0 })
  return {
    schemaVersion: 1, revision: 7, balanceRevision: 5, rootSessionId: root,
    entries: [...entries.values()], interactions,
  }
}

function stateStore(states: [string, Snapshot][], ledger: Ledger | null | Error) {
  const map = new Map(states.map(([id, state]) => [SessionId(id), state]))
  const store = { readStored: async (id: SessionId) => map.get(id) ?? null }
  const ledgerService = { read: () => { if (ledger instanceof Error) throw ledger; return ledger } }
  return { store, ledgerService, map }
}

function routesFor(store: unknown, ledgerService: unknown) {
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  const ctx = {
    inject: (_names: readonly string[], callback: (c: {
      get(name: string): unknown
      effect(setup: () => () => void): () => void
    }) => void) => callback({
      get: name => name === 'connection' ? { fetch: { register: (route: { path: string; fetch: (request: Request) => Response | Promise<Response> }) => {
        routes.set(route.path, route.fetch)
        return () => undefined
      } } } : undefined,
      effect: (setup: () => () => void) => setup(),
    }),
  }
  watchLedgerView(ctx as never, store as StateStore, ledgerService as LedgerService)
  return routes
}

async function post(route: (request: Request) => Response | Promise<Response>, body: unknown) {
  return route(new Request('http://localhost', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
}

describe('ledger read-only host route', () => {
  it('reads team ledger from root and member sessions, deduplicates both directions, and keeps full body/corrections', async () => {
    const { store, ledgerService } = stateStore(teamStates(), ledgerOf())
    const routes = routesFor(store, ledgerService)
    const response = await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: root })
    expect(response.status).toBe(200)
    const payload = await response.json() as { ok: true; value: Record<string, any> }
    expect(payload.ok).toBe(true)
    expect(payload.value.ledgerRevision).toBe(7)
    expect(payload.value.balanceRevision).toBe(5)
    expect(payload.value.role).toBe('architect')
    expect(payload.value.personal).toBeNull()
    expect(payload.value.roles.map((role: { role: string }) => role.role)).toEqual([...allRoles])
    expect(payload.value.items).toHaveLength(4)
    const blocking = payload.value.items.find((item: { channel: string }) => item.channel === 'blocking_question')
    expect(blocking.body).toBe('执行者长问题\n' + '细节-'.repeat(300))
    expect(blocking.corrections).toHaveLength(2)
    expect(blocking.corrections[0]).toMatchObject({ by: 'executor', byName: '执行者', content: '第一条纠正\n含换行' })
    expect(blocking.delivery).toBeNull()
    expect(blocking.fromName).toBe('执行者')
    expect(blocking.toName).toBe('指挥官')
    expect(payload.value.items.filter((item: { channel: string }) => item.channel === 'blocking_question')).toHaveLength(1)
    const task = payload.value.items.find((item: { channel: string }) => item.channel === 'task')
    expect(task).toMatchObject({ delivery: 'code', deliveryLabel: '代码与单元测试' })

    const member = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: 'commander-1', personalRole: 'commander' })).json() as { ok: true; value: Record<string, any> }
    expect(member.value.role).toBe('commander')
    expect(member.value.rootSessionId).toBe(root)
    expect(member.value.personal).toMatchObject({ role: 'commander', teamNet: 2, waitingForReply: 0, waitingForDelivery: 1, owesReply: 2 })
    // executor has 1 blocking owed answer, and is waiting on one task.
    const executor = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: 'executor-1', personalRole: 'executor' })).json() as { ok: true; value: Record<string, any> }
    expect(executor.value.personal).toMatchObject({ role: 'executor', teamNet: 0, waitingForReply: 1, waitingForDelivery: 0, owesReply: 0, owesDelivery: 1 })
  })

  it('rejects cross-team, unavailable, and malformed sessions without leaking ledger data', async () => {
    const { store, ledgerService } = stateStore(teamStates(), ledgerOf())
    const routes = routesFor(store, ledgerService)
    expect((await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: 'unknown' })).status).toBe(200)
    const missing = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: 'unknown' })).json() as { ok: boolean }
    expect(missing.ok).toBe(false)
    const states = teamStates()
    // A member session that points to another root cannot read this root's ledger.
    const memberIndex = states.findIndex(([id]) => id === 'executor-1')
    states[memberIndex]![1] = { ...states[memberIndex]![1], rootSessionId: 'other-root' } as Snapshot
    const rootStates = states.filter(([id]) => id !== 'other-root')
    const bad = stateStore(rootStates, ledgerOf())
    const badRoutes = routesFor(bad.store, bad.ledgerService)
    const mismatch = await (await post(badRoutes.get(LEDGER_VIEW_ROUTE)!, { sessionId: 'executor-1' })).json() as { ok: boolean; error?: { code: string } }
    expect(mismatch.ok).toBe(false)
    expect(mismatch.error?.code).toBe('dsh-arch-team/ledger-failed')
    const malformed = await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: '' })
    expect(malformed.status).toBe(200)
    const invalidRole = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: root, personalRole: 'unknown' })).json() as { ok: boolean; error?: { code: string } }
    expect(invalidRole.ok).toBe(false)
    expect(invalidRole.error?.code).toBe('dsh-arch-team/bad-request')
  })

  it('returns empty initialized state, uninitialized state, and legacy recovery-required marker without guessing', async () => {
    const emptyLedger: Ledger = { schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root, entries: [], interactions: [] }
    const { store, ledgerService } = stateStore(teamStates(), emptyLedger)
    const empty = await (await post(routesFor(store, ledgerService).get(LEDGER_VIEW_ROUTE)!, { sessionId: root, personalRole: 'architect' })).json() as { ok: true; value: Record<string, any> }
    expect(empty.value).toMatchObject({ initialized: true, recoveryRequired: false, items: [] })
    expect(empty.value.personal).toMatchObject({ teamNet: 0, owesReply: 0, owesDelivery: 0, waitingForReply: 0, waitingForDelivery: 0 })

    const uninitialized = await (await post(routesFor(stateStore(teamStates(), null).store, stateStore(teamStates(), null).ledgerService).get(LEDGER_VIEW_ROUTE)!, { sessionId: root })).json() as { ok: true; value: Record<string, any> }
    expect(uninitialized.value).toMatchObject({ initialized: false, recoveryRequired: false, items: [], personal: null })

    const legacy = await (await post(routesFor(stateStore(teamStates(), null).store, { read: () => { throw new LegacyLedgerError(SessionId(root)) } }).get(LEDGER_VIEW_ROUTE)!, { sessionId: root })).json() as { ok: true; value: Record<string, any> }
    expect(legacy.value).toMatchObject({ initialized: true, recoveryRequired: true, items: [], personal: null })
  })
})

describe('ledger unchanged lightweight response', () => {
  it('returns only the unchanged marker for same root/revision, but a full snapshot for first fetch, revision change, reset, recovery or different root', async () => {
    const initial = ledgerOf()
    const { store, ledgerService } = stateStore(teamStates(), initial)
    const routes = routesFor(store, ledgerService)
    const first = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, { sessionId: root })).json() as { ok: true; value: Record<string, any> }
    expect(first.value.items).toHaveLength(4)
    const unchanged = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, personalRole: 'commander', knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(unchanged.value).toEqual({ unchanged: true, rootSessionId: root, sessionId: root, ledgerRevision: 7 })
    expect(unchanged.value.items).toBeUndefined()

    // A correction changes only ledgerRevision (balanceRevision stays 5): the fast path must not mask it.
    const corrected = { ...initial, revision: 8, interactions: initial.interactions.map((item, index) => index === 0
      ? { ...item, corrections: [...item.corrections, { at: 13, by: 'executor', content: '第三次纠正' }] }
      : item) }
    const correctedRoutes = routesFor(store, { read: () => corrected })
    const fullAfterCorrection = await (await post(correctedRoutes.get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, personalRole: 'commander', knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(fullAfterCorrection.value.unchanged).toBeUndefined()
    expect(fullAfterCorrection.value.items[0].corrections).toHaveLength(3)

    // A different root with the same revision is never conflated with this team.
    const otherRoot = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, knownRootSessionId: 'other-root', knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(otherRoot.value.unchanged).toBeUndefined()
    expect(otherRoot.value.items).toHaveLength(4)

    // Reset/cleared ledger and legacy recovery never return an unchanged shortcut.
    const emptyLedger: Ledger = { schemaVersion: 1, revision: 1, balanceRevision: 1, rootSessionId: root, entries: [], interactions: [] }
    const cleared = await (await post(routesFor(store, { read: () => emptyLedger }).get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(cleared.value).toMatchObject({ ledgerRevision: 1, initialized: true, recoveryRequired: false, items: [] })
    const legacy = await (await post(routesFor(store, { read: () => { throw new LegacyLedgerError(SessionId(root)) } }).get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(legacy.value).toMatchObject({ recoveryRequired: true, items: [] })

    // Uninitialized cannot use a known revision to skip the initialized-state snapshot.
    const uninitializedStore = stateStore(teamStates(), null)
    const uninitialized = await (await post(routesFor(uninitializedStore.store, uninitializedStore.ledgerService).get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: true; value: Record<string, any> }
    expect(uninitialized.value).toMatchObject({ initialized: false, items: [] })
  })

  it('omits long bodies on an unchanged poll, while correction/balance/recovery transitions remain full', async () => {
    const { store } = stateStore(teamStates(), ledgerOf())
    const routes = routesFor(store, { read: () => ledgerOf() })
    const response = await post(routes.get(LEDGER_VIEW_ROUTE)!, {
      sessionId: root, personalRole: 'commander', knownRootSessionId: root, knownLedgerRevision: 7,
    })
    const raw = await response.text()
    expect(raw.length).toBeLessThan(220)
    expect(raw).toContain('"unchanged":true')
    expect(raw).not.toContain('执行者长问题')
    expect(raw).not.toContain('corrections')
  })

  it('validates known snapshot fields and still rejects cross-team sessions before short-circuiting', async () => {
    const { store, ledgerService } = stateStore(teamStates(), ledgerOf())
    const routes = routesFor(store, ledgerService)
    for (const body of [
      { sessionId: root, knownRootSessionId: 1, knownLedgerRevision: 7 },
      { sessionId: root, knownRootSessionId: root, knownLedgerRevision: -1 },
      { sessionId: root, knownRootSessionId: root, knownLedgerRevision: '7' },
    ]) {
      const result = await (await post(routes.get(LEDGER_VIEW_ROUTE)!, body)).json() as { ok: boolean; error?: { code: string } }
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('dsh-arch-team/bad-request')
    }
    const mismatchStates = teamStates()
    const index = mismatchStates.findIndex(([id]) => id === 'executor-1')
    mismatchStates[index]![1] = { ...mismatchStates[index]![1], rootSessionId: 'other-root' } as Snapshot
    const mismatch = await (await post(routesFor(stateStore(mismatchStates, ledgerOf()).store, ledgerService).get(LEDGER_VIEW_ROUTE)!, {
      sessionId: 'executor-1', knownRootSessionId: root, knownLedgerRevision: 7,
    })).json() as { ok: boolean }
    expect(mismatch.ok).toBe(false)
  })
})

describe('ledger tab registration', () => {
  it('registers the ledger view immediately after the prompt (order 41) for team presets and disposes on leaving', () => {
    const preset = observable('standard')
    const current = observable({
      key: 'architect-1',
      keyedHooks: { projection: (name: string) => name === 'agentPreset' ? preset : undefined },
    })
    const registrations: Array<{ active: boolean; id: string; order: number; label: unknown }> = []
    const injected: Array<{ active: boolean }> = []
    const ctx: RolePromptClientContext = {
      uiSession: { adapter: { current } },
      slots: {
        inject: (_name, setup) => {
          const entry = { active: true }
          injected.push(entry)
          const dispose = setup()
          return () => { if (!entry.active) return; entry.active = false; dispose() }
        },
        register: (options) => {
          const entry = { active: true, id: options.id, order: options.order, label: options.label }
          registrations.push(entry)
          return () => { entry.active = false }
        },
      },
    }
    const dispose = registerLedgerView(ctx)
    expect(registrations).toHaveLength(0)
    preset.set('arch-team-architect')
    expect(registrations[0]).toMatchObject({ active: true, id: LEDGER_VIEW_ID, order: 41, label: '账本' })
    preset.set('arch-team-searcher')
    expect(registrations).toHaveLength(1)
    preset.set('pollux')
    expect(injected[0]?.active).toBe(false)
    dispose()
  })
})

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
    set: (next: T) => { value = next; for (const listener of listeners) listener() },
  }
}


describe('ledger panel real component rendering', () => {
  it('renders the real LedgerPanel loading state via React SSR without a task list', () => {
    const markup = renderToStaticMarkup(createElement(LedgerPanel, { sessionId: 'architect-1' }))
    expect(markup).toContain('atledger-view')
    expect(markup).toContain('正在读取账本')
    expect(markup).not.toContain('架构师任务列表')
  })
})




describe('ledger view content states', () => {
  const roles = ['architect', 'commander', 'explorer', 'searcher', 'executor', 'reviewer', 'operator'].map(role => ({ role, name: role, sessionId: role })) as never
  const base = { rootSessionId: root, sessionId: root, role: 'architect', ledgerRevision: 9, balanceRevision: 6, initialized: true, recoveryRequired: false, roles }
  it('renders all-team content with full body and corrections, and personal selection with direction/net', () => {
    const data = {
      ...base, items: [
        {
          channel: 'blocking_question', from: 'executor', to: 'commander', fromName: '执行者', toName: '指挥官',
          delivery: null, deliveryLabel: null, createdAt: 1000, canConfirmReceipt: true,
          body: '完整原文\n不能截断的长文本'.repeat(20),
          corrections: [{ at: 2000, by: 'commander', byName: '指挥官', content: '补充纠正\n完整正文' }],
        },
        {
          channel: 'task', from: 'commander', to: 'executor', fromName: '指挥官', toName: '执行者',
          delivery: 'code', deliveryLabel: '代码与单元测试', createdAt: 3000, canConfirmReceipt: false, body: '任务原文', corrections: [],
        },
      ],
      personal: { role: 'commander', name: '指挥官', teamNet: 0, waitingForReply: 0, waitingForDelivery: 0, owesReply: 1, owesDelivery: 1,
        entries: [{ peer: 'executor', peerName: '执行者', channel: 'blocking_question', balance: 1 }, { peer: 'executor', peerName: '执行者', channel: 'task', balance: -1 }] },
    } as never
    const props = { data, visibleRole: null as never, activeRefreshError: null, onSelectRole: () => undefined, onRetry: () => undefined, onReload: () => undefined }
    const team = renderToStaticMarkup(createElement(LedgerViewContent, props))
    expect(team).toContain('2 项未结清 · 默认全队视角')
    expect(team).toContain('阻塞式提问')
    expect(team).toContain('补充纠正\n完整正文')
    expect(team).toContain('代码与单元测试')
    expect(team).not.toContain('架构师任务列表')
    const personal = renderToStaticMarkup(createElement(LedgerViewContent, { ...props, visibleRole: 'commander' }))
    expect(personal).toContain('我待回应')
    expect(personal).toContain('我在等谁')
    expect(personal).toContain('团队净额')
    expect(personal).toContain('+1 · 待你回应')
    expect(personal).toContain('-1 · 你在等待')
  })
  it('renders empty team, uninitialized, recovery and persistent refresh-error states accessibly', () => {
    const props = { visibleRole: null as never, activeRefreshError: 'offline', onSelectRole: () => undefined, onRetry: () => undefined, onReload: () => undefined }
    const empty = renderToStaticMarkup(createElement(LedgerViewContent, { ...props, data: { ...base, items: [], personal: null } as never }))
    expect(empty).toContain('全队已结清')
    expect(empty).toContain('刷新失败，保留上次内容；点击重试')
    const uninitialized = renderToStaticMarkup(createElement(LedgerViewContent, { ...props, data: { ...base, initialized: false, items: [], personal: null } as never }))
    expect(uninitialized).toContain('账本还未初始化')
    const recovery = renderToStaticMarkup(createElement(LedgerViewContent, { ...props, data: { ...base, recoveryRequired: true, items: [], personal: null } as never }))
    expect(recovery).toContain('账本需要强制恢复')
    expect(recovery).not.toContain('全队已结清')
  })
})
