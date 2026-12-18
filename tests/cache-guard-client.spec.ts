import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_GUARD_LABEL_COMPACT,
  CACHE_GUARD_LABEL_SKIP,
  CACHE_GUARD_LABEL_STOP,
  CACHE_GUARD_QUESTION_ID,
  formatCacheGuardDetail,
  parseCacheGuardDetail,
} from '../src/cache-guard-contract.ts'
import {
  CacheGuardPromptPanel,
  isCacheGuardPendingQuestion,
  skipCacheGuardQuestion,
  submitCacheGuardQuestion,
  type CacheGuardPendingQuestion,
} from '../src/client/cache-guard.tsx'

function pendingQuestion(
  restoreText: string,
  answer: ReturnType<typeof vi.fn> = vi.fn(async () => undefined),
): CacheGuardPendingQuestion {
  return {
    key: 'question:test',
    questions: [{
      id: CACHE_GUARD_QUESTION_ID,
      header: '缓存可能失效',
      question: '架构师的请求前缀发生变化（工具定义），现有缓存可能无法复用。是否先压缩当前上下文？',
      detail: formatCacheGuardDetail(restoreText),
      options: [
        { label: CACHE_GUARD_LABEL_COMPACT, description: '先压缩上下文' },
        { label: CACHE_GUARD_LABEL_STOP, description: '停止本次操作，并把输入还原到输入框。' },
      ],
    }],
    answer: answer as CacheGuardPendingQuestion['answer'],
  }
}

describe('cache guard prompt payload', () => {
  it('round-trips submitted text containing comment-like content', () => {
    const text = '第一行\n--> 第二行\n% 与 = &'
    expect(parseCacheGuardDetail(formatCacheGuardDetail(text))).toBe(text)
  })
})

describe('cache guard composer', () => {
  it('recognizes only the cache guard question', () => {
    expect(isCacheGuardPendingQuestion(pendingQuestion('继续'))).toBe(true)
    expect(isCacheGuardPendingQuestion({
      questions: [{ id: 'other', question: 'other' }],
      answer: async () => undefined,
    })).toBe(false)
  })

  it('renders two options, skip, and submit without a text input', () => {
    const markup = renderToStaticMarkup(createElement(CacheGuardPromptPanel, {
      pending: pendingQuestion('继续'),
      inputActions: { setDraft: () => undefined },
    }))

    expect(markup).toContain(CACHE_GUARD_LABEL_COMPACT)
    expect(markup).toContain(CACHE_GUARD_LABEL_STOP)
    expect(markup).toContain(CACHE_GUARD_LABEL_SKIP)
    expect(markup).toContain('提交')
    expect(markup).toContain('1 / 1')
    expect(markup).not.toContain('直接继续')
    expect(markup).not.toContain('输入你的答案')
    expect(markup).not.toContain('<input')
    expect(markup).not.toContain('<textarea')
    expect(markup).toContain('aria-checked="true"')
  })

  it('submits an empty selection when skipping', async () => {
    const answer = vi.fn(async () => undefined)
    await skipCacheGuardQuestion(pendingQuestion('继续', answer))

    expect(answer).toHaveBeenCalledWith({
      answers: [{ id: CACHE_GUARD_QUESTION_ID, selected: [] }],
    })
  })

  it('restores input text before submitting the stop option', async () => {
    const order: string[] = []
    const answer = vi.fn(async () => { order.push('answer') })
    const setDraft = vi.fn(() => { order.push('setDraft') })

    await submitCacheGuardQuestion(
      pendingQuestion('还原这段输入', answer),
      CACHE_GUARD_LABEL_STOP,
      { setDraft },
    )

    expect(setDraft).toHaveBeenCalledWith('还原这段输入')
    expect(answer).toHaveBeenCalledWith({
      answers: [{ id: CACHE_GUARD_QUESTION_ID, selected: [CACHE_GUARD_LABEL_STOP] }],
    })
    expect(order).toEqual(['setDraft', 'answer'])
  })

  it('does not touch the composer draft when submitting compact', async () => {
    const answer = vi.fn(async () => undefined)
    const setDraft = vi.fn()

    await submitCacheGuardQuestion(
      pendingQuestion('保留输入', answer),
      CACHE_GUARD_LABEL_COMPACT,
      { setDraft },
    )

    expect(setDraft).not.toHaveBeenCalled()
    expect(answer).toHaveBeenCalledWith({
      answers: [{ id: CACHE_GUARD_QUESTION_ID, selected: [CACHE_GUARD_LABEL_COMPACT] }],
    })
  })

  it('does not clear an unrelated draft when the triggering turn had no user text', async () => {
    const answer = vi.fn(async () => undefined)
    const setDraft = vi.fn()

    await submitCacheGuardQuestion(
      pendingQuestion('', answer),
      CACHE_GUARD_LABEL_STOP,
      { setDraft },
    )

    expect(setDraft).not.toHaveBeenCalled()
    expect(answer).toHaveBeenCalledWith({
      answers: [{ id: CACHE_GUARD_QUESTION_ID, selected: [CACHE_GUARD_LABEL_STOP] }],
    })
  })
})
