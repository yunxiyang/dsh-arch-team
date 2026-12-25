import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

/** The complete, fixed allowlist for the architect role (13 names). */
export const ARCHITECT_ALLOWED_TOOL_NAMES = [
  'read_task_list',
  'update_task_list',
  'correct_commander',
  'reply_user',
  'waiting_user',
  'wait_team',
  'start_work',
  'ask_commander',
  'reply_commander',
  'team_finish',
  'team_stop',
  'team_status',
  'recall_memory',
] as const

/** The complete, fixed allowlist for the commander role (10 names). */
export const COMMANDER_ALLOWED_TOOL_NAMES = [
  'ask_architect',
  'reply_architect',
  'notify_architect',
  'report_architect_result',
  'report_architect_failure',
  'delegate',
  'correct_member',
  'member_reply',
  'member_stop',
  'team_status',
] as const

export type CoordinatorRole = 'architect' | 'commander'

const ALLOWED_NAMES: Readonly<Record<CoordinatorRole, readonly string[]>> = {
  architect: ARCHITECT_ALLOWED_TOOL_NAMES,
  commander: COMMANDER_ALLOWED_TOOL_NAMES,
}

const ALLOWED_SETS: Readonly<Record<CoordinatorRole, ReadonlySet<string>>> = {
  architect: new Set(ARCHITECT_ALLOWED_TOOL_NAMES),
  commander: new Set(COMMANDER_ALLOWED_TOOL_NAMES),
}

/** Names of the fixed coordinator allowlist for one role. */
export function allowedToolNamesFor(role: CoordinatorRole): readonly string[] {
  return ALLOWED_NAMES[role]
}

/**
 * Agent-scope root with a fixed coordinator allowlist.
 *
 * It wraps NativeToolRegistry and filters both get() and getAll() over the
 * same live registration view, keeping prompt declarations, ToolStep capture,
 * and execution validation aligned. `disable()` leaves the root available as
 * a pass-through when a live agent switches role; `dispose()` unloads it.
 */
export class CoordinatorToolFilter {
  private readonly native: NativeToolRegistry
  private active = true
  private disposed = false
  private readonly allowed: ReadonlySet<string>
  private readonly disposeRoot: () => void

  constructor(
    private readonly agent: Agent,
    readonly role: CoordinatorRole,
  ) {
    this.allowed = ALLOWED_SETS[role]
    this.native = new NativeToolRegistry(`arch-${role}-allowlist-tool-root`)
    const root: ToolRegistry = {
      register: tool => this.native.register(tool),
      include: registry => this.native.include(registry),
      get: (name, scope) => (!this.active || this.allowed.has(name))
        ? this.native.get(name, scope)
        : undefined,
      getAll: scope => {
        const tools = this.native.getAll(scope)
        return this.active ? tools.filter(tool => this.allowed.has(tool.name)) : tools
      },
    }
    try {
      this.disposeRoot = agent.ctx.tools.setRoot(root)
    } catch (error) {
      throw new Error(
        `Session ${agent.id}: failed to install ${role} fixed tool whitelist root: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  get enabled(): boolean {
    return this.active && !this.disposed
  }

  enable(): void {
    if (this.disposed) throw new Error(
      `Session ${this.agent.id}: cannot enable a disposed ${this.role} tool whitelist root`,
    )
    this.active = true
  }

  disable(): void {
    if (this.disposed) return
    this.active = false
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.active = false
    this.disposeRoot()
  }
}

/** Install the fixed coordinator root in the Agent's own scope. */
export function installCoordinatorToolFilter(agent: Agent, role: CoordinatorRole): CoordinatorToolFilter {
  return new CoordinatorToolFilter(agent, role)
}

/** Verify that the Agent reports exactly its fixed coordinator allowlist in order. */
export function assertCoordinatorToolFilter(agent: Agent, role: CoordinatorRole): void {
  const expected = ALLOWED_NAMES[role]
  const visible = agent.ctx.tools.getAll(agent).map(tool => tool.name)
  const visibleSet = new Set(visible)
  const allowedSet = ALLOWED_SETS[role]
  const missing = expected.filter(name => !visibleSet.has(name))
  const unexpected = [...visibleSet].filter(name => !allowedSet.has(name))
  const wrongOrder = missing.length === 0 && unexpected.length === 0
    && (visible.length !== expected.length
      || visible.some((name, index) => name !== expected[index]))
  if (missing.length > 0 || unexpected.length > 0 || visible.length !== visibleSet.size || wrongOrder) {
    const details = [
      ...missing.length > 0 ? [`missing ${missing.join(', ')}`] : [],
      ...unexpected.length > 0 ? [`unexpected ${unexpected.join(', ')}`] : [],
      ...visible.length !== visibleSet.size ? ['duplicate tool names'] : [],
      ...wrongOrder ? [`unexpected order ${visible.join(', ')}`] : [],
    ].join('; ')
    throw new Error(`Session ${agent.id}: ${role} tool whitelist is invalid: ${details}`)
  }
}
