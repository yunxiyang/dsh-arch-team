import { useMemo, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { MarkdownText, type MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { AgentNetworkPanel } from './agent-network/card.tsx'
import { SessionStatusAction } from './agent-network/session-status.tsx'
import { AGENT_NETWORK_STYLE_ID, agentNetworkStyles } from './agent-network/style.ts'
import {
  parseCommanderReportText,
  type CommanderReport,
} from './agent-network/commander-report.ts'
import {
  CacheGuardPromptPanel,
  isCacheGuardPendingQuestion,
} from './cache-guard.tsx'
import { installRolePromptView, type RolePromptClientContext } from './role-prompt.tsx'
import { TeamRecoveryAction } from './team-recovery.tsx'
import { SilentModeToggle } from './silent-mode.tsx'

export { AgentNetworkCard } from './agent-network/card.tsx'
export type { AgentNetworkCardProps, AgentNetworkPanelProps } from './agent-network/card.tsx'
export type { AgentNetworkForest, AgentNetworkNode } from './agent-network/model.ts'

const TAB_ID = 'arch-team-agent-network'
const TAB_KIND = 'arch-team-agent-network'

interface TerminalDisplayData {
  readonly turn: number
  readonly step: number
  readonly time: number
  readonly text: string
}

interface CommanderReportData extends CommanderReport {
  readonly seq: number
  readonly time: number
}

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    'arch-team-display': TerminalDisplayData
    'arch-team-commander-report': CommanderReportData
  }
}

interface TerminalDisplayState extends TerminalDisplayData {
  readonly seq: number
}

interface UserDisplayEvent {
  readonly type: 'plugin:dsh-arch-team/user-display'
  readonly seq: number
  readonly time: number
  readonly data: {
    readonly turn: number
    readonly step: number
    readonly text: string
  }
}

function userDisplayEvent(event: unknown): UserDisplayEvent | undefined {
  if (typeof event !== 'object' || event === null) return undefined
  const value = event as { type?: unknown }
  return value.type === 'plugin:dsh-arch-team/user-display'
    ? event as UserDisplayEvent
    : undefined
}

type SessionProjectionReader = {
  (key: 'contextPressure'): ContextPressureValue | undefined
  (key: 'archTeamReplayContext'): number | undefined
  (key: 'agentPreset'): string | null | undefined
}

interface TabProps {
  sessionId?: string | undefined
  useProjection: SessionProjectionReader
}

interface SessionHeaderActionProps {
  sessionId: string
  useProjection: SessionProjectionReader
}

type ContextPressureValue = {
  pressureTokens?: number
  contextWindow?: number
}

interface InputRightProps {
  sessionId: string
  useProjection: SessionProjectionReader
}

interface TerminalDisplayViewProps {
  node: {
    data: TerminalDisplayData
  }
  t?: (key: string, params?: Record<string, unknown>) => string
}

interface CommanderReportViewProps {
  node: {
    data: CommanderReportData
  }
  t?: (key: string, params?: Record<string, unknown>) => string
}

export const name = 'arch-team-agent-network'

export const inject = ['commandUi', 'sessions', 'slots', 'sidebarRightTabs', 'uiConversation', 'uiSession']

interface ClientContext extends Context {
  slots: {
    inject(
      name: 'sidebar.right.pane.tab' | 'conversation.session.header.actions' | 'conversation.input.right' | 'conversation.composer' | 'conversation.chat.node',
      setup: () => () => void,
    ): () => void
    register(options: { name: 'sidebar.right.pane.tab'; key: string }, component: (props: TabProps) => ReactNode): () => void
    register(
      options: { name: 'conversation.session.header.actions'; id: string; order: number },
      component: (props: SessionHeaderActionProps) => ReactNode,
    ): () => void
    register(
      options: { name: 'conversation.input.right'; id: string; order: number },
      component: (props: InputRightProps) => ReactNode,
    ): () => void
    register<M>(
      options: {
        name: 'conversation.composer'
        priority?: number
        select: (props: {
          readonly sessionId?: string | undefined
          readonly session?: unknown
          readonly pendingInteraction?: unknown
        }) => M | null
      },
      component: (props: {
        readonly matched: M
        readonly inputActions: { setDraft(text: string): void }
      }) => ReactNode,
    ): () => void
    register<Data>(
      options: { name: 'conversation.chat.node'; key: string },
      component: (props: { node: { data: Data }; t?: (key: string, params?: Record<string, unknown>) => string }) => ReactNode,
    ): () => void
  }
}

const terminalDisplayDefinition: ConversationNodeDefinition<TerminalDisplayState> = {
  kind: 'arch-team-display',
  target: 'chat',
  match: (event) => {
    const display = userDisplayEvent(event)
    return display === undefined ? null : { id: String(display.seq), role: 'start' }
  },
  start: (_context, match) => {
    const event = userDisplayEvent(match.event)
    if (event === undefined) throw new Error('arch-team-display start requires plugin:dsh-arch-team/user-display')
    return {
      seq: event.seq,
      time: event.time,
      turn: event.data.turn,
      step: event.data.step,
      text: event.data.text,
    }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined ? null : {
    key: context.key,
    kind: 'arch-team-display',
    id: context.id,
    target: 'chat',
    anchorSeq: context.state.seq,
    location: context.start?.location ?? { kind: 'unresolved' },
    visibility: 'visible',
    groupTree: 'turn',
    data: {
      turn: context.state.turn,
      step: context.state.step,
      time: context.state.time,
      text: context.state.text,
    },
  },
}

function useMarkdownLabels(t?: (key: string, params?: Record<string, unknown>) => string): MarkdownLabels {
  return useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: t?.('copy') ?? '复制',
      copiedLabel: t?.('copied') ?? '已复制',
      toolbarLabels: {
        codeLabel: t?.('codeBlock.title') ?? '代码',
        wrapLabel: t?.('codeBlock.wrap') ?? '自动换行',
        unwrapLabel: t?.('codeBlock.unwrap') ?? '取消自动换行',
      },
    },
    footnotes: t?.('markdown.footnotes') ?? '脚注',
  }), [t])
}

function TerminalDisplayView({ node, t }: TerminalDisplayViewProps) {
  const labels = useMarkdownLabels(t)
  return (
    <div className="atnet-assistant-display" role="article">
      <MarkdownText text={node.data.text} labels={labels} />
    </div>
  )
}

const commanderReportDefinition: ConversationNodeDefinition<CommanderReportData> = {
  kind: 'arch-team-commander-report',
  target: 'chat',
  match: (event) => {
    if (event.type !== 'user/message'
      || (event as { surfaceOp?: unknown }).surfaceOp !== 'append'
      || event.data.source.kind !== 'agent-message') return null
    const content = event.data.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    return parseCommanderReportText(content) === null
      ? null
      : { id: String(event.data.id), role: 'start', exclusive: true }
  },
  start: (_context, match) => {
    const event = match.event
    if (event.type !== 'user/message') throw new Error('arch-team-commander-report start requires user/message')
    const content = event.data.content
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
    const report = parseCommanderReportText(content)
    if (report === null) throw new Error('arch-team-commander-report start requires a team report header')
    return {
      seq: event.seq,
      time: event.time,
      ...report,
    }
  },
  update: context => context.state,
  buildViewNode: context => context.state === undefined ? null : {
    key: context.key,
    kind: 'arch-team-commander-report',
    id: context.id,
    target: 'chat',
    anchorSeq: context.state.seq,
    location: context.start?.location ?? { kind: 'unresolved' },
    visibility: 'visible',
    groupTree: context.start?.location.kind === 'step' && context.start.location.step.step === 1
      ? 'exchange'
      : 'input',
    data: context.state,
  },
}

function CommanderReportView({ node, t }: CommanderReportViewProps) {
  const labels = useMarkdownLabels(t)
  const title = node.data.kind === 'report-msg'
    ? '指挥官中间报告'
    : node.data.outcome === 'failure' ? '指挥官最终报告 · 未完成' : '指挥官最终报告'
  return (
    <div className="atnet-commander-report" role="article">
      <div className="atnet-commander-report-title">{title}</div>
      <MarkdownText text={node.data.text} labels={labels} />
    </div>
  )
}

function compactTokens(value: number): string {
  if (value < 1_000) return String(value)
  if (value < 1_000_000) {
    return `${Math.round(value / 100) / 10}K`
  }
  return `${Math.round(value / 100_000) / 10}M`
}

function ActualContextMeter({
  useProjection,
}: {
  useProjection: SessionProjectionReader
}): ReactNode {
  const preset = useProjection('agentPreset')
  const pressure = useProjection('contextPressure')
  const replayTokens = useProjection('archTeamReplayContext') ?? 0
  const pressureTokens = pressure?.pressureTokens
  const usedTokens = pressureTokens === undefined ? undefined : pressureTokens + replayTokens
  const contextWindow = pressure?.contextWindow

  if (
    preset !== 'arch-team-architect'
    ||
    usedTokens === undefined
    || contextWindow === undefined
    || contextWindow <= 0
  ) {
    return null
  }

  const percent = Math.min(
    100,
    Math.round(usedTokens / contextWindow * 100),
  )
  const title = `最近请求实际输入 ${usedTokens.toLocaleString()} / `
    + `上下文窗口 ${contextWindow.toLocaleString()} tokens`

  return (
    <span
      className="atnet-actual-context"
      title={title}
      aria-label={title}
    >
      <strong>{compactTokens(usedTokens)}</strong>
      <span aria-hidden>·</span>
      <strong>{percent}%</strong>
    </span>
  )
}

function isArchTeamPreset(preset: string | null | undefined): boolean {
  return preset?.startsWith('arch-team-') === true
}

function ArchTeamNetworkTab({
  ctx,
  sessionId,
  useProjection,
}: {
  ctx: ClientContext
  sessionId?: string | undefined
  useProjection: SessionProjectionReader
}): ReactNode {
  const preset = useProjection('agentPreset')
  if (!isArchTeamPreset(preset)) return null
  return (
    <div className="atnet-panel">
      <AgentNetworkPanel ctx={ctx} sessionId={sessionId} compact />
    </div>
  )
}

function ArchTeamSessionStatus({
  sessionId,
  useProjection,
}: {
  sessionId: string
  useProjection: SessionProjectionReader
}): ReactNode {
  const preset = useProjection('agentPreset')
  return <SessionStatusAction sessionId={sessionId} enabled={isArchTeamPreset(preset)} />
}

function ArchTeamRecovery({
  sessionId,
  useProjection,
}: {
  sessionId: string
  useProjection: SessionProjectionReader
}): ReactNode {
  const preset = useProjection('agentPreset')
  return <TeamRecoveryAction sessionId={sessionId} enabled={isArchTeamPreset(preset)} />
}

function ArchTeamSilentMode({
  sessionId,
  useProjection,
}: {
  sessionId: string
  useProjection: SessionProjectionReader
}): ReactNode {
  const preset = useProjection('agentPreset')
  return <SilentModeToggle sessionId={sessionId} enabled={preset === 'arch-team-architect'} />
}

function installStyles(): () => void {
  if (typeof document === 'undefined') return () => undefined
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${AGENT_NETWORK_STYLE_ID}"]`)
  if (existing !== null) {
    existing.textContent = agentNetworkStyles
    return () => existing.remove()
  }
  const style = document.createElement('style')
  style.dataset.plugin = 'dsh-arch-team'
  style.dataset.pluginCss = AGENT_NETWORK_STYLE_ID
  style.textContent = agentNetworkStyles
  document.head.appendChild(style)
  return () => style.remove()
}

export function apply(raw: Context): void {
  const ctx = raw as ClientContext
  ctx.effect(installStyles, 'arch-team-agent-network: styles')
  ctx.effect(() => installRolePromptView(ctx as unknown as RolePromptClientContext), 'arch-team-role-prompt: view')
  ctx.effect(() => ctx.uiConversation.events.register(terminalDisplayDefinition), 'arch-team-terminal-display: node')
  ctx.effect(
    () => ctx.uiConversation.events.register(commanderReportDefinition),
    'arch-team-commander-report: node',
  )
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: TAB_ID,
    kind: TAB_KIND,
    title: () => 'Agent 网络',
    guide: [{
      id: TAB_ID,
      order: 40,
      title: () => 'Agent 网络',
      description: () => '在聊天右侧观察团队 Agent、上下文和运行状态。',
    }],
  }), 'arch-team-agent-network: tab type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register(
    { name: 'sidebar.right.pane.tab', key: TAB_ID },
    (props: TabProps) => (
      <ArchTeamNetworkTab
        ctx={ctx}
        sessionId={props.sessionId}
        useProjection={props.useProjection}
      />
    ),
  )), 'arch-team-agent-network: tab body')
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
    { name: 'conversation.session.header.actions', id: 'arch-team-session-status', order: 15 },
    (props: SessionHeaderActionProps) => (
      <ArchTeamSessionStatus sessionId={props.sessionId} useProjection={props.useProjection} />
    ),
  )), 'arch-team-agent-network: session header status')
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
    { name: 'conversation.input.right', id: 'arch-team-actual-context', order: -10 },
    (props: InputRightProps) => <ActualContextMeter useProjection={props.useProjection} />,
  )), 'arch-team-agent-network: actual context')
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
    { name: 'conversation.input.right', id: 'arch-team-silent-mode', order: -20 },
    (props: InputRightProps) => (
      <ArchTeamSilentMode sessionId={props.sessionId} useProjection={props.useProjection} />
    ),
  )), 'arch-team-agent-network: silent mode')
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
    { name: 'conversation.input.right', id: 'arch-team-recovery', order: 15 },
    (props: InputRightProps) => (
      <ArchTeamRecovery sessionId={props.sessionId} useProjection={props.useProjection} />
    ),
  )), 'arch-team-agent-network: input recovery')
  ctx.effect(() => ctx.slots.inject('conversation.composer', () => ctx.slots.register({
    name: 'conversation.composer',
    priority: -10,
    select: ({ pendingInteraction }) =>
      isCacheGuardPendingQuestion(pendingInteraction) ? pendingInteraction : null,
  }, props => (
    <CacheGuardPromptPanel pending={props.matched} inputActions={props.inputActions} />
  ))), 'arch-team-cache-guard: composer')
  ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'arch-team-display' },
    TerminalDisplayView,
  )), 'arch-team-terminal-display: renderer')
  ctx.effect(() => ctx.slots.inject('conversation.chat.node', () => ctx.slots.register(
    { name: 'conversation.chat.node', key: 'arch-team-commander-report' },
    CommanderReportView,
  )), 'arch-team-commander-report: renderer')
}
