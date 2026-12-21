export interface ArchitectTask {
  readonly title: string
  readonly note?: string | undefined
  readonly active: boolean
}

function taskOf(value: unknown): ArchitectTask | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (typeof item.title !== 'string' || item.title.trim() === '') return null
  return {
    title: item.title.trim(),
    ...typeof item.note === 'string' && item.note.trim() !== ''
      ? { note: item.note.trim() }
      : {},
    active: item.active === true,
  }
}

/** Parse the raw task list without treating task titles as Markdown. */
export function parseArchitectTaskList(content: string | undefined): ArchitectTask[] {
  const value = content?.trim()
  if (!value) return []
  try {
    const parsed: unknown = JSON.parse(value.replace(/^```(?:json)?\s*\n?|\n?\s*```$/gi, '').trim())
    if (!Array.isArray(parsed)) return []
    return parsed.map(taskOf).filter((task): task is ArchitectTask => task !== null)
  } catch {
    const tasks: ArchitectTask[] = []
    let current: { title: string; note?: string; active: boolean } | null = null
    const flush = (): void => {
      if (current === null) return
      const title = current.title.replace(/^title:\s*/i, '').trim()
      if (title !== '') {
        const item: ArchitectTask = { title, active: current.active }
        tasks.push(current.note === undefined ? item : { ...item, note: current.note })
      }
      current = null
    }
    for (const rawLine of value.split(/\r?\n/)) {
      const match = /^(title|note|active)\s*:\s*(.*)$/i.exec(rawLine.trim().replace(/^[-*]\s+/, ''))
      if (match === null) continue
      const [, field, text] = match
      if (field?.toLowerCase() === 'title') {
        flush()
        current = { title: text ?? '', active: false }
      } else if (current !== null && field?.toLowerCase() === 'note') {
        const note = (text ?? '').trim()
        if (note) current.note = note
        else delete current.note
      } else if (current !== null && field?.toLowerCase() === 'active') {
        current.active = (text ?? '').trim().toLowerCase() === 'true'
      }
    }
    flush()
    return tasks
  }
}
