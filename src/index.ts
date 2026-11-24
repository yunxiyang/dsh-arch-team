import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { StateStore } from './state/store.ts'
import { TeamService, readyMessage } from './team.ts'
import { installRole, roleForPreset } from './roles.ts'
import { Interactions } from './interaction.ts'
import { installTeamTools } from './tools.ts'
import { Supervisor } from './supervisor.ts'

export const name = 'arch-team'
export const inject = ['agents', 'agentPresets', 'agentTeams', 'sessionPersistence', 'sessionQuery', 'sessions', 'storageDomain', 'subagents', 'systemPrompt', 'tools']

export async function apply(ctx: Context, config: { supervisorIntervalMs?: number } = {}): Promise<void> {
  if (config.supervisorIntervalMs !== undefined && (!Number.isSafeInteger(config.supervisorIntervalMs) || config.supervisorIntervalMs < 1)) {
    throw new Error('supervisorIntervalMs must be a positive integer')
  }
  const store = await StateStore.open(ctx)
  const team = new TeamService(ctx, store)
  const interactions = new Interactions(ctx, store, team)
  const supervisor = new Supervisor(ctx, store, interactions, config.supervisorIntervalMs)
  const disposers = new Map<Agent, () => void>()

  function configure(agent: Agent): ReturnType<typeof roleForPreset> {
    const role = roleForPreset(ctx.agentPresets.composedPreset(agent.ctx))
    disposers.get(agent)?.()
    disposers.delete(agent)
    if (role) {
      const removeRole = installRole(agent, role)
      const removeTools = installTeamTools(agent, role, interactions)
      disposers.set(agent, () => { removeTools(); removeRole() })
    }
    return role
  }

  ctx.on('agent/created', async ({ agent }) => {
    const role = configure(agent)
    if (role && role !== 'architect') await team.bindCreatedMember(agent, role)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposers.get(agent)?.()
    disposers.delete(agent)
  })
  ctx.on('agent-preset/selected', sessionId => {
    const agent = ctx.agents.get(sessionId)
    if (agent) configure(agent)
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
    const role = roleForPreset(ctx.agentPresets.composedPreset(agent.ctx))
    if (role === 'architect' && messages.some(message => message.source.kind === 'user')) {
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
  supervisor.start()
  ctx.logger.info('archTeam storage domain opened')
}
