export type SessionStatus = 'working' | 'waiting-user' | 'idle'

export function sessionStatusOf(waitingUser: boolean, running: boolean): SessionStatus {
  if (waitingUser) return 'waiting-user'
  return running ? 'working' : 'idle'
}
