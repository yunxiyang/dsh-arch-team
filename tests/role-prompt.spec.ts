import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ROLE_PROMPT_ROUTE, watchRolePrompt } from '../src/host/role-prompt.ts'
import { installRole, roleInstructionFor, roleInstructions } from '../src/roles.ts'
import {
  ROLE_PROMPT_ROLES,
  ROLE_PROMPT_VIEW_ID,
  clearRolePromptDraft,
  installRolePromptView,
  readRolePromptDraft,
  writeRolePromptDraft,
  type RolePromptClientContext,
} from '../src/client/role-prompt.tsx'
import type { MemberRole, RolePromptOverrides, Snapshot, TeamRole } from '../src/state/schema.ts'
import { StateStore } from '../src/state/store.ts'

type State = Snapshot

const memberRoles = ROLE_PROMPT_ROLES.slice(1) as MemberRole[]

function teamEntries(suffix: string): [string, State][] {
  const rootId = `architect-${suffix}`
  const members = Object.fromEntries(memberRoles.map(role => [
    role,
    { childId: `${role}-${suffix}`, messageId: 'ready' },
  ])) as Record<MemberRole, { childId: string; messageId: string }>
  const entries: [string, State][] = [[rootId, {
    schemaVersion: 1,
    revision: 1,
    rootSessionId: rootId,
    sessionId: rootId,
    role: 'architect',
    activeTask: false,
    waitingUser: false,
    team: { state: 'ready', members },
  }]]
  for (const role of memberRoles) {
    entries.push([`${role}-${suffix}`, {
      schemaVersion: 1,
      revision: 1,
      rootSessionId: rootId,
      sessionId: `${role}-${suffix}`,
      role,
    } as State])
  }
  return entries
}

function stateStore(initial: readonly [string, State][]) {
  const states = new Map(initial.map(([id, state]) => [SessionId(id), state]))
  let rolePromptOverrides: RolePromptOverrides = {}
  const store = {
    async readStored(id: SessionId) {
      return states.get(id) ?? null
    },
    rolePromptOverrides: () => rolePromptOverrides,
    async updateRolePrompt(role: TeamRole, prompt: string | null) {
      const next = { ...rolePromptOverrides }
      if (prompt === null) delete next[role]
      else next[role] = prompt
      rolePromptOverrides = next
      return next
    },
  }
  return { store, rolePromptOverrides: () => rolePromptOverrides }
}

function captureRoutes(agent: { status: string } | undefined = undefined) {
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  const register = vi.fn((route: {
    path: string
    fetch: (request: Request) => Response | Promise<Response>
  }) => {
    routes.set(route.path, route.fetch)
    return () => undefined
  })
  const ctx = {
    agents: { get: () => agent },
    inject: (
      _names: readonly string[],
      callback: (injected: {
        get(name: string): unknown
        effect(setup: () => () => void): () => void
      }) => void,
    ) => callback({
      get: name => name === 'connection' ? { fetch: { register } } : undefined,
      effect: (setup: () => () => void) => setup(),
    }),
  }
  return { ctx, routes }
}

async function post(route: (request: Request) => Response | Promise<Response>, body: unknown) {
  return route(new Request('http://localhost', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

describe('role prompt host API', () => {
  it('reads, updates and resets the architect prompt', async () => {
    const { store, rolePromptOverrides } = stateStore(teamEntries('1'))
    const { ctx, routes } = captureRoutes()
    watchRolePrompt(ctx as never, store as never)
    const route = routes.get(ROLE_PROMPT_ROUTE)!

    const initial = await post(route, { sessionId: 'architect-1' })
    expect(await initial.json()).toEqual({
      ok: true,
      value: {
        role: 'architect',
        prompt: roleInstructions.architect,
        defaultPrompt: roleInstructions.architect,
        customized: false,
      },
    })

    const saved = await post(route, { sessionId: 'architect-1', prompt: 'custom architect' })
    expect(await saved.json()).toMatchObject({
      ok: true,
      value: { role: 'architect', prompt: 'custom architect', customized: true },
    })
    expect(rolePromptOverrides()).toEqual({ architect: 'custom architect' })

    const reset = await post(route, { sessionId: 'architect-1', prompt: null })
    expect(await reset.json()).toMatchObject({
      ok: true,
      value: { role: 'architect', prompt: roleInstructions.architect, customized: false },
    })
    expect(rolePromptOverrides()).toEqual({})
  })

  it('shares overrides across all teams by role and keeps roles independent', async () => {
    const { store } = stateStore([...teamEntries('1'), ...teamEntries('2')])
    const { ctx, routes } = captureRoutes()
    watchRolePrompt(ctx as never, store as never)
    const route = routes.get(ROLE_PROMPT_ROUTE)!

    await post(route, { sessionId: 'architect-1', prompt: 'shared architect' })
    const otherArchitect = await post(route, { sessionId: 'architect-2' })
    expect(await otherArchitect.json()).toMatchObject({
      ok: true,
      value: { role: 'architect', prompt: 'shared architect', customized: true },
    })

    await post(route, { sessionId: 'searcher-1', prompt: 'shared searcher' })
    const otherSearcher = await post(route, { sessionId: 'searcher-2' })
    expect(await otherSearcher.json()).toMatchObject({
      ok: true,
      value: { role: 'searcher', prompt: 'shared searcher', customized: true },
    })

    const commander = await post(route, { sessionId: 'commander-1' })
    expect(await commander.json()).toMatchObject({
      ok: true,
      value: { role: 'commander', prompt: roleInstructions.commander, customized: false },
    })

    await post(route, { sessionId: 'commander-1', prompt: 'shared commander' })
    const otherCommander = await post(route, { sessionId: 'commander-2' })
    expect(await otherCommander.json()).toMatchObject({
      ok: true,
      value: { role: 'commander', prompt: 'shared commander', customized: true },
    })

    await post(route, { sessionId: 'searcher-2', prompt: null })
    const resetSearcher = await post(route, { sessionId: 'searcher-1' })
    expect(await resetSearcher.json()).toMatchObject({
      ok: true,
      value: { role: 'searcher', prompt: roleInstructions.searcher, customized: false },
    })
    const architectUnchanged = await post(route, { sessionId: 'architect-2' })
    expect(await architectUnchanged.json()).toMatchObject({
      ok: true,
      value: { role: 'architect', prompt: 'shared architect', customized: true },
    })
  })

  it('rejects a member session that is not assigned to its claimed team', async () => {
    const entries = teamEntries('1')
    entries.push(['searcher-other', {
      schemaVersion: 1,
      revision: 1,
      rootSessionId: 'architect-1',
      sessionId: 'searcher-other',
      role: 'searcher',
    }])
    const { store } = stateStore(entries)
    const { ctx, routes } = captureRoutes()
    watchRolePrompt(ctx as never, store as never)

    const response = await post(routes.get(ROLE_PROMPT_ROUTE)!, {
      sessionId: 'searcher-other',
      prompt: 'should not save',
    })
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: 'dsh-arch-team/role-prompt-failed' },
    })
  })

  it('refuses a prompt change while the session Agent is running', async () => {
    const { store, rolePromptOverrides } = stateStore(teamEntries('1'))
    const { ctx, routes } = captureRoutes({ status: 'running' })
    watchRolePrompt(ctx as never, store as never)

    const response = await post(routes.get(ROLE_PROMPT_ROUTE)!, {
      sessionId: 'architect-1',
      prompt: 'custom',
    })
    expect(await response.json()).toMatchObject({
      ok: false,
      error: {
        code: 'dsh-arch-team/prompt-busy',
        message: '当前 Agent 正在运行；本轮结束后再修改提示词',
      },
    })
    expect(rolePromptOverrides()).toEqual({})
  })
})

describe('global role prompt storage', () => {
  it('serializes concurrent role updates without losing either role', async () => {
    let value: RolePromptOverrides = {}
    const global = {
      get: () => value,
      set: async (next: RolePromptOverrides) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        value = next
      },
    }
    const store = await StateStore.open({
      storageDomain: {
        open: async () => ({
          global,
          table: () => ({
            get: () => null,
            put: async () => undefined,
            entries: () => [][Symbol.iterator](),
          }),
        }),
      },
    } as never)

    await Promise.all([
      store.updateRolePrompt('architect', 'global architect'),
      store.updateRolePrompt('searcher', 'global searcher'),
    ])

    expect(store.rolePromptOverrides()).toEqual({
      architect: 'global architect',
      searcher: 'global searcher',
    })
  })
})

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next: T) => {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

interface ProjectionObservable {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

describe('dynamic conversation view registration', () => {
  it('registers only for fixed arch-team role presets', () => {
    const preset = observable('standard')
    const current = observable({
      key: 'architect-1',
      keyedHooks: {
        projection: (name: string) => name === 'agentPreset' ? preset : undefined,
      },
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
          return () => {
            if (!entry.active) return
            entry.active = false
            dispose()
          }
        },
        register: (options) => {
          const entry = { active: true, id: options.id, order: options.order, label: options.label }
          registrations.push(entry)
          return () => { entry.active = false }
        },
      },
    }

    const dispose = installRolePromptView(ctx)
    expect(registrations).toHaveLength(0)

    preset.set('arch-team-architect')
    expect(registrations).toHaveLength(1)
    expect(registrations[0]).toMatchObject({
      active: true,
      id: ROLE_PROMPT_VIEW_ID,
      order: 40,
      label: '提示词',
    })

    preset.set('arch-team-searcher')
    expect(registrations).toHaveLength(1)
    expect(registrations[0]?.active).toBe(true)

    preset.set('pollux')
    expect(injected[0]?.active).toBe(false)

    preset.set('arch-team-operator')
    expect(registrations).toHaveLength(2)
    expect(registrations[1]?.active).toBe(true)

    dispose()
    expect(registrations[1]?.active).toBe(false)
  })
})

describe('role prompt provider', () => {
  it('resolves the current instruction on each system-prompt assembly', () => {
    let provider: string | (() => string) | undefined
    const section = vi.fn((value: { text: string | (() => string) }) => {
      provider = value.text
      return () => undefined
    })
    const agent = {
      ctx: {
        tools: { restrict: () => () => undefined },
        systemPrompt: { section },
      },
    }
    let instruction = 'first'
    const dispose = installRole(agent as never, 'architect', () => instruction)
    expect(typeof provider).toBe('function')
    expect((provider as () => string)()).toBe('first')
    instruction = 'second'
    expect((provider as () => string)()).toBe('second')
    dispose()
  })

  it('uses the global override for only its role', () => {
    expect(roleInstructionFor({ searcher: 'custom searcher' }, 'searcher')).toBe('custom searcher')
    expect(roleInstructionFor({ searcher: 'custom searcher' }, 'reviewer')).toBe(roleInstructions.reviewer)
  })
})

describe('role prompt local draft', () => {
  it('round-trips global drafts per role', () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
    })

    expect(writeRolePromptDraft('architect', 'draft architect')).toBeNull()
    expect(writeRolePromptDraft('searcher', 'draft searcher')).toBeNull()
    expect(readRolePromptDraft('architect')).toBe('draft architect')
    expect(readRolePromptDraft('searcher')).toBe('draft searcher')

    clearRolePromptDraft('architect')
    expect(readRolePromptDraft('architect')).toBeNull()
    expect(readRolePromptDraft('searcher')).toBe('draft searcher')
  })
})
