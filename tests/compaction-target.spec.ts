import { describe, expect, it } from 'vitest'
import { resolveCompactionTarget } from '../src/compaction/target.ts'

describe('architect compaction target', () => {
  it('uses the current model selection over the previous request header', () => {
    expect(resolveCompactionTarget({
      summarizationProvider: '',
      summarizationModel: '',
      selected: { provider: 'ds-chat', model: 'deepseek/deepseek-flash' },
      routed: { provider: 'gpt', model: '七牛云/coding-openai/gpt-6.2-astra' },
      fallback: {},
    })).toEqual({ provider: 'ds-chat', model: 'deepseek/deepseek-flash' })
  })

  it('keeps an explicit summarization override above the selected model', () => {
    expect(resolveCompactionTarget({
      summarizationProvider: 'summary',
      summarizationModel: 'summary-model',
      selected: { provider: 'ds-chat', model: 'deepseek/deepseek-flash' },
      routed: { provider: 'gpt', model: 'gpt-6.2-astra' },
      fallback: {},
    })).toEqual({ provider: 'summary', model: 'summary-model' })
  })

  it('falls back to the previous route when no current selection exists', () => {
    expect(resolveCompactionTarget({
      summarizationProvider: '',
      summarizationModel: '',
      selected: undefined,
      routed: { provider: 'gpt', model: 'gpt-6.2-astra' },
      fallback: {},
    })).toEqual({ provider: 'gpt', model: 'gpt-6.2-astra' })
  })
})
