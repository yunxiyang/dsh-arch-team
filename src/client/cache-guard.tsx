import { useState, type ReactNode } from 'react'
import {
  CACHE_GUARD_LABEL_COMPACT,
  CACHE_GUARD_LABEL_SKIP,
  CACHE_GUARD_LABEL_STOP,
  CACHE_GUARD_QUESTION_ID,
  parseCacheGuardDetail,
} from '../cache-guard-contract.ts'

interface CacheGuardOption {
  readonly label: string
  readonly description?: string | undefined
}

interface CacheGuardQuestion {
  readonly id: string
  readonly header?: string | undefined
  readonly question: string
  readonly detail?: string | undefined
  readonly options?: readonly CacheGuardOption[] | undefined
}

export interface CacheGuardPendingQuestion {
  readonly key?: string | undefined
  readonly questions: readonly CacheGuardQuestion[]
  answer(answer: {
    readonly answers: readonly {
      readonly id: string
      readonly selected: readonly string[]
    }[]
  }): Promise<void>
}

export interface CacheGuardInputActions {
  setDraft(text: string): void
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export function isCacheGuardPendingQuestion(value: unknown): value is CacheGuardPendingQuestion {
  const pending = recordOf(value)
  if (pending === null || typeof pending.answer !== 'function' || !Array.isArray(pending.questions)) {
    return false
  }
  if (pending.questions.length !== 1) return false
  const question = recordOf(pending.questions[0])
  return question !== null
    && question.id === CACHE_GUARD_QUESTION_ID
    && typeof question.question === 'string'
}

function cacheGuardQuestionOf(pending: CacheGuardPendingQuestion): CacheGuardQuestion {
  const question = pending.questions[0]
  if (question === undefined) {
    throw new Error('缓存检查提示缺少问题内容')
  }
  return question
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export async function skipCacheGuardQuestion(pending: CacheGuardPendingQuestion): Promise<void> {
  const question = cacheGuardQuestionOf(pending)
  await pending.answer({
    answers: [{ id: question.id, selected: [] }],
  })
}

export async function submitCacheGuardQuestion(
  pending: CacheGuardPendingQuestion,
  selected: string,
  inputActions: Pick<CacheGuardInputActions, 'setDraft'>,
): Promise<void> {
  const question = cacheGuardQuestionOf(pending)
  if (selected === CACHE_GUARD_LABEL_STOP) {
    const restoreText = parseCacheGuardDetail(question.detail)
    if (restoreText !== '') inputActions.setDraft(restoreText)
  }
  await pending.answer({
    answers: [{ id: question.id, selected: [selected] }],
  })
}

export function CacheGuardPromptPanel({
  pending,
  inputActions,
}: {
  readonly pending: CacheGuardPendingQuestion
  readonly inputActions: CacheGuardInputActions
}): ReactNode {
  const [selected, setSelected] = useState<string | null>(CACHE_GUARD_LABEL_COMPACT)
  const [busy, setBusy] = useState<'skip' | 'submit' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const question = cacheGuardQuestionOf(pending)
  const options = question.options ?? []

  const skip = (): void => {
    if (busy !== null) return
    setBusy('skip')
    setError(null)
    void skipCacheGuardQuestion(pending).catch((reason: unknown) => {
      setBusy(null)
      setError(errorText(reason))
    })
  }

  const submit = (): void => {
    if (busy !== null || selected === null) return
    setBusy('submit')
    setError(null)
    void submitCacheGuardQuestion(pending, selected, inputActions).catch((reason: unknown) => {
      setBusy(null)
      setError(errorText(reason))
    })
  }

  return (
    <div className="atnet-cache-guard-frame" data-cache-guard-key={pending.key ?? question.id}>
      <section className="atnet-cache-guard-card" aria-label={question.header ?? '缓存可能失效'}>
        <header className="atnet-cache-guard-header">
          {question.header === undefined
            ? null
            : <span className="atnet-cache-guard-eyebrow">{question.header}</span>}
          <h2 className="atnet-cache-guard-title">{question.question}</h2>
        </header>
        <div className="atnet-cache-guard-options" role="radiogroup" aria-label={question.question}>
          {options.map((option, index) => {
            const checked = selected === option.label
            return (
              <div
                className="atnet-cache-guard-option-row"
                data-selected={checked ? 'true' : undefined}
                key={option.label}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  className="atnet-cache-guard-option"
                  disabled={busy !== null}
                  onClick={() => {
                    setSelected(option.label)
                    setError(null)
                  }}
                >
                  <span className="atnet-cache-guard-option-number" aria-hidden>{index + 1}</span>
                  <span className="atnet-cache-guard-option-copy">
                    <span className="atnet-cache-guard-option-label">{option.label}</span>
                    {option.description === undefined
                      ? null
                      : <span className="atnet-cache-guard-option-description">{option.description}</span>}
                  </span>
                </button>
              </div>
            )
          })}
        </div>
        <footer className="atnet-cache-guard-footer">
          <span className="atnet-cache-guard-progress">1 / 1</span>
          <div
            className="atnet-cache-guard-feedback"
            role={error === null ? 'status' : 'alert'}
            aria-live="polite"
          >
            {error}
          </div>
          <div className="atnet-cache-guard-actions">
            <button
              type="button"
              className="atnet-cache-guard-action"
              disabled={busy !== null}
              onClick={skip}
            >
              {busy === 'skip' ? '正在跳过…' : CACHE_GUARD_LABEL_SKIP}
            </button>
            <button
              type="button"
              className="atnet-cache-guard-action atnet-cache-guard-action-primary"
              disabled={busy !== null || selected === null}
              onClick={submit}
            >
              {busy === 'submit' ? '提交中…' : '提交'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  )
}
