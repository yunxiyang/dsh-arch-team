import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-team'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'
import { memberRoles, specialistRoles, type MemberRole, type Snapshot } from './state/schema.ts'
import { StateStore } from './state/store.ts'
import { presetId } from './roles.ts'
import type { Role } from './roles.ts'
import { teamModelOf } from './team-model.ts'

export type ArchitectSnapshot = Extract<Snapshot, { role: 'architect' }>
type ReadyTeam = Extract<ArchitectSnapshot['team'], { state: 'ready' }>

export const readyMessage = '成员会话已就绪。指挥官会通过分派把工作交给你；收到分派之前，你保持待命。'

export class TeamService {
  private readonly initializing = new Map<SessionId, Promise<void>>()
  private readonly starting = new Map<SessionId, { rootId: SessionId; parentId: SessionId; role: MemberRole }>()
  private readonly verified = new WeakSet<Agent>()

  constructor(private readonly ctx: Context, private readonly store: StateStore) {}

  async bindCreatedMember(agent: Agent, role: MemberRole): Promise<void> {
    const parentId = agent.session.header.parentSession
    const start = this.starting.get(agent.id)
    if (agent.session.header.origin !== 'subagent' || parentId === undefined) {
      throw new Error(`Preset ${presetId(role)} belongs to a fixed arch-team member`)
    }
    if (!start) {
      const prior = this.store.read(agent.session)
      const rootId = prior?.role === role ? SessionId(prior.rootSessionId) : this.rootIdFromParent(role, parentId)
      if (prior?.role === role && prior.rootSessionId === rootId) return
      await this.store.withTeamLock(rootId, tx => tx.update(agent.session, current => current === null
        ? { schemaVersion: 1, revision: 1, rootSessionId: rootId, sessionId: agent.id, role }
        : current.role === role && current.rootSessionId === rootId ? current
          : (() => { throw new Error(`Session ${agent.id}: inconsistent ${role} identity`) })()))
      return
    }
    if (start.role !== role || start.parentId !== parentId) throw new Error(`Session ${agent.id}: incorrect parent or preset`)
    const prior = this.store.read(agent.session)
    if (prior?.role === role && prior.rootSessionId === start.rootId) return
    await this.store.withTeamLock(start.rootId, tx => tx.update(agent.session, () => ({
      schemaVersion: 1, revision: 1, rootSessionId: start.rootId, sessionId: agent.id, role,
    })))
  }

  isInitializingMember(id: SessionId): boolean {
    return this.starting.has(id)
  }

  initializingRole(id: SessionId): MemberRole | undefined {
    return this.starting.get(id)?.role
  }

  async initializeSpecialists(commander: Agent, signal: AbortSignal): Promise<void> {
    const rootId = this.rootIdOf(commander)
    const root = this.ctx.agents.get(rootId)
    if (!root) throw new Error(`Session ${rootId}: architect is not live`)
    for (const role of specialistRoles) {
      signal.throwIfAborted()
      await this.ensureMember(root, role, signal, commander)
    }
  }

  async read(id: SessionId): Promise<Snapshot | null> {
    const live = this.ctx.agents.get(id)
    return live ? this.store.read(live.session) : this.store.readStored(id)
  }

  rootIdOf(agent: Agent): SessionId {
    const state = this.store.read(agent.session)
    if (state) return SessionId(state.rootSessionId)
    const parentId = agent.session.header.parentSession
    if (agent.session.header.origin !== 'subagent' || parentId === undefined) return agent.id
    const parent = this.ctx.agents.get(parentId)
    const parentState = parent ? this.store.read(parent.session) : this.store.read(parentId)
    if (parentState) return SessionId(parentState.rootSessionId)
    return parentId
  }

  async contextOf(agent: Agent): Promise<{ role: Role; rootId: SessionId; root: ArchitectSnapshot; members: ReadyTeam['members'] }> {
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error(`Session ${agent.id}: calling Agent is inactive`)
    const state = this.store.read(agent.session)
    if (!state || this.ctx.agentPresets.composedPreset(agent.ctx) !== presetId(state.role)) {
      throw new Error(`Session ${agent.id}: arch-team role is unavailable`)
    }
    const rootId = SessionId(state.rootSessionId)
    const root = state.role === 'architect' ? state : await this.read(rootId)
    if (root?.role !== 'architect') throw new Error(`Session ${agent.id}: team root is not architect`)
    const expectedParent = state.role === 'architect' ? undefined : this.expectedParent(rootId, state.role)
    const self = state.role === 'architect' ? undefined : root.team.members[state.role]
    if (root.team.state !== 'ready'
      || this.ctx.subagents.rootOf(agent).id !== rootId
      || (state.role !== 'architect' && self?.childId !== agent.id)
      || (expectedParent !== undefined && agent.session.header.parentSession !== expectedParent)) {
      throw new Error(`Session ${agent.id}: fixed team membership could not be confirmed`)
    }
    return { role: state.role, rootId, root, members: root.team.members }
  }

  ensureTeam(root: Agent, signal: AbortSignal): Promise<void> {
    if (this.verified.has(root)) return Promise.resolve()
    const running = this.initializing.get(root.id)
    if (running) return running
    const initialized = this.initialize(root, signal).then(() => {
      this.verified.add(root)
    }).finally(() => this.initializing.delete(root.id))
    this.initializing.set(root.id, initialized)
    return initialized
  }

  async installArchitect(agent: Agent, signal: AbortSignal): Promise<void> {
    if (this.store.read(agent.session) !== null) return
    await this.ctx.agentTeams.setEnabled(agent, true, signal)
    await this.store.withTeamLock(agent.id, tx => tx.update(agent.session, () => ({
      schemaVersion: 1, revision: 1, rootSessionId: agent.id, sessionId: agent.id,
      role: 'architect', activeTask: false, waitingUser: false, team: { state: 'initializing', members: {} },
    })))
  }

  private rootSnapshot(root: Agent): ArchitectSnapshot {
    const current = this.store.read(root.session)
    if (current?.role !== 'architect') throw new Error(`Session ${root.id}: missing arch-team root state`)
    return current
  }

  private async initialize(root: Agent, signal: AbortSignal): Promise<void> {
    if (this.ctx.subagents.rootOf(root) !== root) {
      throw new Error(`Session ${root.id}: arch-team requires the live architect root`)
    }
    if (this.store.read(root.session) === null) {
      await this.ctx.agentTeams.setEnabled(root, true, signal)
      await this.store.withTeamLock(root.id, tx => tx.update(root.session, () => ({
        schemaVersion: 1, revision: 1, rootSessionId: root.id, sessionId: root.id,
        role: 'architect', activeTask: false, waitingUser: false, team: { state: 'initializing', members: {} },
      })))
    }
    const team = this.rootSnapshot(root).team
    if (team.state === 'ready') {
      for (const role of memberRoles) {
        const member = team.members[role]
        if (!member) {
          throw new Error(`Session ${root.id}: ready team is missing ${role}`)
        }
        await this.verifyMember(root, role, member, signal)
      }
      return
    }
    await this.ensureMember(root, 'commander', signal)
    for (const role of specialistRoles) {
      signal.throwIfAborted()
      await this.ensureMember(root, role, signal)
    }
    await this.store.withTeamLock(root.id, tx => tx.update(root.session, previous => {
      if (previous?.role !== 'architect') throw new Error(`Session ${root.id}: missing initialization state`)
      const members = {} as ReadyTeam['members']
      for (const role of memberRoles) members[role] = this.complete(previous.team.members[role])
      return { ...previous, revision: previous.revision + 1, team: { state: 'ready', members } }
    }))
  }

  private complete(member: { childId: string; messageId?: string } | undefined): { childId: string; messageId: string } {
    if (!member?.messageId) throw new Error('A fixed member is missing its initialization receipt')
    return { childId: member.childId, messageId: member.messageId }
  }

  private async ensureMember(root: Agent, role: MemberRole, signal: AbortSignal, parentAgent?: Agent): Promise<void> {
    const rootState = this.rootSnapshot(root)
    const commander = rootState.team.members.commander
      ? this.ctx.agents.get(SessionId(rootState.team.members.commander.childId))
      : undefined
    const existing = rootState.team.members[role]
    if (existing && 'messageId' in existing) {
      await this.verifyMember(root, role, existing, signal)
      return
    }
    const childId = SessionId(existing?.childId ?? `session-${randomUUID()}`)
    if (!existing) await this.saveMember(root, role, { childId })
    const parent = role === 'commander' ? root : parentAgent
    if (!parent) throw new Error(`Session ${root.id}: ${role} must be initialized during the commander turn`)
    const matching = await this.findMember(root, role, childId, signal)
    const persisted = await this.ctx.sessionPersistence.stat(childId, { signal })
    if (matching !== (persisted !== undefined)) {
      throw new Error(`Session ${root.id}: incomplete ${role} catalog and Session for ${childId}`)
    }
    let messageId: string
    if (matching) {
      using observation = await this.ctx.sessionQuery.observeSession(childId, { signal })
      const initial = observation.events.find(event => event.type === 'agent/inbox/spliced'
        && event.data.target === 'next-turn' && event.data.inserted.some(message =>
          message.content.length === 1 && message.content[0]?.type === 'text' && message.content[0].text === readyMessage))
      if (initial?.type !== 'agent/inbox/spliced' || initial.data.inserted.length !== 1) {
        throw new Error(`Session ${childId}: missing ${role} initialization input`)
      }
      messageId = initial.data.inserted[0]!.id
    } else {
      this.starting.set(childId, { rootId: root.id, parentId: parent.id, role })
      try {
        const liveCommander = role === 'commander'
          ? parent
          : this.commanderForSpecialist(root.id, parent.id, commander)
        if (role === 'commander') this.pinInheritedModel(liveCommander)
        const agentOptions = role === 'commander'
          ? undefined
          : agentOptionsOf(teamModelOf(liveCommander))
        const activation = await this.ctx.subagents.startActivation({
          provider: 'spawn', childId, name: role, label: role, agentPreset: presetId(role), parent,
          ...agentOptions === undefined ? {} : { agentOptions },
          delivery: 'caller', prompt: [{ type: 'text', text: readyMessage }], signal,
        })
        const result = await activation.result
        if (result.stopReason !== 'completed') throw new Error(`Session ${childId}: ${role} initialization stopped: ${result.stopReason}`)
        messageId = activation.messageId
      } finally {
        this.starting.delete(childId)
      }
      if (!await this.ctx.sessions.flush(root.session)) throw new Error(`Session ${root.id}: member catalog durability unavailable`)
    }
    const member = { childId, messageId }
    await this.verifyMember(root, role, member, signal)
    await this.saveMember(root, role, member)
  }

  private async findMember(root: Agent, role: MemberRole, childId: SessionId, signal: AbortSignal): Promise<boolean> {
    const descendants = await this.ctx.subagents.listDescendants(root.id, signal)
    const parentId = this.expectedParent(root.id, role)
    const path = role === 'commander' ? role : `commander/${role}`
    const matches = descendants.filter(row => row.id === childId || (row.parentId === parentId && row.path === path))
    if (matches.length === 0) return false
    const [candidate] = matches
    if (matches.length !== 1 || candidate?.kind !== 'child' || candidate.mode !== 'continuable'
      || candidate.parentId !== parentId || candidate.id !== childId || candidate.name !== role) {
      throw new Error(`Session ${root.id}: inconsistent ${role} member ${childId}`)
    }
    return true
  }

  private async verifyMember(root: Agent, role: MemberRole, member: { childId: string; messageId: string }, signal: AbortSignal): Promise<void> {
    const childId = SessionId(member.childId)
    if (!await this.findMember(root, role, childId, signal)) throw new Error(`Session ${root.id}: missing ${role} catalog entry ${childId}`)
    const stored = await this.store.readStored(childId)
    using observation = await this.ctx.sessionQuery.observeSession(childId, { signal })
    if (stored?.rootSessionId !== root.id || stored.role !== role || observation.header.parentSession !== this.expectedParent(root.id, role)
      || observation.projections?.values.agentPreset !== presetId(role)
      || !observation.events.some(event => event.type === 'agent/inbox/spliced'
        && event.data.inserted.some(message => message.id === member.messageId))) {
      throw new Error(`Session ${childId}: could not confirm persisted ${role} identity and initialization`)
    }
  }

  private async saveMember(root: Agent, role: MemberRole, member: { childId: SessionId; messageId?: string }): Promise<void> {
    await this.store.withTeamLock(root.id, tx => tx.update(root.session, previous => {
      if (previous?.role !== 'architect' || previous.team.state !== 'initializing') {
        throw new Error(`Session ${root.id}: team initialization is not active`)
      }
      return {
        ...previous, revision: previous.revision + 1,
        team: { ...previous.team, members: { ...previous.team.members, [role]: member } },
      }
    }))
  }

  private expectedParent(rootId: SessionId, role: MemberRole): SessionId {
    if (role === 'commander') return rootId
    const root = this.store.read(rootId)
    if (root?.role !== 'architect') throw new Error(`Team root ${rootId}: missing architect state`)
    const commander = root.team.members.commander
    if (!commander?.childId) throw new Error(`Team root ${rootId}: missing commander parent`)
    return SessionId(commander.childId)
  }

  private commanderForSpecialist(rootId: SessionId, parentId: SessionId, commander: Agent | undefined): Agent {
    if (commander === undefined) throw new Error(`Team ${rootId}: commander is unavailable`)
    if (parentId !== commander.id) {
      throw new Error(`Session ${parentId}: specialist creator is not commander ${commander.id}`)
    }
    return commander
  }

  private pinInheritedModel(commander: Agent): void {
    if (commander.model.current() !== undefined) return
    const provider = commander.session.requestHeader()?.config.provider ?? commander.options.provider
    const model = commander.session.requestHeader()?.config.model ?? commander.options.model
    if (provider === undefined || model === undefined) {
      throw new Error('architect is not ready for model inheritance')
    }
    const effort = commander.session.requestHeader()?.config.reasoningEffort ?? commander.options.reasoningEffort
    commander.model.select({
      provider,
      model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    })
  }

  private rootIdFromParent(role: MemberRole, parentId: SessionId): SessionId {
    if (role === 'commander') return parentId
    const parent = this.ctx.agents.get(parentId)
    const state = parent ? this.store.read(parent.session) : this.store.read(parentId)
    if (state?.role !== 'commander') throw new Error(`Session ${parentId}: specialist parent is not commander`)
    return SessionId(state.rootSessionId)
  }

}

function agentOptionsOf(selection: { provider: string; model: string; reasoningEffort?: string }): AgentOptions {
  return {
    provider: selection.provider,
    model: selection.model,
    ...selection.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
  }
}
