import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-workspace'
import { SessionId } from '@deepseek-ai/dsh-session'
import { CacheGuard } from './host/cache-guard.ts'
import { ContextCheckpoint } from './host/context-checkpoint.ts'
import { MemberBoundary } from './host/member-boundary.ts'
import { watchLedgerState } from './host/ledger-state.ts'
import { watchLedgerView } from './host/ledger-view.ts'
import { replayContextProjectionDefinition } from './host/replay-context.ts'
import { watchSubagentCompact } from './host/subagent-compact.ts'
import { watchCommanderModel } from './host/commander-model.ts'
import { watchRolePrompt } from './host/role-prompt.ts'
import { SilentModeStore, watchSilentMode } from './host/silent-mode.ts'
import { LedgerService } from './state/ledger.ts'
import { StateStore } from './state/store.ts'
import { TeamService, readyMessage } from './team.ts'
import { installRole, roleForPreset, roleInstructionFor } from './roles.ts'
import { createMemoryRecallTool } from './memory-recall.ts'
import { prepareSessionMemory } from './compaction/prepare.ts'
import { defaultDatabasePath } from './compaction/store.ts'
import { Interactions } from './interactions.ts'
import { installTeamTools } from './tools.ts'
import { assertCoordinatorToolFilter, installCoordinatorToolFilter, type CoordinatorToolFilter, type CoordinatorRole } from './coordinator-tools.ts'
import { Supervisor } from './supervisor.ts'
import { terminalPreStepDecision } from './architect-terminal.ts'
import { specialistRoles } from './state/schema.ts'
import { filterIgnoredSettlements, hasBusinessInput, partitionWaitingInput } from './waiting-user.ts'
import {
  claimDeferredTeamModel,
  syncTeamMemberModel,
  syncTeamMemberModelAtTurnStart,
} from './team-model.ts'
import { usesNativeTeamModelSelection } from './runtime-version.ts'
import { gatePreStepUserInput } from './user-input-gate.ts'

export const name = 'arch-team'
export const inject = ['agents', 'agentPresets', 'agentTeams', 'commands', 'llm', 'sessionPersistence', 'sessionProjections', 'sessionQuery', 'sessions', 'storageDomain', 'subagents', 'systemPrompt', 'tokenMeter', 'tools', 'userQuestions', 'workspaceRegistry']

export async function apply(ctx: Context): Promise<void> {
  const { agentPresetProjectionDefinition } = await import('@deepseek-ai/dsh-agent-preset-registry')
  const presetProjection = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  const replayProjection = await ctx.sessionProjections.register(replayContextProjectionDefinition)
  const nativeModelSelection = usesNativeTeamModelSelection()
  const store = await StateStore.open(ctx)
  const team = new TeamService(ctx, store)
  const ledger = new LedgerService(store)
  const replayTokens = (session: Agent['session']) => replayProjection.stateOf(session).totalTokens
  const checkpoint = new ContextCheckpoint(ctx, store, replayTokens)
  const boundary = new MemberBoundary(ctx, checkpoint)
  ctx.effect(() => checkpoint.installGuard(), 'arch-team: context checkpoint guard')
  watchSubagentCompact(ctx, store)
  if (!nativeModelSelection) watchCommanderModel(ctx, store)
  watchRolePrompt(ctx, store)
  watchLedgerView(ctx, store, ledger)
  const silentModes = new SilentModeStore()
  watchSilentMode(ctx, silentModes)
  const interactionsRef: { current?: Interactions } = {}
  const supervisor = new Supervisor(
    ctx,
    store,
    ledger,
    team,
    rootId => interactionsRef.current?.cancelQuestions(rootId),
    (rootId, memberId) => interactionsRef.current?.isMemberStopping(rootId, memberId) ?? false,
    rootId => interactionsRef.current?.clearMemberStopping(rootId),
    rootId => interactionsRef.current?.clearWaitingState(rootId) ?? Promise.resolve(),
  )
  const interactions = new Interactions(ctx, store, team, ledger, rootId => supervisor.stopTeam(rootId))
  interactionsRef.current = interactions
  const cacheGuard = new CacheGuard(ctx, replayTokens, sessionId => silentModes.isEnabled(sessionId))
  watchLedgerState(
    ctx,
    store,
    ledger,
    sessionId => supervisor.forceReset(SessionId(sessionId)),
    nativeModelSelection,
  )
  supervisor.start()
  const disposers = new Map<Agent, () => void>()
  const coordinatorFilters = new Map<Agent, CoordinatorToolFilter>()
  const selectedPresets = new WeakMap<Agent, string>()
  const observedPresets = new WeakMap<Agent, string | null>()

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

  function coordinatorRole(role: ReturnType<typeof roleForPreset>): CoordinatorRole | undefined {
    return role === 'architect' || role === 'commander' ? role : undefined
  }

  function disposeAgentResources(agent: Agent): void {
    const dispose = disposers.get(agent)
    disposers.delete(agent)
    dispose?.()
  }

  function disposeAgentFilter(agent: Agent): void {
    const filter = coordinatorFilters.get(agent)
    coordinatorFilters.delete(agent)
    filter?.dispose()
  }

  function configure(agent: Agent): ReturnType<typeof roleForPreset> {
    const role = roleForPreset(declaredPreset(agent))
    const coordinator = coordinatorRole(role)
    if (role && disposers.has(agent)) {
      if (coordinator !== undefined) {
        const filter = coordinatorFilters.get(agent)
        if (filter === undefined || filter.role !== coordinator) {
          throw new Error(`Session ${agent.id}: ${coordinator} tool whitelist root is not installed`)
        }
        if (!filter.enabled) filter.enable()
        assertCoordinatorToolFilter(agent, coordinator)
      }
      return role
    }
    disposeAgentResources(agent)
    const previousFilter = coordinatorFilters.get(agent)
    if (coordinator === undefined) {
      previousFilter?.disable()
    } else if (previousFilter !== undefined && previousFilter.role !== coordinator) {
      // A scope has only one live root. Unload the previous coordinator root
      // immediately; the new role's fixed root is installed synchronously below
      // (or the error is surfaced rather than leaving a half-open scope).
      coordinatorFilters.delete(agent)
      previousFilter.dispose()
    }
    if (role) {
      let removeRole: (() => void) | undefined
      let removeTools: (() => void) | undefined
      let removeRecall: (() => void) | undefined
      let removeBoundary: (() => void) | undefined
      let installedFilter: CoordinatorToolFilter | undefined
      try {
        removeRole = installRole(agent, role, () => roleInstructionFor(store.rolePromptOverrides(), role))
        removeTools = installTeamTools(agent, role, interactions, checkpoint)
        removeRecall = role === 'architect' ? agent.ctx.tools.register(createMemoryRecallTool(ctx, agent, () => {
          const state = store.read(agent.session)
          if (state?.role !== 'architect') throw new Error(`Session ${agent.id}: memory recall requires the architect role`)
          return state.team
        }, defaultDatabasePath)) : undefined
        removeBoundary = role === 'commander' || role === 'explorer' || role === 'searcher'
          || role === 'executor' || role === 'reviewer' || role === 'operator'
          ? boundary.install(agent)
          : undefined
        if (coordinator !== undefined) {
          const existing = coordinatorFilters.get(agent)
          if (existing !== undefined && existing.role === coordinator) {
            if (!existing.enabled) existing.enable()
          } else {
            installedFilter = installCoordinatorToolFilter(agent, coordinator)
            coordinatorFilters.set(agent, installedFilter)
          }
          assertCoordinatorToolFilter(agent, coordinator)
        }
      } catch (error) {
        removeBoundary?.()
        removeRecall?.()
        removeTools?.()
        removeRole?.()
        if (installedFilter !== undefined) {
          coordinatorFilters.delete(agent)
          installedFilter.dispose()
        }
        throw error
      }
      disposers.set(agent, () => {
        removeBoundary?.()
        removeRecall?.()
        removeTools?.()
        removeRole?.()
      })
    }
    return role
  }

  function assertConfigured(agent: Agent, role: NonNullable<ReturnType<typeof roleForPreset>>): void {
    const required = role === 'architect' ? 'reply_user' : 'team_status'
    if (!disposers.has(agent) || agent.ctx.tools.get(required, agent) === undefined) {
      throw new Error(`Session ${agent.id}: ${role} role tools are not installed in its Agent scope`)
    }
    const coordinator = coordinatorRole(role)
    if (coordinator !== undefined) assertCoordinatorToolFilter(agent, coordinator)
  }

  ctx.on('agent/created', async ({ agent }) => {
    const role = configure(agent)
    if (role === 'architect') await prepareSessionMemory(agent.session)
    if (role) assertConfigured(agent, role)
    if (role && role !== 'architect') await team.bindCreatedMember(agent, role)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    disposeAgentResources(agent)
    disposeAgentFilter(agent)
  })
  ctx.on('agent/status', ({ status }) => {
    if (status === 'idle') supervisor.request()
  })
  if (nativeModelSelection) {
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'running' || presetProjection === undefined) return
      const role = roleForPreset(declaredPreset(agent))
      if (role === undefined || role === 'architect' || role === 'commander') return
      const actor = store.read(agent.session)
      const root = actor === null ? null : store.read(SessionId(actor.rootSessionId))
      const commanderState = root?.role === 'architect' && root.team.state === 'ready'
        ? root.team.members.commander
        : undefined
      if (commanderState === undefined) return
      const commander = ctx.agents.get(SessionId(commanderState.childId))
      if (commander !== undefined) syncTeamMemberModelAtTurnStart(agent, commander)
    })
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'model/selection') return
      const commander = ctx.agents.get(session.id)
      if (commander === undefined) return
      const actor = store.read(session)
      if (actor?.role !== 'commander') return
      const root = store.read(SessionId(actor.rootSessionId))
      if (root?.role !== 'architect' || root.team.state !== 'ready') return
      for (const role of specialistRoles) {
        const childId = root.team.members[role]?.childId
        if (childId === undefined) continue
        const member = ctx.agents.get(SessionId(childId))
        if (member !== undefined) syncTeamMemberModel(member, commander)
      }
    })
  }
  ctx.on('workspace/session-stop', ({ sessionId }) => supervisor.stopSession(SessionId(sessionId)))
  ctx.on('agent-preset/selected', (sessionId, preset) => {
    const agent = ctx.agents.get(sessionId)
    if (!agent) return
    selectedPresets.set(agent, preset)
    observedPresets.set(agent, preset)
    configure(agent)
  })
  // Consume member readiness before preset hooks add model input.
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    if (step === 1 && team.isInitializingMember(agent.id)) {
      const inputs = messages.filter(message => String(message.source.kind) !== 'working-directory')
      const message = inputs[0]
      const block = message?.content[0]
      if (inputs.length === 1 && message?.source.kind === 'user' && message.content.length === 1
        && block?.type === 'text' && block.text === readyMessage) {
        if (team.initializingRole(agent.id) === 'commander') await team.initializeSpecialists(agent, signal)
        return { kind: 'enter', messages: [] }
      }
    }
    return next()
  }, { prepend: true })
  ctx.on('agent/pre-step', async ({ agent, messages, signal, step, turn }, next) => {
    const firstTurn = ctx.agents.turnBoundaryOf(agent.session).lastTurn === 0
    await alignComposition(agent)
    const role = configure(agent)
    if (role === 'architect') interactions.classifyArchitectTurn(agent, turn, messages)
    if (role === 'commander' || role === 'explorer' || role === 'searcher'
      || role === 'executor' || role === 'reviewer' || role === 'operator') {
      checkpoint.observe(agent, turn, step)
    }
    if (!nativeModelSelection
      && role !== undefined
      && role !== 'architect'
      && role !== 'commander'
      && step === 1) {
      const actor = store.read(agent.session)
      const root = actor === null ? null : store.read(SessionId(actor.rootSessionId))
      const commanderState = root?.role === 'architect' && root.team.state === 'ready'
        ? root.team.members.commander
        : undefined
      if (commanderState !== undefined) {
        const commanderId = SessionId(commanderState.childId)
        const commander = ctx.agents.get(commanderId)
        if (commander !== undefined) claimDeferredTeamModel(agent, commander)
      }
    }
    const modelSelection = agent.model.current()
    if (messages.length > 0) ctx.logger.info(`arch-team pre-step: Session ${agent.id}, declared=${String(declaredPreset(agent))}, composed=${String(ctx.agentPresets.composedPreset(agent.ctx))}, role=${String(role)}, installed=${String(disposers.has(agent))}, tools=${ctx.tools.getAll(agent).map(tool => tool.name).filter(name => name.startsWith('team_')).join(',')}`)
    if (role) assertConfigured(agent, role)
    if (role) {
      if (modelSelection === undefined) throw new Error(`Session ${agent.id}: role ${role} has no model selection`)
      const toolSetNames = ctx.tools.getAll(agent).map(tool => tool.name)
      if (!toolSetNames.includes('team_status')) {
        throw new Error(`Session ${agent.id}: role ${role} is installed but the step tool set is missing team_status (${toolSetNames.join(', ') || 'empty'})`)
      }
      const coordinator = coordinatorRole(role)
      if (coordinator !== undefined) assertCoordinatorToolFilter(agent, coordinator)
    }
    const composed = ctx.agentPresets.composedPreset(agent.ctx)
    if (firstTurn && composed !== null && composed !== undefined && composed !== declaredPreset(agent)) {
      throw new Error(`Session ${agent.id}: declared preset ${String(declaredPreset(agent))} is not composed (${composed})`)
    }
    if (role === 'architect') {
      const terminalDecision = terminalPreStepDecision(agent, turn, messages)
      if (terminalDecision !== null) {
        // The empty batch closes the completed turn before agent/turn-stopping runs.
        await interactions.recordUserReply(agent, turn)
        ctx.logger.info(`arch-team terminal intent already recorded for turn ${turn}; deferred ${messages.length} claimed messages to next turn`)
        return terminalDecision
      }
    }
    const actorState = role === undefined ? null : store.read(agent.session)
    const rootState = actorState?.role === 'architect'
      ? actorState
      : actorState === null ? null : store.read(SessionId(actorState.rootSessionId))
    const ignoredSettlementSenders = new Set<string>()
    if (role === 'architect') {
      const commander = rootState?.role === 'architect' ? rootState.team.members.commander : undefined
      if (commander) ignoredSettlementSenders.add(commander.childId)
    } else if (role === 'commander' && rootState?.role === 'architect') {
      for (const memberRole of specialistRoles) {
        const member = rootState.team.members[memberRole]
        if (member) ignoredSettlementSenders.add(member.childId)
      }
    }
    const stored = rootState?.role === 'architect' ? rootState : null
    const waiting = role === 'architect' && stored?.waitingUser === true
    const partition = partitionWaitingInput(messages, ignoredSettlementSenders)
    for (const message of partition.ignored) {
      if (message.source.kind !== 'subagent-settled') continue
      ctx.logger.info(
        `arch-team ignored fixed subagent settlement: session=${agent.id} `
        + `sender=${message.source.senderSessionId ?? 'unknown'} `
        + `stopReason=${message.source.stopReason ?? 'unknown'} summary=${message.source.summary}`,
      )
    }
    let deferred: readonly (typeof messages)[number][] = []
    if (role === 'architect' && step === 1 && waiting) {
      if (partition.user.length === 0) {
        for (const message of [...partition.deferred, ...partition.immediate]) agent.inject(message)
        return { kind: 'reject' }
      }
      await interactions.clearWaitingUser(agent)
      for (const message of partition.deferred) agent.steer(message)
      deferred = partition.deferred
    }
    const userInputs = partition.user.filter(message =>
      message.content.some(block => block.type === 'text' && block.text.trim().length > 0))
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const withoutDeferred = filterIgnoredSettlements(decision.messages, deferred)
    const filtered = filterIgnoredSettlements(withoutDeferred, partition.ignored)
    const requested = { ...decision, messages: partition.ignored.length > 0 && !hasBusinessInput(filtered) ? [] : filtered }
    return gatePreStepUserInput({
      role,
      userInputCount: userInputs.length,
      modelSelection,
      requested,
      guard: decision => cacheGuard.guard({
        agent,
        role,
        step,
        messages,
        selection: modelSelection!,
        decision,
        signal,
      }),
      recordAccepted: async () => {
        await team.installArchitect(agent, signal)
        await team.ensureTeam(agent, signal)
        await interactions.recordUserInput(agent, userInputs.length)
      },
    })
  })
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const role = roleForPreset(declaredPreset(agent))
    if (role === 'architect') {
      await interactions.reconcileTerminal(agent, turn, signal)
      await interactions.recordUserReply(agent, turn)
    }
    if (role !== 'commander') return
    const commander = agent
    const root = await team.contextOf(commander)
    for (const memberRole of specialistRoles) {
      const childId = root.members[memberRole]?.childId
      if (childId === undefined) continue
      const id = SessionId(childId)
      const member = ctx.agents.get(id)
      if (member !== undefined) syncTeamMemberModel(member, commander)
    }
  })
  ctx.effect(() => async () => {
    await supervisor.stop()
    interactions.dispose()
    await store.close()
    for (const agent of [...disposers.keys()]) disposeAgentResources(agent)
    for (const agent of [...coordinatorFilters.keys()]) disposeAgentFilter(agent)
  })
  for (const agent of ctx.agents.list()) configure(agent)
  supervisor.request()
  ctx.logger.info('archTeam storage domain opened')
}
