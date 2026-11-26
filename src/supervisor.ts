import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LedgerError, LedgerService } from './state/ledger.ts'
import type { ArchitectSnapshot } from './team.ts'
import type { LedgerChannel, LedgerEntry, LedgerNode } from './state/schema.ts'
import type { StateStore } from './state/store.ts'

type WakeRole = Exclude<LedgerNode, 'user'>

const wakeRoles: readonly WakeRole[] = ['architect', 'commander', 'explorer', 'executor', 'reviewer']

export class Supervisor {
  private queued = false
  private running = false
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly store: StateStore,
    private readonly ledger: LedgerService,
  ) {}

  start(intervalMs = 1000): () => void {
    const timer = setInterval(() => this.request(), intervalMs)
    timer.unref()
    return () => {
      clearInterval(timer)
      this.disposed = true
    }
  }

  request(): void {
    if (this.disposed) return
    this.queued = true
    if (this.running) return
    queueMicrotask(() => { void this.drain() })
  }

  private async drain(): Promise<void> {
    if (this.running || this.disposed) return
    this.running = true
    try {
      while (this.queued && !this.disposed) {
        this.queued = false
        try {
          await this.patrol()
        } catch (error: unknown) {
          this.ctx.logger.error(`arch-team supervisor patrol failed: ${String(error)}`)
        }
      }
    } finally {
      this.running = false
    }
  }

  private async patrol(): Promise<void> {
    for (const [id, state] of this.store.entries()) {
      if (this.disposed) return
      if (state.role !== 'architect' || state.team.state !== 'ready') continue
      try {
        await this.inspectTeam(SessionId(id), state)
      } catch (error: unknown) {
        if (error instanceof LedgerError) {
          this.ctx.logger.error(`arch-team supervisor stopped for unbalanced team ${id}: ${error.message}`)
          continue
        }
        this.ctx.logger.error(`arch-team supervisor inspection failed for ${id}: ${String(error)}`)
      }
    }
  }

  private async inspectTeam(rootId: SessionId, state: ArchitectSnapshot): Promise<void> {
    this.ledger.assertValid(rootId)
    if (state.team.state !== 'ready') throw new Error(`Team ${rootId}: supervisor observed an unready team`)
    const active = state.activeTask === true
    const userWaiting = this.ledger.hasCredit(rootId, 'architect', 'user', 'user')
    if (!active && !userWaiting) return
    for (const role of wakeRoles) {
      if (this.disposed) return
      if (!active && role !== 'architect') continue
      const sessionId = role === 'architect' ? rootId : SessionId(state.team.members[role].childId)
      const agent = this.ctx.agents.get(sessionId)
      if (!agent) {
        this.ctx.logger.error(`arch-team supervisor missing live ${role} ${sessionId} for active team ${rootId}`)
        continue
      }
      if (agent.status === 'running') continue
      const credits = this.credits(rootId, role).filter(entry => active || entry.channel === 'user')
      if (credits.length === 0) continue
      await this.wake(agent, rootId, role)
    }
  }

  private async wake(agent: Agent, rootId: SessionId, role: WakeRole): Promise<void> {
    const state = this.store.read(rootId)
    if (state?.role !== 'architect' || (!state.activeTask && role !== 'architect')) return
    this.ledger.assertValid(rootId)
    const current = this.credits(rootId, role).filter(entry => state.activeTask === true || entry.channel === 'user')
    if (current.length === 0 || agent.status !== 'idle') return
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return
    const text = [
      'Supervisor detected open team interactions.',
      `Team: ${rootId}`,
      `Node: ${role}`,
      'Open credits:',
      ...current.map(entry => `- peer=${entry.peer} channel=${entry.channel} balance=+${entry.balance}`),
      `Team task active: ${String(state.activeTask === true)}`,
      'This node is idle.',
      'This runtime notice does not change the team ledger.',
    ].join('\n')
    agent.followup(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: rootId },
    }))
    this.ctx.logger.info(`arch-team supervisor woke ${role} ${agent.id} for team ${rootId}`)
  }

  private credits(rootId: SessionId, role: WakeRole): LedgerEntry[] {
    return this.ledger.entries(rootId).filter(entry => entry.node === role
      && entry.balance > 0
      && wakeChannels.includes(entry.channel))
  }
}

const wakeChannels: readonly LedgerChannel[] = ['work', 'question', 'task', 'user']
