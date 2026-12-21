import { SessionSeq, type Session } from '@deepseek-ai/dsh-session'

/**
 * Whether an `agent/created` announcement represents a genuinely fresh session.
 *
 * - `source` must be `startup`; `resume`, `clear`, and `compact` recreate a live
 *   Agent over existing history and must not receive the initial boundary.
 * - A fresh session has no prior log at construction (`firstLiveSeq === 0`) and
 *   no fork seed (`isSeeded !== true`). A restore appends `session/end-seed` even
 *   for an empty stored log, so that marker at seq 0 also disqualifies it.
 */
export function isFreshSessionStart(
  session: Pick<Session, 'firstLiveSeq' | 'header'> & {
    eventAt?: (seq: SessionSeq) => { readonly type: string } | undefined
  },
  source: string,
): boolean {
  if (source !== 'startup') return false
  if (session.firstLiveSeq !== 0 || session.header.isSeeded === true) return false
  const first = session.eventAt?.(SessionSeq(0))
  return first?.type !== 'session/end-seed'
}
