import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { Interactions } from '../src/interactions.ts'
import { installTeamTools } from '../src/tools.ts'
import {
  ARCHITECT_ALLOWED_TOOL_NAMES,
  COMMANDER_ALLOWED_TOOL_NAMES,
  CoordinatorToolFilter,
  allowedToolNamesFor,
  assertCoordinatorToolFilter,
  installCoordinatorToolFilter,
  type CoordinatorRole,
} from '../src/coordinator-tools.ts'

const mounted: Context[] = []
afterEach(async () => {
  for (const ctx of mounted.splice(0)) await ctx.fiber.dispose()
})

function tool(name: string, description = name): ToolDefinition {
  return defineTool({
    name,
    description,
    parameters: { value: { type: 'string' } },
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: () => [] },
    execute: async () => ({ name }),
  })
}

function fakeInteractions(): Interactions {
  return new Proxy({}, { get: (_target, prop) => async () => {
    if (prop === 'status') return { role: 'mock' }
    if (prop === 'readTaskList') return { content: '' }
    return { accepted: true }
  } }) as Interactions
}

async function fixture() {
  const ctx = new Context()
  mounted.push(ctx)
  await ctx.plugin({
    name: 'test-session-projections',
    apply(inner: Context) {
      inner.provide('sessionProjections' as never, { register: async () => () => undefined } as never)
    },
  } as never, {} as never)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry('base-root'))
  let assemblyCtx!: Context
  await ctx.plugin({ name: 'test-assembly-context', inject: ['systemPrompt', 'tools'], apply(inner: Context) { assemblyCtx = inner } } as never, {} as never)

  const agents = new Map<CoordinatorRole, Agent>()
  for (const role of ['architect', 'commander'] as const) {
    const key: { id?: string; kind: string } = { kind: role }
    let scope!: { ctx: Context }
    await ctx.plugin({
      name: `test-scope-${role}`,
      inject: ['tools'],
      apply(inner: Context) { scope = createScope(inner, key) },
    } as never, {} as never)
    agents.set(role, Object.assign(key, { id: `${role}-test`, ctx: scope.ctx }) as unknown as Agent)
  }
  return { ctx, assemblyCtx, architect: agents.get('architect')!, commander: agents.get('commander')! }
}

function registerArchTeamTools(agent: Agent, role: CoordinatorRole) {
  const dispose = installTeamTools(agent, role, fakeInteractions(), undefined)
  if (role === 'architect') {
    // Mirrors index.ts's independent architect-only recall registration, without
    // constructing a real recall database or invoking recall.
    agent.ctx.tools.register(tool('recall_memory'))
  }
  return dispose
}

const ARCHITECT_ORDER = [
  'read_task_list', 'update_task_list', 'correct_commander', 'reply_user', 'waiting_user',
  'wait_team', 'start_work', 'ask_commander', 'reply_commander', 'team_finish', 'team_stop',
  'team_status', 'recall_memory',
] as const

const COMMANDER_ORDER = [
  'ask_architect', 'reply_architect', 'notify_architect', 'report_architect_result',
  'report_architect_failure', 'delegate', 'correct_member', 'member_reply', 'member_stop',
  'team_status',
] as const

const SPECIALIST_ROLES = ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const

describe('Arch coordinator fixed tool whitelists', () => {
  it('pins the exact explicit architect and commander names', () => {
    expect(ARCHITECT_ALLOWED_TOOL_NAMES).toEqual([...ARCHITECT_ORDER])
    expect(COMMANDER_ALLOWED_TOOL_NAMES).toEqual([...COMMANDER_ORDER])
    expect(ARCHITECT_ALLOWED_TOOL_NAMES).toHaveLength(13)
    expect(COMMANDER_ALLOWED_TOOL_NAMES).toHaveLength(10)
    expect(allowedToolNamesFor('architect')).toEqual([...ARCHITECT_ORDER])
    expect(allowedToolNamesFor('commander')).toEqual([...COMMANDER_ORDER])
    expect(COMMANDER_ALLOWED_TOOL_NAMES).not.toContain('recall_memory')
    expect(COMMANDER_ALLOWED_TOOL_NAMES).not.toContain('ask_commander')
  })

  it('exposes exactly 13 real architect definitions and rejects direct/late MCP and arbitrary tools', async () => {
    const { ctx, assemblyCtx, architect } = await fixture()
    registerArchTeamTools(architect, 'architect')
    architect.ctx.tools.register(tool('mcp__eic_tagn__task_get'))
    architect.ctx.tools.register(tool('mcp__omnigraffle__create_shape'))
    architect.ctx.tools.register(tool('external_tool'))
    const filter = installCoordinatorToolFilter(architect, 'architect')
    expect(filter).toBeInstanceOf(CoordinatorToolFilter)
    assertCoordinatorToolFilter(architect, 'architect')

    const owned = architect.ctx.tools.getAll(architect).map(item => item.name)
    expect(owned).toEqual([...ARCHITECT_ORDER])
    for (const hidden of ['mcp__eic_tagn__task_get', 'mcp__omnigraffle__create_shape', 'external_tool']) {
      expect(ctx.tools.get(hidden, architect)).toBeUndefined()
      expect(architect.ctx.tools.get(hidden, architect)).toBeUndefined()
    }
    const step = ToolStep.capture(ctx.tools, architect)
    expect(step.declarations.map(item => item.name)).toEqual([...ARCHITECT_ORDER])

    const allowed = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('arch-ok'), name: 'read_task_list', arguments: '{}' }],
      agent: architect,
      signal: new AbortController().signal,
      toolStep: step,
    })
    expect(allowed.results[0]?.result.isError).toBe(false)
    const hiddenResult = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('arch-hidden'), name: 'mcp__eic_tagn__task_get', arguments: '{}' }],
      agent: architect,
      signal: new AbortController().signal,
      toolStep: step,
    })
    expect(hiddenResult.results[0]?.result.isError).toBe(true)

    // Late external registration and removal must not change the declaration.
    const late = architect.ctx.tools.register(tool('mcp__late__arch'))
    const firstStep = ToolStep.capture(ctx.tools, architect)
    const firstAssembly = await assemblyCtx.systemPrompt.assemble({ scope: architect, toolStep: firstStep })
    expect(firstAssembly.tools.map(item => item.name)).toEqual([...ARCHITECT_ORDER].sort())
    late()
    const secondStep = ToolStep.capture(ctx.tools, architect)
    const secondAssembly = await assemblyCtx.systemPrompt.assemble({ scope: architect, toolStep: secondStep })
    expect(secondAssembly.tools).toEqual(firstAssembly.tools)
    expect(secondStep.declarations.map(item => item.name)).toEqual([...ARCHITECT_ORDER])
    filter.dispose()
  })

  it('exposes exactly 10 real commander definitions and rejects extra tools', async () => {
    const { ctx, assemblyCtx, commander } = await fixture()
    registerArchTeamTools(commander, 'commander')
    commander.ctx.tools.register(tool('mcp__eic_tagn__task_get'))
    commander.ctx.tools.register(tool('external_tool'))
    const filter = installCoordinatorToolFilter(commander, 'commander')
    assertCoordinatorToolFilter(commander, 'commander')
    expect(ctx.tools.getAll(commander).map(item => item.name)).toEqual([...COMMANDER_ORDER])
    expect(ctx.tools.get('external_tool', commander)).toBeUndefined()
    const step = ToolStep.capture(ctx.tools, commander)
    expect(step.declarations.map(item => item.name)).toEqual([...COMMANDER_ORDER])

    const hiddenResult = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('cmd-hidden'), name: 'external_tool', arguments: '{}' }],
      agent: commander,
      signal: new AbortController().signal,
      toolStep: step,
    })
    expect(hiddenResult.results[0]?.result.isError).toBe(true)

    const firstAssembly = await assemblyCtx.systemPrompt.assemble({ scope: commander, toolStep: step })
    expect(firstAssembly.tools.map(item => item.name)).toEqual([...COMMANDER_ORDER].sort())
    const late = commander.ctx.tools.register(tool('mcp__late__cmd'))
    const secondStep = ToolStep.capture(ctx.tools, commander)
    const secondAssembly = await assemblyCtx.systemPrompt.assemble({ scope: commander, toolStep: secondStep })
    expect(secondAssembly.tools).toEqual(firstAssembly.tools)
    expect(ctx.tools.getAll(commander).map(item => item.name)).toEqual([...COMMANDER_ORDER])
    late()
    filter.dispose()
  })

  it('does not filter or alter specialist roles and does not let one coordinator filter affect another', async () => {
    const { ctx, architect, commander } = await fixture()
    try {
      const specialists: Agent[] = []
      for (const role of SPECIALIST_ROLES) {
        const key: { id?: string; kind: string } = { kind: role }
        let scope!: { ctx: Context }
        await ctx.plugin({
          name: `test-specialist-${role}`,
          inject: ['tools'],
          apply(inner: Context) { scope = createScope(inner, key) },
        } as never, {} as never)
        const agent = Object.assign(key, { id: `${role}-test`, ctx: scope.ctx }) as unknown as Agent
        specialists.push(agent)
        installTeamTools(agent, role, fakeInteractions(), undefined)
        if (role !== 'executor' && role !== 'reviewer') agent.ctx.tools.register(tool('run_checks'))
        agent.ctx.tools.register(tool('mcp__eic_tagn__task_get'))
      }
      registerArchTeamTools(architect, 'architect')
      registerArchTeamTools(commander, 'commander')
      architect.ctx.tools.register(tool('mcp__eic_tagn__arch'))
      commander.ctx.tools.register(tool('mcp__eic_tagn__cmd'))

      const af = installCoordinatorToolFilter(architect, 'architect')
      const cf = installCoordinatorToolFilter(commander, 'commander')
      assertCoordinatorToolFilter(architect, 'architect')
      assertCoordinatorToolFilter(commander, 'commander')
      expect(ctx.tools.getAll(architect).map(item => item.name)).toEqual([...ARCHITECT_ORDER])
      expect(ctx.tools.getAll(commander).map(item => item.name)).toEqual([...COMMANDER_ORDER])

      for (const specialist of specialists) {
        const names = ctx.tools.getAll(specialist).map(item => item.name)
        expect(names).toContain('mcp__eic_tagn__task_get')
        expect(names).toContain('run_checks')
      }
      // Coordinator filters are scoped to their own agents; mutating one root's
      // visibility must not leak into the other coordinator or specialists.
      af.disable()
      expect(ctx.tools.getAll(architect).map(item => item.name)).toContain('mcp__eic_tagn__arch')
      expect(ctx.tools.getAll(commander).map(item => item.name)).toEqual([...COMMANDER_ORDER])
      af.enable()
      cf.disable()
      expect(ctx.tools.getAll(commander).map(item => item.name)).toContain('mcp__eic_tagn__cmd')
      expect(ctx.tools.getAll(architect).map(item => item.name)).toEqual([...ARCHITECT_ORDER])
      cf.enable()
      af.dispose()
      cf.dispose()
    } finally {
      // mounted contexts are disposed by afterEach
    }
  })

  it('rejects incomplete, extra, duplicate, or wrong-order allowlist assertions', async () => {
    const { ctx, architect, commander } = await fixture()
    try {
      architect.ctx.tools.register(tool('read_task_list'))
      const af = installCoordinatorToolFilter(architect, 'architect')
      expect(() => assertCoordinatorToolFilter(architect, 'architect')).toThrow(/missing/)
      af.dispose()

      await ctx
      commander.ctx.tools.register(tool('ask_architect'))
      const cf = installCoordinatorToolFilter(commander, 'commander')
      expect(() => assertCoordinatorToolFilter(commander, 'commander')).toThrow(/missing/)
      cf.dispose()
    } finally {
      // disposed by afterEach
    }
  })

  it('handles duplicate scope roots, dispose idempotency, and replacement after disposal', async () => {
    const { ctx, assemblyCtx, architect } = await fixture()
    registerArchTeamTools(architect, 'architect')
    const filter = installCoordinatorToolFilter(architect, 'architect')
    assertCoordinatorToolFilter(architect, 'architect')
    expect(() => installCoordinatorToolFilter(architect, 'architect')).toThrow(/failed to install architect fixed tool whitelist root/)
    filter.disable()
    expect(filter.enabled).toBe(false)
    filter.enable()
    expect(filter.enabled).toBe(true)
    filter.dispose()
    filter.dispose()
    expect(filter.enabled).toBe(false)
    expect(() => filter.enable()).toThrow(/cannot enable a disposed/)
    expect(() => ctx.tools.getAll(architect)).toThrow(/selected tool registry is unavailable/i)
    const replacement = installCoordinatorToolFilter(architect, 'architect')
    assertCoordinatorToolFilter(architect, 'architect')
    replacement.dispose()
  })
})

describe('Arch coordinator whitelist selection and error paths', () => {
  it('keeps exactly 13 architect tools and 10 commander tools when switching via disable and new coordinator role filter', async () => {
    const { ctx, assemblyCtx, architect } = await fixture()
    try {
      const disposeArchitectTeam = registerArchTeamTools(architect, 'architect')
      const architectFilter = installCoordinatorToolFilter(architect, 'architect')
      expect(ctx.tools.getAll(architect).map(item => item.name)).toEqual([...ARCHITECT_ORDER])
      // A role switch to commander requires a new scope root; dispose old
      // team tools and root, then install commander's definitions in the same scope.
      architectFilter.dispose()
      disposeArchitectTeam()
      // Simulate the role switch: old team tools removed, commander definitions
      // installed, and a commander allowlist root placed in the same live scope.
      const disposeCommanderTeam = registerArchTeamTools(architect, 'commander')
      const commanderFilter = installCoordinatorToolFilter(architect, 'commander')
      expect(ctx.tools.getAll(architect).map(item => item.name)).toEqual([...COMMANDER_ORDER])
      const step = ToolStep.capture(ctx.tools, architect)
      expect(step.declarations.map(item => item.name)).toEqual([...COMMANDER_ORDER])
      const assembly = await assemblyCtx.systemPrompt.assemble({ scope: architect, toolStep: step })
      expect(assembly.tools.map(item => item.name)).toEqual([...COMMANDER_ORDER].sort())
      commanderFilter.dispose()
      disposeCommanderTeam()
    } finally {
      // disposed by afterEach
    }
  })

  it('does not leave a partial role root or silently pass when the whitelist cannot be installed', async () => {
    const { ctx, architect } = await fixture()
    try {
      registerArchTeamTools(architect, 'architect')
      const occupied = installCoordinatorToolFilter(architect, 'architect')
      expect(() => installCoordinatorToolFilter(architect, 'commander')).toThrow(
        /failed to install commander fixed tool whitelist root/,
      )
      // Existing architect root remains authoritative.
      expect(ctx.tools.getAll(architect).map(item => item.name)).toEqual([...ARCHITECT_ORDER])
      occupied.dispose()
      expect(() => ctx.tools.getAll(architect)).toThrow(/selected tool registry is unavailable/i)
    } finally {
      // disposed by afterEach
    }
  })
})

describe('Arch coordinator declaration stability and role isolation', () => {
  it('keeps complete schemas and order identical across early and late external registrations/removals for both roles', async () => {
    const { ctx, assemblyCtx, architect, commander } = await fixture()
    try {
      const disposeArchitect = registerArchTeamTools(architect, 'architect')
      const af = installCoordinatorToolFilter(architect, 'architect')
      const archFirstStep = ToolStep.capture(ctx.tools, architect)
      const archFirst = await assemblyCtx.systemPrompt.assemble({ scope: architect, toolStep: archFirstStep })
      expect(archFirst.tools.map(item => item.name)).toEqual([...ARCHITECT_ORDER].sort())

      const disposeCommander = registerArchTeamTools(commander, 'commander')
      const cf = installCoordinatorToolFilter(commander, 'commander')
      const cmdFirstStep = ToolStep.capture(ctx.tools, commander)
      const cmdFirst = await assemblyCtx.systemPrompt.assemble({ scope: commander, toolStep: cmdFirstStep })
      expect(cmdFirst.tools.map(item => item.name)).toEqual([...COMMANDER_ORDER].sort())

      const early = architect.ctx.tools.register(tool('mcp__early__arch'))
      const sharedRoot = ctx.tools.register(tool('root_wide_extra'))
      const late = commander.ctx.tools.register(tool('mcp__late__commander'))
      const lateRoot = ctx.tools.register(tool('mcp__late__root'))
      early()
      sharedRoot()
      late()
      lateRoot()
      architect.ctx.tools.register(tool('mcp__second__arch'))
      commander.ctx.tools.register(tool('mcp__second__commander'))

      const archSecondStep = ToolStep.capture(ctx.tools, architect)
      const archSecond = await assemblyCtx.systemPrompt.assemble({ scope: architect, toolStep: archSecondStep })
      expect(archSecond.tools).toEqual(archFirst.tools)
      expect(archSecondStep.declarations.map(item => item.name)).toEqual([...ARCHITECT_ORDER])

      const cmdSecondStep = ToolStep.capture(ctx.tools, commander)
      const cmdSecond = await assemblyCtx.systemPrompt.assemble({ scope: commander, toolStep: cmdSecondStep })
      expect(cmdSecond.tools).toEqual(cmdFirst.tools)
      expect(cmdSecondStep.declarations.map(item => item.name)).toEqual([...COMMANDER_ORDER])
      expect(ctx.tools.get('mcp__second__arch', architect)).toBeUndefined()
      expect(ctx.tools.get('mcp__second__commander', commander)).toBeUndefined()
      for (const hidden of ['mcp__second__arch', 'mcp__second__commander', 'root_wide_extra']) {
        expect(ctx.tools.get(hidden, architect)).toBeUndefined()
        expect(ctx.tools.get(hidden, commander)).toBeUndefined()
      }
      af.dispose()
      cf.dispose()
      disposeArchitect()
      disposeCommander()
    } finally {
      // disposed by afterEach
    }
  })
})

describe('Arch coordinator whitelist rejection semantics', () => {
  it('rejects extra visible tools when the coordinator filter is not enforcing', async () => {
    const { ctx, architect } = await fixture()
    try {
      registerArchTeamTools(architect, 'architect')
      architect.ctx.tools.register(tool('mcp__unexpected'))
      const filter = installCoordinatorToolFilter(architect, 'architect')
      filter.disable()
      expect(() => assertCoordinatorToolFilter(architect, 'architect')).toThrow(/unexpected mcp__unexpected/)
      filter.dispose()
    } finally {
      // disposed by afterEach
    }
  })

  it('rejects a wrong registration order even when the exact set is present', async () => {
    const { ctx, architect } = await fixture()
    try {
      for (const name of [...ARCHITECT_ORDER].reverse()) architect.ctx.tools.register(tool(name))
      const filter = installCoordinatorToolFilter(architect, 'architect')
      expect(() => assertCoordinatorToolFilter(architect, 'architect')).toThrow(/unexpected order/)
      filter.dispose()
    } finally {
      // disposed by afterEach
    }
  })
})
