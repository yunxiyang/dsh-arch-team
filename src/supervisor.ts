import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Interactions } from './interaction.ts'
import { presetId } from './roles.ts'
import type { Listener, Recovery, Snapshot } from './state/schema.ts'
import type { StateStore } from './state/store.ts'
import { readRecovery, Transport } from './transport.ts'

type Observation = { snapshot: Snapshot; events: readonly SessionEvent[] }
export type ListenerWake = { targetId: string; listener: Listener; reason: string }

export function recoveryFor(listener: Listener, reason: string, targetTurn: number): Recovery {
  return {
    recoveryId: randomUUID(), listenerId: listener.listenerId, workId: listener.workId, interactionId: listener.interactionId,
    ownerSessionId: listener.sessionId, targetSessionId: listener.sessionId,
    targetTurn, reason, purpose: 'deliver', createdAt: Date.now(),
  }
}

export function triggeredListeners(views: readonly Observation[], workId: string): ListenerWake[] {
  return views.flatMap(view => view.snapshot.role === 'architect' ? [] : (view.snapshot.listeners ?? [])
    .filter(listener => listener.workId === workId && listener.status === 'triggered')
    .map(listener => ({ targetId: view.snapshot.sessionId, listener,
      reason: listener.triggerReason ?? `Listener ${listener.listenerId} triggered` })))
}

export class Supervisor {
  private readonly controller = new AbortController()
  private readonly roots = new Set<SessionId>()
  private readonly acquired = new Map<SessionId, AgentHandle>()
  private readonly stalledSince = new Map<string, number>()
  private readonly transport: Transport
  private scanning: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(private readonly ctx: Context, private readonly store: StateStore, private readonly interactions: Interactions,
    private readonly intervalMs = 5_000) {
    this.transport = new Transport(ctx)
  }

  track(rootId: SessionId): void { this.roots.add(rootId) }

  onIdle(): void { this.scan(false) }

  start(): void {
    queueMicrotask(() => this.scan(true))
    this.timer = setInterval(() => this.scan(false), this.intervalMs)
    this.timer.unref()
  }

  async dispose(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.controller.abort(new Error('Arch-team supervisor stopped'))
    await this.scanning
    await Promise.all([...this.acquired.values()].map(handle => handle.dispose()))
    this.acquired.clear()
  }

  private scan(discover: boolean): void {
    if (this.scanning || this.controller.signal.aborted) return
    this.scanning = this.inspectAll(discover).catch(error => {
      if (!this.controller.signal.aborted) this.ctx.logger.error(error)
    }).finally(() => { this.scanning = undefined })
  }

  private async inspectAll(discover: boolean): Promise<void> {
    const signal = this.controller.signal
    if (discover) {
      for (const [id, state] of this.store.entries()) {
        signal.throwIfAborted()
        if (state.role === 'architect' && state.sessionId === id) this.track(id)
      }
    }
    for (const id of this.roots) {
      signal.throwIfAborted()
      try {
        if (await this.stopIfArchived(id)) continue
        await this.inspect(id)
      } catch (error) { if (!signal.aborted) this.ctx.logger.error(error) }
    }
  }

  private async stopIfArchived(rootId: SessionId): Promise<boolean> {
    const archived = this.ctx.get('workspaceRegistry')?.archivedSessionIds
    if (!archived || archived.length === 0) return false
    const state = this.store.read(rootId)
    if (state?.role !== 'architect') return false
    const members = [rootId, ...Object.values(state.team.members).map(member => SessionId(member.childId))]
    if (!members.some(id => archived.includes(id))) return false
    const stopped = await this.interactions.stopArchivedWork(rootId)
    this.roots.delete(rootId)
    this.ctx.logger.info(`Arch-team stopped ${stopped.length} work(s) under archived Session ${rootId}`)
    return true
  }

  private async inspect(rootId: SessionId): Promise<void> {
    const signal = this.controller.signal
    const { root, views } = await this.store.withTeamLock(rootId, async () => {
      const live = this.ctx.agents.get(rootId)
      const root = live ? this.store.read(live.session) ?? await this.store.readStored(rootId) : await this.store.readStored(rootId)
      if (root?.role !== 'architect' || root.team.state !== 'ready' || !root.works?.some(work => work.endedAt === undefined)) {
        return { root, views: [] }
      }
      const ids = [rootId, ...Object.values(root.team.members).map(member => SessionId(member.childId))]
      const views: Observation[] = []
      for (const id of ids) {
        const agent = this.ctx.agents.get(id)
        const snapshot = id === rootId ? root : agent ? this.store.read(agent.session)
          ?? await this.store.readStored(id) : await this.store.readStored(id)
        if (!snapshot || snapshot.rootSessionId !== rootId) throw new Error(`Could not recover Session ${id} under ${rootId}`)
        using observation = await this.ctx.sessionQuery.observeSession(id, { signal })
        views.push({ snapshot, events: observation.events })
      }
      return { root, views }
    })
    if (views.length === 0 || root?.role !== 'architect') return
    for (const work of root.works ?? []) {
      if (work.endedAt !== undefined) continue
      for (const pending of triggeredListeners(views, work.workId)) {
        signal.throwIfAborted()
        const target = views.find(view => view.snapshot.sessionId === pending.listener.peerSessionId)
        if (!target) throw new Error(`Missing recovery target ${pending.targetId}`)
        if (this.ctx.agents.get(SessionId(pending.listener.sessionId))?.status === 'running') continue
        const liveTarget = this.ctx.agents.get(SessionId(pending.listener.sessionId))
        const targetTurn = liveTarget ? this.ctx.agents.turnBoundaryOf(liveTarget.session).lastTurn : 0
        const alreadyTried = root.recoveries?.some(item => item.listenerId === pending.listener.listenerId)
          ?? false
        if (!alreadyTried) await this.wake(rootId, pending.listener, pending.listener.sessionId, targetTurn, pending.reason)
      }
      for (const view of views) {
        for (const listener of view.snapshot.listeners ?? []) {
          if (listener.workId !== work.workId || listener.status !== 'active') continue
          const target = this.ctx.agents.get(SessionId(listener.sessionId))
          if (target?.status === 'running') continue
          const turn = target ? this.ctx.agents.turnBoundaryOf(target.session) : undefined
          if (turn && turn.openTurnStartSeq !== null) continue
          this.stalledSince.set(listener.listenerId, this.stalledSince.get(listener.listenerId) ?? Date.now())
          if (Date.now() - this.stalledSince.get(listener.listenerId)! < this.intervalMs * 2) continue
          this.ctx.logger.warn(`Session ${listener.sessionId}: active listener ${listener.listenerId} has not been triggered`)
        }
      }
    }
  }

  private async wake(rootId: SessionId, listener: Listener, targetId: string, targetTurn: number | undefined, reason: string): Promise<void> {
    const signal = this.controller.signal
    const root = await this.rootAgent(rootId)
    const recovery = await this.store.withTeamLock(rootId, async tx => {
      const state = tx.read(root.session)
      const active = state?.role === 'architect' && state.works?.some(work =>
        work.workId === listener.workId && work.endedAt === undefined)
      if (!active) return undefined
      const record: Recovery = { ...recoveryFor(listener, reason, targetTurn ?? 0), targetSessionId: targetId }
      await tx.update(root.session, current => {
        if (current?.role !== 'architect') throw new Error(`Missing architect state for ${rootId}`)
        return { ...current, revision: current.revision + 1, recoveries: [...current.recoveries ?? [], record] }
      })
      return record
    })
    if (!recovery) return
    let messageId: string
    try {
      messageId = await this.transport.recover(root, recovery, signal)
    } catch (error) {
      await this.recordRecovery(root, recovery.recoveryId, { error: error instanceof Error ? error.message : String(error) })
      throw error
    }
    await this.recordRecovery(root, recovery.recoveryId, { messageId })
  }

  private recordRecovery(root: Agent, id: string, result: { messageId: string } | { error: string }) {
    return this.store.withTeamLock(root.id, tx => tx.update(root.session, current => {
      if (current?.role !== 'architect') throw new Error(`Missing architect state for ${root.id}`)
      return { ...current, revision: current.revision + 1,
        recoveries: current.recoveries?.map(item => item.recoveryId === id ? { ...item, ...result } : item) ?? [] }
    }))
  }

  private async rootAgent(id: SessionId): Promise<Agent> {
    const live = this.ctx.agents.get(id)
    if (live) return live
    using observed = await this.ctx.sessionQuery.observeSession(id, { signal: this.controller.signal })
    if (observed.projections?.values.agentPreset !== presetId('architect')) throw new Error(`Session ${id} has an unexpected preset`)
    const header = observed.events.findLast(event => event.type === 'request/header')?.data.header
    if (!header) throw new Error(`Session ${id} has no recorded model route`)
    try {
      const handle = await this.ctx.agents.resume({ resumeSessionId: id, signal: this.controller.signal,
        agentOptions: { ...header.config }, setup: async agentCtx => {
          installModelSelection(agentCtx)
          await this.ctx.agentPresets.mount(agentCtx, presetId('architect'))
        } })
      this.acquired.set(id, handle)
      return handle.agent
    } catch (error) {
      const published = this.ctx.agents.get(id)
      if (published && error instanceof Error && error.name === 'SessionAlreadyOwnedError') return published
      throw error
    }
  }
}
