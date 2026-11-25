import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-agent-team'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
import { memberRoles, type MemberRole, type Snapshot } from './state/schema.ts'
import { StateStore } from './state/store.ts'
import { presetId } from './roles.ts'
import type { Role } from './roles.ts'

export type ArchitectSnapshot = Extract<Snapshot, { role: 'architect' }>
type ReadyTeam = Extract<ArchitectSnapshot['team'], { state: 'ready' }>

export const readyMessage = '成员会话已就绪。指挥官会通过分派把工作交给你；收到分派之前，你保持待命。'

export class TeamService {
  private readonly initializing = new Map<SessionId, Promise<void>>()
  private readonly starting = new Map<SessionId, { rootId: SessionId; role: MemberRole }>()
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
      const rootId = prior?.role === role ? SessionId(prior.rootSessionId) : parentId
      if (prior?.role === role && prior.rootSessionId === rootId) return
      // A cold continuation restores the child after this plugin's factory
      // registers, so no `starting` entry exists. Its role and parent are both
      // explicit on the resumed Session header.
      await this.store.withTeamLock(rootId, tx => tx.update(agent.session, current => current === null
        ? { schemaVersion: 1, revision: 1, rootSessionId: rootId, sessionId: agent.id, role }
        : current.role === role && current.rootSessionId === rootId ? current
          : (() => { throw new Error(`Session ${agent.id}: inconsistent ${role} identity`) })()))
      return
    }
    if (start.role !== role || start.rootId !== parentId) throw new Error(`Session ${agent.id}: incorrect parent or preset`)
    const prior = this.store.read(agent.session)
    if (prior?.role === role && prior.rootSessionId === start.rootId) return
    await this.store.withTeamLock(start.rootId, tx => tx.update(agent.session, () => ({
      schemaVersion: 1, revision: 1, rootSessionId: start.rootId, sessionId: agent.id, role,
    })))
  }

  isInitializingMember(id: SessionId): boolean {
    return this.starting.has(id)
  }

  async read(id: SessionId): Promise<Snapshot | null> {
    const live = this.ctx.agents.get(id)
    return live ? this.store.read(live.session) : this.store.readStored(id)
  }

  rootIdOf(agent: Agent): SessionId {
    const { origin, parentSession } = agent.session.header
    if (origin !== 'subagent') return agent.id
    if (!parentSession) throw new Error(`Session ${agent.id}: missing team parent`)
    return parentSession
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
    if (root.team.state !== 'ready'
      || this.ctx.subagents.rootOf(agent).id !== rootId
      || (state.role !== 'architect' && root.team.members[state.role].childId !== agent.id)) {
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
      role: 'architect', activeTask: false, team: { state: 'initializing', members: {} },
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
        role: 'architect', activeTask: false, team: { state: 'initializing', members: {} },
      })))
    }
    const team = this.rootSnapshot(root).team
    if (team.state === 'ready') {
      for (const role of memberRoles) await this.verifyMember(root, role, team.members[role], signal)
      return
    }
    for (const role of memberRoles) {
      signal.throwIfAborted()
      await this.ensureMember(root, role, signal)
    }
    await this.store.withTeamLock(root.id, tx => tx.update(root.session, previous => {
      if (previous?.role !== 'architect') throw new Error(`Session ${root.id}: missing initialization state`)
      const { commander, explorer, executor, reviewer } = previous.team.members
      const members = { commander: this.complete(commander), explorer: this.complete(explorer), executor: this.complete(executor), reviewer: this.complete(reviewer) }
      return { ...previous, revision: previous.revision + 1, team: { state: 'ready', members } }
    }))
  }

  private complete(member: { childId: string; messageId?: string } | undefined): ReadyTeam['members'][MemberRole] {
    if (!member?.messageId) throw new Error('A fixed member is missing its initialization receipt')
    return { childId: member.childId, messageId: member.messageId }
  }

  private async ensureMember(root: Agent, role: MemberRole, signal: AbortSignal): Promise<void> {
    const rootState = this.rootSnapshot(root)
    const existing = rootState.team.members[role]
    if (existing && 'messageId' in existing) {
      await this.verifyMember(root, role, existing, signal)
      return
    }
    const childId = SessionId(existing?.childId ?? `session-${randomUUID()}`)
    if (!existing) await this.saveMember(root, role, { childId })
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
      this.starting.set(childId, { rootId: root.id, role })
      try {
        const activation = await this.ctx.subagents.startActivation({
          provider: 'spawn', childId, name: role, label: role, agentPreset: presetId(role), parent: root,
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
    const matches = descendants.filter(row => row.id === childId || (row.parentId === root.id && row.path === role))
    if (matches.length === 0) return false
    const [candidate] = matches
    if (matches.length !== 1 || candidate?.kind !== 'child' || candidate.mode !== 'continuable'
      || candidate.parentId !== root.id || candidate.id !== childId || candidate.name !== role) {
      throw new Error(`Session ${root.id}: inconsistent ${role} member ${childId}`)
    }
    return true
  }

  private async verifyMember(root: Agent, role: MemberRole, member: ReadyTeam['members'][MemberRole], signal: AbortSignal): Promise<void> {
    const childId = SessionId(member.childId)
    if (!await this.findMember(root, role, childId, signal)) throw new Error(`Session ${root.id}: missing ${role} catalog entry ${childId}`)
    const stored = await this.store.readStored(childId)
    using observation = await this.ctx.sessionQuery.observeSession(childId, { signal })
    if (stored?.rootSessionId !== root.id || stored.role !== role || observation.header.parentSession !== root.id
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

}
