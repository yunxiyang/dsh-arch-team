import { useEffect, useState, type ReactNode } from 'react'
import type { AgentNetworkLiveState } from './model.ts'

const MODELS_ROUTE = 'api/dsh-arch-team/commander-models'
const MODEL_ROUTE = 'api/dsh-arch-team/commander-model'

interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly defaultEffort?: string
    readonly efforts?: readonly {
      readonly id: string
      readonly name: string
    }[]
  }
}

interface CatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly CatalogModel[]
}

interface ModelChoice {
  readonly id: string
  readonly label: string
  readonly provider: string
  readonly model: string
  readonly defaultReasoningEffort?: string
  readonly reasoningEfforts: readonly {
    readonly id: string
    readonly name: string
  }[]
}

interface SelectedModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function valueOf(value: unknown): unknown {
  const root = recordOf(value)
  if (root?.ok === true) return root.value
  if (root?.ok === false) {
    const failure = recordOf(root.error)
    throw new Error(typeof failure?.message === 'string' ? failure.message : 'model request failed')
  }
  return value
}

function choicesOf(value: unknown): ModelChoice[] {
  const catalog = recordOf(valueOf(value))
  if (catalog === null || !Array.isArray(catalog.groups)) throw new Error('model catalog has no provider groups')
  const choices: ModelChoice[] = []
  for (const rawGroup of catalog.groups) {
    const group = recordOf(rawGroup)
    if (group === null || typeof group.id !== 'string' || !Array.isArray(group.models)) continue
    for (const rawModel of group.models) {
      const model = recordOf(rawModel)
      if (model === null || typeof model.id !== 'string') continue
      const reasoning = recordOf(model.reasoning)
      const reasoningEfforts: { id: string; name: string }[] = []
      if (Array.isArray(reasoning?.efforts)) {
        for (const rawEffort of reasoning.efforts) {
          const effort = recordOf(rawEffort)
          if (effort === null || typeof effort.id !== 'string' || effort.id === '') continue
          reasoningEfforts.push({
            id: effort.id,
            name: typeof effort.name === 'string' ? effort.name : effort.id,
          })
        }
      }
      choices.push({
        id: `${group.id}/${model.id}`,
        label: typeof model.name === 'string' ? model.name : model.id,
        provider: group.id,
        model: model.id,
        ...typeof reasoning?.defaultEffort === 'string'
          ? { defaultReasoningEffort: reasoning.defaultEffort }
          : {},
        reasoningEfforts,
      })
    }
  }
  return choices
}

function selectedOf(value: string | undefined): SelectedModel | null {
  if (value === undefined || value === '') return null
  const match = /^([^/]+)\/([^\s]+)(?:\s+·\s+(\S+))?$/.exec(value)
  if (match === null) return null
  return {
    provider: match[1]!,
    model: match[2]!,
    ...match[3] === undefined ? {} : { reasoningEffort: match[3] },
  }
}

async function jsonPost(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const value: unknown = await response.json()
  if (!response.ok) {
    const failure = recordOf(recordOf(value)?.error)
    throw new Error(typeof failure?.message === 'string' ? failure.message : `model request failed: ${response.status}`)
  }
  return value
}

function errorText(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.name === 'TypeError' ? `模型路由不可用：${reason.message}` : reason.message
  }
  return String(reason)
}

interface CommanderIdentity {
  readonly sessionId: string
  readonly selection: string
}

type ModelLoadState = 'idle' | 'loading' | 'ready' | 'failed'

function identityOf(model: AgentNetworkLiveState['model']): CommanderIdentity | null {
  return model === null || model === undefined
    ? null
    : { sessionId: model.commander, selection: model.selection }
}

export function CommanderModelPicker({ model, commanderSessionId, currentSessionId }: {
  model: AgentNetworkLiveState['model']
  commanderSessionId?: string | undefined
  currentSessionId?: string | undefined
}): ReactNode {
  const [choices, setChoices] = useState<ModelChoice[] | null>(null)
  const [loadState, setLoadState] = useState<ModelLoadState>('idle')
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pendingChoice, setPendingChoice] = useState<ModelChoice | null>(null)
  const [pendingEffort, setPendingEffort] = useState<string | undefined>(undefined)

  useEffect(() => {
    setChoices(null)
    setLoadState('idle')
    setFailure(null)
    setPendingChoice(null)
    setPendingEffort(undefined)
  }, [model?.commander])

  const commander = identityOf(model) ?? (commanderSessionId === undefined
    ? null
    : { sessionId: commanderSessionId, selection: '' })
  const selected = selectedOf(commander?.selection)
  const visible = model?.customPicker !== false
    && ((model !== null && model !== undefined) || currentSessionId === commanderSessionId)
  if (!visible) return null

  const load = async (): Promise<void> => {
    if (busy) return
    if (commander === null) {
      setFailure('this team has no live commander')
      setLoadState('failed')
      return
    }
    setFailure(null)
    setLoadState('loading')
    try {
      const value = await jsonPost(MODELS_ROUTE, { sessionId: commander.sessionId })
      setChoices(choicesOf(value))
      setLoadState('ready')
    } catch (reason) {
      setFailure(errorText(reason))
      setLoadState('failed')
    }
  }

  const select = (choice: ModelChoice, reasoningEffort: string | undefined): void => {
    if (busy) return
    setBusy(true)
    setFailure(null)
    if (commander === null) {
      setFailure('this team has no live commander')
      return
    }
    void jsonPost(MODEL_ROUTE, {
      sessionId: commander.sessionId,
      provider: choice.provider,
      model: choice.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }).then(() => {
      setChoices(null)
      setPendingChoice(null)
      setPendingEffort(undefined)
    }, (reason: unknown) => {
      setFailure(errorText(reason))
    }).finally(() => setBusy(false))
  }

  const choose = (choice: ModelChoice): void => {
    const currentEffort = selected !== null
      && selected.provider === choice.provider
      && selected.model === choice.model
      ? selected.reasoningEffort
      : undefined
    const defaultEffort = currentEffort ?? choice.defaultReasoningEffort ?? choice.reasoningEfforts[0]?.id
    if (choice.reasoningEfforts.length <= 1) {
      select(choice, defaultEffort)
      return
    }
    setPendingChoice(choice)
    setPendingEffort(defaultEffort)
    setFailure(null)
  }

  if (loadState !== 'ready' || choices === null) {
    return (
      <div className="cm-model-row" data-commander-model data-commander-session={commander?.sessionId ?? ''}>
        <span className="cm-model-caption">指挥官模型</span>
        <button
          type="button"
          className="cm-model-current"
          disabled={busy || loadState === 'loading'}
          onClick={() => { void load() }}
        >
          {loadState === 'loading'
            ? '正在读取模型…'
            : busy ? '切换中…' : commander?.selection || '选择模型'}
        </button>
        {failure === null ? null : <div className="cm-model-failure" role="alert">{failure}</div>}
      </div>
    )
  }

  if (pendingChoice !== null) {
    return (
      <div className="cm-model-list" role="group" aria-label="指挥官推理强度">
        <div className="cm-model-list-title">
          <span>{pendingChoice.label} · 推理强度</span>
          <button type="button" disabled={busy} onClick={() => {
            setPendingChoice(null)
            setPendingEffort(undefined)
          }}>返回</button>
        </div>
        {pendingChoice.reasoningEfforts.map(effort => (
          <button
            key={effort.id}
            type="button"
            className="cm-model-option"
            disabled={busy}
            data-selected={pendingEffort === effort.id}
            onClick={() => {
              setPendingEffort(effort.id)
              select(pendingChoice, effort.id)
            }}
          >
            {effort.name}
          </button>
        ))}
        {failure === null ? null : <span className="cm-model-failure" role="alert">{failure}</span>}
      </div>
    )
  }

  return (
    <div className="cm-model-list" role="group" aria-label="指挥官模型">
      <div className="cm-model-list-title">
        <span>指挥官模型</span>
        <button type="button" onClick={() => {
          setChoices(null)
          setLoadState('idle')
        }}>关闭</button>
      </div>
      {choices.map(choice => (
        <button
          key={choice.id}
          type="button"
          className="cm-model-option"
          disabled={busy}
          data-selected={selected !== null && choice.provider === selected.provider && choice.model === selected.model}
          onClick={() => choose(choice)}
        >
          {choice.label}
        </button>
      ))}
      {failure === null ? null : <span className="cm-model-failure" role="alert">{failure}</span>}
    </div>
  )
}
