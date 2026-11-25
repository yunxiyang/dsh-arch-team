import { SessionId, type SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { Balance, Snapshot } from './schema.ts'
import type { StateStore } from './store.ts'

/**
 * Repair receiver plus-one cells from the sender interaction rows. The sender
 * remains the sole forward record; the receiver balance is the explicit count
 * of those rows whose target is this node.
 */
export async function reconcileReceivedCounts(store: StateStore, rootId: SessionIdType): Promise<void> {
  await store.withTeamLock(rootId, async tx => {
    const root = tx.read(rootId)
    if (root?.role !== 'architect' || root.team.state !== 'ready') return
    const nodes: Snapshot[] = [root, ...Object.values(root.team.members).flatMap(member => {
      const state = tx.read(member.childId as SessionId)
      return state ? [state] : []
    })]
    const incoming = new Map<string, Map<string, number>>()
    for (const node of nodes) {
      for (const record of node.interactions ?? []) {
        const counts = incoming.get(record.targetSessionId) ?? new Map<string, number>()
        counts.set(record.senderSessionId, (counts.get(record.senderSessionId) ?? 0) + 1)
        incoming.set(record.targetSessionId, counts)
      }
    }
    for (const state of nodes) {
      const balance: Balance = { ...state.balance ?? {} }
      for (const peer of Object.keys(balance)) {
        const count = incoming.get(state.sessionId)?.get(peer) ?? 0
        if (balance[peer] !== 0) balance[peer] = count
      }
      for (const [peer, count] of incoming.get(state.sessionId) ?? []) {
        if (balance[peer] === undefined && count > 0) balance[peer] = count
      }
      const changed = Object.entries(balance).some(([peer, amount]) => (state.balance?.[peer] ?? 0) !== amount)
      if (!changed) continue
      await tx.update(SessionId(state.sessionId), current => {
        if (!current) throw new Error(`Missing ledger node ${state.sessionId}`)
        return { ...current, revision: current.revision + 1, balance }
      })
    }
  })
}
