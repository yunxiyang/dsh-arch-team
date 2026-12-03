import { describe, expect, it } from 'vitest'
import { parseCommanderReportText } from '../src/client/agent-network/commander-report.ts'

describe('commander report rendering', () => {
  it('extracts a middle report without the protocol header', () => {
    expect(parseCommanderReportText('Team report-msg\n\n## 结果\n\n| A | B |')).toEqual({
      kind: 'report-msg',
      text: '## 结果\n\n| A | B |',
    })
  })

  it('extracts a final report after a waiting-user relay prefix', () => {
    expect(parseCommanderReportText(
      'Agent commander sent a message: Team report-close (result)\n\n**完成**',
    )).toEqual({
      kind: 'report-close',
      outcome: 'result',
      text: '**完成**',
    })
  })

  it('leaves unrelated agent messages alone', () => {
    expect(parseCommanderReportText('Team question\n\n需要确认吗？')).toBeNull()
  })
})
