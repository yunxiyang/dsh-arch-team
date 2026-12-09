interface CompactionRoute {
  readonly provider?: string | undefined
  readonly model?: string | undefined
}

export function resolveCompactionTarget(input: {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly selected: CompactionRoute | undefined
  readonly routed: CompactionRoute | undefined
  readonly fallback: CompactionRoute
}): { provider: string; model: string } {
  const provider = input.summarizationProvider
    || input.selected?.provider
    || input.routed?.provider
    || input.fallback.provider
  const model = input.summarizationModel
    || input.selected?.model
    || input.routed?.model
    || input.fallback.model
  if (!provider || !model) throw new Error('architect compaction has no routed provider/model')
  return { provider, model }
}
