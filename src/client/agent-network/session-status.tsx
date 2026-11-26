import type { ReactNode } from 'react'
import {
  IconLoadingOutlineRegular,
  IconPauseOutlineRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useAgentNetworkLiveState } from './live-state.ts'

type SessionStatus = 'working' | 'waiting-user' | 'idle'

function statusOf(waitingUser: boolean, activeTask: boolean): SessionStatus {
  if (waitingUser) return 'waiting-user'
  return activeTask ? 'working' : 'idle'
}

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

export function SessionStatusAction({ sessionId }: { sessionId?: string | undefined }): ReactNode {
  const live = useAgentNetworkLiveState(sessionId)
  if (live === null) return null
  const status = statusOf(live.waitingUser, live.activeTask)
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
