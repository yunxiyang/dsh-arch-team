import type { Balance, Notification } from './schema.ts'

export { USER_PEER_KEY } from './schema.ts'

declare module '@deepseek-ai/dsh-session' {
  interface SessionEventMap {
    'arch-team/ledger/receive': { interactionId: string; peer: string }
  }
}

/**
 * Net-balance arithmetic and the Supervisor's net-balance criterion (§6.5).
 *
 * Everything here is a pure function of already-persisted state: no timers, no
 * grace windows, no thresholds (§6.5.6). Keeping it pure also keeps it unit
 * testable without a host.
 */

/** Apply one received interaction to `balance[peer]` (+1). */
export function credit(balance: Balance | undefined, peer: string): Balance {
  return { ...balance ?? {}, [peer]: (balance?.[peer] ?? 0) + 1 }
}

/** Apply one sent interaction to `balance[peer]` (−1). */
export function debit(balance: Balance | undefined, peer: string): Balance {
  return { ...balance ?? {}, [peer]: (balance?.[peer] ?? 0) - 1 }
}

/**
 * Apply a sent-then-received pair in one step. Used where a single function both
 * sends to a peer and records the counterparty's debt in the same transaction.
 */
export function creditAndDebit(balance: Balance | undefined, creditPeer: string, debitPeer: string): Balance {
  return debit(credit(balance, creditPeer), debitPeer)
}

/** Every peer whose cell is non-zero, with its signed remainder. */
export function unsettled(balance: Balance | undefined): { peer: string; amount: number }[] {
  if (!balance) return []
  return Object.entries(balance)
    .filter(([, amount]) => amount !== 0)
    .map(([peer, amount]) => ({ peer, amount }))
}

/** Whether every cell is zero (or the ledger has no cells at all). */
export function isSettled(balance: Balance | undefined): boolean {
  return unsettled(balance).length === 0
}

/** A queued audit for this exact peer/cell prevents a duplicate queued audit. */
export function hasPendingAudit(notifications: readonly Notification[] | undefined, peer: string, expected: number): boolean {
  return notifications?.some(item => item.peer === peer && item.expected === expected && item.state === 'pending') ?? false
}

/** A queued audit for the same peer at an older balance still covers the new reminder. */
export function hasQueuedPeerAudit(notifications: readonly Notification[] | undefined, peer: string): boolean {
  return notifications?.some(item => item.peer === peer && item.state === 'pending') ?? false
}

/** Human-readable direction for a signed cell, used in wake text (§6.5.4). */
export function describeCell(amount: number): string {
  if (amount > 0) return `收到 ${amount} 条未处理`
  if (amount < 0) return `欠着 ${-amount} 条未发出`
  return '已平'
}

/**
 * The wake text. §6.5.7 / design.md:959 constrain it to runtime facts only —
 * the debt peer, direction and amount — and explicitly forbid naming a business
 * next step. A failed delivery is called out by name (J1) so the woken side
 * knows where to look instead of being told "the ledger is unbalanced".
 */
export function wakeText(node: string, cells: { peer: string; amount: number }[], deliveryErrors: string[]): string {
  const lines = [
    `系统提醒：本节点账本未平（balance = \`${cells.map(cell => `${cell.peer}:${cell.amount}`).join(', ')}\`），且当前不在 loop 中。`,
    ...cells.map(cell => `  对端 ${cell.peer}：${describeCell(cell.amount)}。`),
  ]
  if (deliveryErrors.length > 0) {
    lines.push(`注意：以下消息投递失败（deliveryState: failed），未送达即真实欠账，不会自动抵消：`)
    for (const error of deliveryErrors) lines.push(`  ${error}`)
  } else {
    lines.push('请检查是否忘记发出通知，或本次工作尚未结束。')
  }
  return `${lines.join('\n')}\n节点：${node}`
}

/** One node's ledger view, as read from a persisted Snapshot. */
export type NodeLedger = {
  sessionId: string
  role: string
  balance: Balance | undefined
  /** Inbox receipts already queued or held; a repeated delivery is not a new audit. */
  pendingNotifications: readonly Notification[]
  /** Delivery failures recorded on this node's own interactions (J1). */
  deliveryErrors: string[]
}

/**
 * Select the nodes that must be woken under §6.5.3.
 *
 * @param nodes - every node readable from the role's ledger table.
 * @param isInLoop - forward predicate: "has an in-progress turn AND no pending
 *   message". §6.5.3 requires the conservative forward form; idle must never be
 *   used to infer completion (design.md:997). `true` suppresses the wake.
 * @param isUserNode - the user node is debited/credited but never scanned (J5).
 * @returns the debts to report, one entry per node that owes.
 */
export function selectDebts(
  nodes: readonly NodeLedger[],
  isInLoop: (node: NodeLedger) => boolean,
  isUserNode: (node: NodeLedger) => boolean,
): { node: NodeLedger; cells: { peer: string; amount: number }[] }[] {
  const debts: { node: NodeLedger; cells: { peer: string; amount: number }[] }[] = []
  for (const node of nodes) {
    // J5: the user is the only node that cannot loop, so it is never woken.
    if (isUserNode(node)) continue
    const cells = unsettled(node.balance).filter(cell => !node.pendingNotifications.some(item =>
      item.peer === cell.peer && item.expected === cell.amount))
    if (cells.length === 0) continue
    // §6.5.3: only wake a node that is NOT in loop.
    if (isInLoop(node)) continue
    debts.push({ node, cells })
  }
  return debts
}
