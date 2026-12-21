import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session as SessionImpl } from '@deepseek-ai/dsh-session-store'
import { describe, expect, it } from 'vitest'
import { isFreshSessionStart } from '../src/host/fresh-session.ts'

const service = {} as SessionDataService

function createEmptySession(id: string) {
  return SessionImpl.fromData(
    new ArraySessionData(
      checkSessionLog(SessionId(id), undefined, undefined, undefined, 'snapshot'),
      service,
    ),
    { mode: 'create' },
  )
}

function createRestoredSession(id: string) {
  const sessionId = SessionId(id)
  const log = checkSessionLog(sessionId, buildSessionHeader(sessionId), undefined, undefined, 'snapshot')
  return SessionImpl.fromData(new ArraySessionData(log, service), { mode: 'restore' })
}

describe('fresh session detection', () => {
  it('treats an empty created session with a startup source as fresh', () => {
    expect(isFreshSessionStart(createEmptySession('fresh-member'), 'startup')).toBe(true)
  })

  it('never treats resumed, cleared, or compacted agents as fresh', () => {
    const session = createEmptySession('resumed-member')
    expect(isFreshSessionStart(session, 'resume')).toBe(false)
    expect(isFreshSessionStart(session, 'clear')).toBe(false)
    expect(isFreshSessionStart(session, 'compact')).toBe(false)
  })

  it('does not treat a restored session as fresh even with a startup source', () => {
    expect(isFreshSessionStart(createRestoredSession('restored-member'), 'startup')).toBe(false)
  })

})
