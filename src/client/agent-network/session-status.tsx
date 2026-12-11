import type { ReactNode } from 'react'
import {
  IconLoadingOutlineRegular,
  IconPauseOutlineRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useAgentNetworkLiveState } from './live-state.ts'
import { sessionStatusOf, type SessionStatus } from './status.ts'

function iconOf(status: SessionStatus): ReactNode {
  switch (status) {
    case 'working':
      return <IconLoadingOutlineRegular size={13} className="atnet-session-status-spin" />
    case 'waiting-user':
      return <IconUserOutlineRegular size={13} />
    default:
      return <IconPauseOutlineRegular size={12} />
  }
}

function labelOf(status: SessionStatus): string {
  switch (status) {
    case 'working': return 'working'
    case 'waiting-user': return 'waiting user'
    default: return 'idle'
  }
}

export function SessionStatusAction({
  sessionId,
  enabled = true,
}: {
  sessionId?: string | undefined
  enabled?: boolean
}): ReactNode {
  const live = useAgentNetworkLiveState(sessionId, enabled)
  if (live === null) return null
  const running = Object.values(live.agents).some(agent => agent.running)
  const status = sessionStatusOf(live.waitingUser, running)
  const label = labelOf(status)
  return (
    <span
      className={'atnet-session-status atnet-session-status-' + status}
      title={label}
      aria-label={label}
    >
      {iconOf(status)}
      <span>{label}</span>
    </span>
  )
}
