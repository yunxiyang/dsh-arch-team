import { describe, expect, it } from 'vitest'
import { modelLabel, projectedModelSelection } from '../src/host/ledger-state.ts'

describe('arch ledger model display', () => {
  it('prefers a pending model selection from the session projection', () => {
    const selection = projectedModelSelection({
      modelSelection: {
        lastUsed: {
          provider: 'gpt',
          model: 'gpt-old',
          reasoningEffort: 'high',
        },
        pending: {
          provider: 'deepseek-official',
          model: 'deepseek/deepseek-flash',
          reasoningEffort: 'max',
        },
      },
    })

    expect(selection).toEqual({
      provider: 'deepseek-official',
      model: 'deepseek/deepseek-flash',
      reasoningEffort: 'max',
    })
    expect(modelLabel(selection)).toBe('deepseek-official/deepseek/deepseek-flash · max')
  })

  it('falls back to the last used model from the projection', () => {
    expect(modelLabel(projectedModelSelection({
      modelSelection: {
        lastUsed: {
          provider: 'gpt',
          model: '七牛云/coding-openai/gpt-6.2-astra',
          reasoningEffort: 'high',
        },
        pending: null,
      },
    }))).toBe('gpt/七牛云/coding-openai/gpt-6.2-astra · high')
  })

  it('reads the wire-shaped next model as well', () => {
    expect(modelLabel(projectedModelSelection({
      modelSelection: {
        lastUsed: null,
        next: {
          provider: 'deepseek-official',
          model: 'deepseek/deepseek-flash',
        },
      },
    }))).toBe('deepseek-official/deepseek/deepseek-flash')
  })
})
