const activeTrueMarker = /\bactive["']?\s*:\s*true\b/gi

/** Count the explicit active markers in the architect's natural-language task list. */
export function activeTaskCount(content: string): number {
  return content.match(activeTrueMarker)?.length ?? 0
}

export function activeTaskRule(content: string): 'ok' | 'missing' | 'multiple' {
  const count = activeTaskCount(content)
  return count === 1 ? 'ok' : count === 0 ? 'missing' : 'multiple'
}
