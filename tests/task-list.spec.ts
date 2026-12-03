import { describe, expect, it } from 'vitest'
import { snapshotSchema } from '../src/state/schema.ts'
import { activeTaskCount, activeTaskRule } from '../src/task-list.ts'

describe('architect task list', () => {
  it('counts explicit active markers and ignores inactive tasks', () => {
    const content = [
      '- title: 当前任务',
      '  note: 正在推进',
      '  active: true',
      '',
      '- title: 后续任务',
      '  note: 等当前任务结束',
      '  active: false',
    ].join('\n')

    expect(activeTaskCount(content)).toBe(1)
    expect(activeTaskRule(content)).toBe('ok')
    expect(activeTaskRule('title: 后续任务\nactive: false')).toBe('missing')
  })

  it('counts active markers inside a JSON-like text payload', () => {
    const content = JSON.stringify([
      { title: '当前任务', note: '正在推进', active: true },
      { title: '后续任务', note: '待推进', active: false },
    ])

    expect(activeTaskCount(content)).toBe(1)
    expect(activeTaskRule(content)).toBe('ok')
  })

  it('rejects multiple active tasks at the update boundary', () => {
    const content = [
      'title: 任务一',
      'note: 正在推进',
      'active: true',
      '',
      'title: 任务二',
      'note: 也在推进',
      'active: true',
    ].join('\n')

    expect(activeTaskCount(content)).toBe(2)
    expect(activeTaskRule(content)).toBe('multiple')
  })

  it('keeps taskList optional for existing architect snapshots', () => {
    expect(snapshotSchema.parse({
      schemaVersion: 1,
      revision: 1,
      rootSessionId: 'root',
      sessionId: 'root',
      role: 'architect',
      activeTask: false,
      waitingUser: false,
      team: { state: 'initializing', members: {} },
    })).not.toHaveProperty('taskList')
  })
})
