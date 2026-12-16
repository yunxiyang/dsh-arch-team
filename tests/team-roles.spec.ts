import { describe, expect, it } from 'vitest'
import {
  deliveryOwners,
  rolePromptOverridesSchema,
  snapshotSchema,
  specialistRoles,
  teamRoles,
} from '../src/state/schema.ts'

describe('fixed team roles', () => {
  it('keeps searcher as a fixed specialist with the research delivery', () => {
    expect(specialistRoles).toEqual(['explorer', 'searcher', 'executor', 'reviewer', 'operator'])
    expect(deliveryOwners.research).toBe('searcher')
  })

  it('keeps global prompt overrides for every fixed role', () => {
    const values = Object.fromEntries(teamRoles.map(role => [role, `${role} custom`]))
    expect(rolePromptOverridesSchema.parse(values)).toEqual(values)
  })

  it('rejects a ready team that omits searcher', () => {
    const member = (childId: string) => ({ childId, messageId: `${childId}-message` })
    const parsed = snapshotSchema.safeParse({
      schemaVersion: 1,
      revision: 1,
      rootSessionId: 'root',
      sessionId: 'root',
      role: 'architect',
      activeTask: false,
      waitingUser: false,
      team: {
        state: 'ready',
        members: {
          commander: member('commander'),
          explorer: member('explorer'),
          executor: member('executor'),
          reviewer: member('reviewer'),
          operator: member('operator'),
        },
      },
    })

    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues).toContainEqual(expect.objectContaining({
      path: ['team', 'members', 'searcher'],
    }))
  })
})
