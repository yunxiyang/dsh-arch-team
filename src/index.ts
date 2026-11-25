import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { SessionId } from '@deepseek-ai/dsh-session'
import { StateStore } from './state/store.ts'
import { TeamService, readyMessage } from './team.ts'
import { installRole, roleForPreset } from './roles.ts'
import { Interactions } from './interaction.ts'
import { installTeamTools } from './tools.ts'
import { Supervisor } from './supervisor.ts'

export const name = 'arch-team'
export const inject = ['agents', 'agentPresets', 'agentTeams', 'sessionPersistence', 'sessionProjections', 'sessionQuery', 'sessions', 'storageDomain', 'subagents', 'systemPrompt', 'tools']

export async function apply(ctx: Context, config: { supervisorIntervalMs?: number } = {}): Promise<void> {
  if (config.supervisorIntervalMs !== undefined && (!Number.isSafeInteger(config.supervisorIntervalMs) || config.supervisorIntervalMs < 1)) {
    throw new Error('supervisorIntervalMs must be a positive integer')
  }
  const store = await StateStore.open(ctx)
  const team = new TeamService(ctx, store)
  const interactions = new Interactions(ctx, store, team)
  const supervisor = new Supervisor(ctx, store, interactions, config.supervisorIntervalMs)
  const disposers = new Map<Agent, () => void>()
  const selectedPresets = new WeakMap<Agent, string>()
  const observedPresets = new WeakMap<Agent, string | null>()
  let presetProjection!: { stateOf(session: Agent['session']): string | null }

  function updateObservedPreset(agent: Agent): string | null {
    const value = presetProjection.stateOf(agent.session)
    observedPresets.set(agent, value)
    return value
  }

  function declaredPreset(agent: Agent, composed = ctx.agentPresets.composedPreset(agent.ctx)): string | null | undefined {
    return selectedPresets.get(agent) ?? observedPresets.get(agent) ?? updateObservedPreset(agent) ?? composed
  }

  async function alignComposition(agent: Agent): Promise<string | null> {
    const declared = declaredPreset(agent)
    const composed = ctx.agentPresets.composedPreset(agent.ctx)
    if (declared !== null && declared !== undefined && declared !== composed) {
      await ctx.agentPresets.recompose(agent.ctx, declared)
    }
    return declared ?? composed ?? null
  }

  function configure(agent: Agent): ReturnType<typeof roleForPreset> {
    const role = roleForPreset(declaredPreset(agent))
    if (role && disposers.has(agent)) return role
    disposers.get(agent)?.()
    disposers.delete(agent)
    if (role) {
      const removeRole = installRole(agent, role)
      const removeTools = installTeamTools(agent, role, interactions)
      disposers.set(agent, () => { removeTools(); removeRole() })
    }
    return role
  }

  function assertConfigured(agent: Agent, role: NonNullable<ReturnType<typeof roleForPreset>>): void {
    if (!disposers.has(agent) || agent.ctx.tools.get('team_status', agent) === undefined) {
      throw new Error(`Session ${agent.id}: ${role} role tools are not installed in its Agent scope`)
    }
  }

  ctx.on('agent/created', async ({ agent }) => {
    const role = configure(agent)
    if (role) assertConfigured(agent, role)
    if (role && role !== 'architect') await team.bindCreatedMember(agent, role)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposers.get(agent)?.()
    disposers.delete(agent)
  })
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    const agent = ctx.agents.get(sessionId)
    if (!agent) return
    selectedPresets.set(agent, preset)
    observedPresets.set(agent, preset)
    configure(agent)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle' && disposers.has(agent)) supervisor.onIdle()
  })
  // Consume member readiness before preset hooks add model input.
  ctx.on('agent/pre-step', async ({ agent, messages, step }, next) => {
    if (step === 1 && team.isInitializingMember(agent.id)) {
      const inputs = messages.filter(message => String(message.source.kind) !== 'working-directory')
      const message = inputs[0]
      const block = message?.content[0]
      if (inputs.length === 1 && message?.source.kind === 'user' && message.content.length === 1
        && block?.type === 'text' && block.text === readyMessage) {
        return { kind: 'enter', messages: [] }
      }
    }
    return next()
  }, { prepend: true })
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const firstTurn = ctx.agents.turnBoundaryOf(agent.session).lastTurn === 0
    if (firstTurn) await alignComposition(agent)
    const role = configure(agent)
    if (messages.length > 0) ctx.logger.info(`arch-team pre-step: Session ${agent.id}, declared=${String(declaredPreset(agent))}, composed=${String(ctx.agentPresets.composedPreset(agent.ctx))}, role=${String(role)}, installed=${String(disposers.has(agent))}, tools=${ctx.tools.definitions(agent).map(tool => tool.name).filter(name => name.startsWith('team_')).join(',')}`)
    if (role) assertConfigured(agent, role)
    if (role) {
      const modelSelection = agent.model.current()
      if (modelSelection === undefined) throw new Error(`Session ${agent.id}: role ${role} has no model selection`)
      const resolved = await ctx.tools.resolve({ agent, modelSelection, signal })
      const toolSetNames = [...resolved.view(agent).keys()]
      resolved.dispose()
      if (!toolSetNames.includes('team_status')) {
        throw new Error(`Session ${agent.id}: role ${role} is installed but the step tool set is missing team_status (${toolSetNames.join(', ') || 'empty'})`)
      }
    }
    const composed = ctx.agentPresets.composedPreset(agent.ctx)
    if (firstTurn && composed !== null && composed !== undefined && composed !== declaredPreset(agent)) {
      throw new Error(`Session ${agent.id}: declared preset ${String(declaredPreset(agent))} is not composed (${composed})`)
    }
    const hasUserInput = messages.some(message => message.content.some(block => block.type === 'text'
      && !block.text.startsWith('<system-reminder>')))
    if (role === 'architect' && hasUserInput) {
      await team.installArchitect(agent, signal)
      await team.ensureTeam(agent, signal)
      supervisor.track(agent.id)
    }
    const prepared = await next()
    if (!role || prepared.kind !== 'enter') return prepared
    const admitted = await interactions.admit(agent, prepared.messages)
    if (messages.length > 0 && admitted.length !== prepared.messages.length
      && admitted.every(message => String(message.source.kind) === 'runtime-context')) {
      return { ...prepared, messages: [] }
    }
    return { ...prepared, messages: admitted }
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' && event.type !== 'tool/result') return
    const agent = ctx.agents.get(session.id)
    if (!agent || !disposers.has(agent)) return
    const observe = event.type === 'user/message' ? () => interactions.observeInput(agent, event.data)
      : () => interactions.observeWaitResult(agent, event.data.message.toolCallId)
    queueMicrotask(() => { void observe().catch(error => ctx.logger.error(error)) })
  })
  ctx.effect(() => async () => {
    interactions.dispose()
    await supervisor.dispose()
    await store.close()
    for (const dispose of disposers.values()) dispose()
    disposers.clear()
  })
  const { agentPresetProjectionDefinition } = await import('@deepseek-ai/dsh-agent-preset-registry')
  presetProjection = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  for (const agent of ctx.agents.list()) configure(agent)
  supervisor.start()
  ctx.logger.info('archTeam storage domain opened')
}
