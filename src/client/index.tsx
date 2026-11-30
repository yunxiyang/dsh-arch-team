import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { AgentNetworkPanel } from './agent-network/card.tsx'
import { SessionStatusAction } from './agent-network/session-status.tsx'
import { AGENT_NETWORK_STYLE_ID, agentNetworkStyles } from './agent-network/style.ts'
import { registerSubagentCompactCommand } from './subagent-compact.ts'
import { TeamRecoveryAction } from './team-recovery.tsx'

export { AgentNetworkCard } from './agent-network/card.tsx'
export type { AgentNetworkCardProps, AgentNetworkPanelProps } from './agent-network/card.tsx'
export type { AgentNetworkForest, AgentNetworkNode } from './agent-network/model.ts'

const TAB_ID = 'arch-team-agent-network'
const TAB_KIND = 'arch-team-agent-network'

interface TabProps {
  sessionId?: string | undefined
}

interface SessionHeaderActionProps {
  sessionId: string
}

interface InputRightProps {
  sessionId: string
}

export const name = 'arch-team-agent-network'

export const inject = ['commandUi', 'sessions', 'slots', 'sidebarRightTabs']

interface ClientContext extends Context {
  slots: {
    inject(
      name: 'sidebar.right.pane.tab' | 'conversation.session.header.actions' | 'conversation.input.right',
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
  }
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
  registerSubagentCompactCommand(ctx)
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
      <div className="atnet-panel">
        <AgentNetworkPanel ctx={ctx} sessionId={props.sessionId} compact />
      </div>
    ),
  )), 'arch-team-agent-network: tab body')
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
    { name: 'conversation.session.header.actions', id: 'arch-team-session-status', order: 15 },
    (props: SessionHeaderActionProps) => <SessionStatusAction sessionId={props.sessionId} />,
  )), 'arch-team-agent-network: session header status')
  ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register(
    { name: 'conversation.input.right', id: 'arch-team-recovery', order: 15 },
    (props: InputRightProps) => <TeamRecoveryAction sessionId={props.sessionId} />,
  )), 'arch-team-agent-network: input recovery')
}
