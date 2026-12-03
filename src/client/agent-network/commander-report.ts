export interface CommanderReport {
  readonly kind: 'report-msg' | 'report-close'
  readonly outcome?: 'result' | 'failure'
  readonly text: string
}

const header = /\bTeam (report-msg|report-close(?: \((result|failure)\))?)\n\n/

export function parseCommanderReportText(content: string): CommanderReport | null {
  const match = header.exec(content)
  if (match === null || match.index === undefined) return null
  const text = content.slice(match.index + match[0].length).trim()
  if (text === '') return null
  if (match[1] === 'report-msg') return { kind: 'report-msg', text }
  return {
    kind: 'report-close',
    outcome: match[2] as 'result' | 'failure',
    text,
  }
}
