import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader, { type EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets, { type PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import Team from '@deepseek-ai/dsh-agent-team'
import { createUserMessage, LlmAdapter, ReasoningEffortId, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryMediaPool, MemoryStorageBackend } from '../../deepseek-harness/packages/storage/storage-domain/tests/helpers/memory-backend.ts'
import * as ArchTeam from '../src/index.ts'
import { presetId } from '../src/roles.ts'
import { memberRoles, snapshotSchema } from '../src/state/schema.ts'

class ExactSessionQuery extends SessionQueryEngine {
  override async searchSessions(): Promise<never> { throw new Error('unexpected session search') }
  override async searchEvents(): Promise<never> { throw new Error('unexpected event search') }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function useTool(name: string, id: string, args: object): StreamChunk[] {
  const callId = ToolCallId(id)
  const encoded = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: encoded },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: encoded } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

class TestModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  respond: (options: GenerateOptions) => StreamChunk[] | Promise<StreamChunk[]> = () => textResponse('Hello.')

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model, reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'off' }] } }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield* await this.respond(options)
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  const errors: unknown[] = []
  for (const dispose of cleanup.splice(0).reverse()) {
    try { await dispose() } catch (error) { errors.push(error) }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'could not dispose arch-team host fixture')
})

const webBundle = new URL('../../deepseek-harness/packages/bundle/web-app/', import.meta.url)

async function mountBundledPresets(ctx: Context, root: string) {
  const baseBundle = new URL('../base/', webBundle)
  const webRequire = createRequire(new URL('package.json', webBundle))
  const baseRequire = createRequire(new URL('package.json', baseBundle))
  const { loadOverlayPatches } = await import(pathToFileURL(webRequire.resolve('@deepseek-ai/dsh-app-boot')).href)
  const readRows = (file: URL) => (loadOverlayPatches('arch-team test', fileURLToPath(file)) as { insert?: EntryOptions[] }[])
    .flatMap(patch => patch.insert ?? [])
  const bindRows = (rows: EntryOptions[], resolve: NodeRequire) => Promise.all(rows.map(async row => {
    // Keep preset and host modules in Vitest's module graph so they share scope keys.
    ctx.loader.builtins[row.name] = await import(resolve.resolve(row.name))
    return { ...row, name: `cordis:${row.name}` }
  }))
  const hostIds = new Set([
    'jobs', 'subprocess', 'sandbox', 'sandbox-policy', 'bash-sandbox', 'pwsh-sandbox', 'shell-env', 'skill', 'tool-working-directory',
  ])
  const hostRows = await bindRows(readRows(new URL('cordis.patch.yml', baseBundle)).filter(row => hostIds.has(row.id)), baseRequire)

  const skillsDir = join(root, 'skills')
  const fixtureSkill = join(skillsDir, 'report-format')
  await mkdir(fixtureSkill, { recursive: true })
  await writeFile(join(fixtureSkill, 'SKILL.md'), '---\nname: report-format\ndescription: Format a short report.\n---\nUse a short format.\n')
  const declaredPresets = readRows(new URL('../cordis.patch.yml', import.meta.url))
    .filter(row => row.name === '@deepseek-ai/dsh-agent-preset')
  const configuredPresets = await Promise.all(declaredPresets.map(async row => {
    const config = row.config as PresetDefinition
    const plugins = (config.plugins as EntryOptions[]).map(plugin => plugin.id === 'skill-filesystem'
      ? { ...plugin, config: { includeDefaultRoots: false, customSkillDirs: [skillsDir], watch: false } }
      : plugin)
    return { ...row, config: { ...config, plugins: await bindRows(plugins, webRequire) } }
  }))
  const presetRows = await bindRows(configuredPresets, webRequire)
  await ctx.loader.root.update([...hostRows, ...presetRows])
  await ctx.loader.await()
}

async function boot(root: string, { bundledPresets = false } = {}) {
  const model = new TestModel()
  const pool = new MemoryMediaPool()
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.plugin(Loader, bundledPresets ? { baseUrl: webBundle.href } : {})
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  const unmountStorageDomain = ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  cleanup.push(async () => {
    await storageDomain.closeAll()
    unmountStorageDomain()
  })
  await ctx.plugin(JsonlPersistence, { root, compression: 'none' })
  await ctx.plugin(ExactSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(Subagents)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Team)
  await ctx.plugin(AgentPresets, { default: presetId('architect') })
  if (bundledPresets) await mountBundledPresets(ctx, root)
  else await ctx.plugin({
    inject: ['agentPresets'],
    async * apply(child: Context) {
      for (const role of ['architect', ...memberRoles] as const) {
        yield await child.agentPresets.register({ id: presetId(role), plugins: [] })
      }
    },
  })
  ctx.llm.registerAdapter(['test'], model)
  await ctx.plugin(ArchTeam, {})
  return { ctx, model, pool }
}

it('initializes all bundled member presets without a model request on their ready input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arch-team-tools-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const { ctx, model, pool } = await boot(root, { bundledPresets: true })
  const errors: unknown[] = []
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  const createdTools = new Map<string, string[]>()
  ctx.on('agent/created', ({ agent }) => {
    createdTools.set(agent.id, ctx.tools.definitions(agent).map(tool => tool.name).sort())
  })
  const id = SessionId('tools-architect')
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: root, agentPreset: presetId('architect') },
    agentOptions: { provider: 'test', model: 'test' },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, presetId('architect')) } })
  cleanup.push(() => handle.dispose())
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] }))
  await handle.agent.whenIdle()
  expect(errors).toEqual([])
  expect(storedState(pool, id)).toMatchObject({ team: { state: 'ready' } })
  expect(model.requests).toHaveLength(1)
  expect(handle.agent.session.snapshotEvents()).toContainEqual(expect.objectContaining({
    type: 'assistant/message',
    data: expect.objectContaining({ message: expect.objectContaining({ content: [{ type: 'text', text: 'Hello.' }] }) }),
  }))
  const general = ['read', 'write', 'edit', 'glob', 'grep', 'skill', 'working_directory', process.platform === 'win32' ? 'pwsh' : 'bash']
  expect(createdTools.get(id)).toEqual(expect.arrayContaining(['team_handoff', 'team_status']))
  expect(createdTools.get(id)?.filter(name => general.includes(name))).toEqual([])
  const children = await ctx.subagents.listDescendants(id)
  expect(children.map(member => member.path)).toEqual(memberRoles)
  for (const member of children) {
    const names = createdTools.get(member.id)
    if (member.path === 'commander') {
      expect(names).toEqual(expect.arrayContaining(['delegate', 'team_status']))
      expect(names?.filter(name => general.includes(name))).toEqual([])
    } else {
      expect(names).toEqual(expect.arrayContaining([...general, 'member_report', 'team_status']))
    }
    using observation = await ctx.sessionQuery.observeSession(member.id)
    expect(observation.events.some(event => event.type === 'request/header')).toBe(false)
  }
}, 20_000)


function storedState(pool: MemoryMediaPool, id: SessionId) {
  return pool.media.get('arch_team')?.tables.get('sessions')?.get(id)
}

it('initializes four fixed Session IDs before the first model request and reuses them on resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arch-team-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const { ctx, model, pool } = await boot(root)
  const setup = async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, presetId('architect')) }
  const id = SessionId('test-architect')
  const errors: unknown[] = []
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: root, agentPreset: presetId('architect') },
    agentOptions: { provider: 'test', model: 'test' }, setup })
  const { agent } = handle
  expect(await ctx.subagents.listDescendants(id)).toEqual([])
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello' }] }))
  await agent.whenIdle()
  expect(errors).toEqual([])
  const userTexts = model.requests.map(request => request.messages.flatMap(message =>
    message.role === 'user' ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []))
  expect(userTexts).toEqual([expect.arrayContaining(['Hello'])])
  const stored = pool.media.get('arch_team')?.tables.get('sessions')?.get(id)
  const snapshot = stored === undefined ? null : snapshotSchema.parse(stored)
  expect(snapshot).toMatchObject({ role: 'architect', team: { state: 'ready' } })
  const children = await ctx.subagents.listDescendants(id)
  expect(children).toHaveLength(4)
  expect(children.map(row => row.kind === 'child' && row.mode === 'continuable' && row.name)).toEqual(memberRoles)
  await handle.dispose()
  const resumed = await ctx.agents.resume({ resumeSessionId: id, agentOptions: { provider: 'test', model: 'test' }, setup })
  resumed.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] }))
  await resumed.agent.whenIdle()
  expect(errors).toEqual([])
  expect(model.requests).toHaveLength(2)
  expect((await ctx.subagents.listDescendants(id)).map(row => row.id)).toEqual(children.map(row => row.id))
  await resumed.dispose()
}, 20_000)

it('delivers a member question to a waiting commander and returns the answer in the original tool call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arch-team-flow-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const { ctx, model, pool } = await boot(root, { bundledPresets: true })
  const errors: unknown[] = []
  const failedCalls: unknown[] = []
  const waitRegistered = Promise.withResolvers<void>()
  ctx.on('agent/error', ({ error }) => { errors.push(error) })
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'tool/result' && event.data.message.isError) failedCalls.push(event.data)
    if (event.type === 'tool/result' && event.data.message.toolCallId === 'wait-member') waitRegistered.resolve()
  })
  const agentId = SessionId('flow-architect')
  const { agent, dispose } = await ctx.agents.create({
    sessionId: agentId, meta: { cwd: root, agentPreset: presetId('architect') },
    agentOptions: { provider: 'test', model: 'test' },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, presetId('architect')) },
  })
  let workId = ''
  let delegationId = ''
  let questionId = ''
  const actions = new Set<string>()
  model.respond = async request => {
    const user = request.messages.flatMap(message => message.role === 'user' ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])
    const incoming = (kind: string) => user.map(text => new RegExp(`^Team ${kind} \\(([^\\n]+)\\)\\nworkId: ([^\\n]+)`).exec(text)).find(match => match !== null)
    const result = (id: string) => {
      const entry = request.messages.find(message => message.role === 'tool' && message.toolCallId === id)
      const first = entry?.content[0]
      if (first?.type === 'text' && entry?.role === 'tool' && !entry.isError) return JSON.parse(first.text)
      return undefined
    }
    const first = (id: string) => { if (actions.has(id)) return false; actions.add(id); return true }

    if (user.includes('Coordinate a test') && first('start')) return useTool('team_handoff', 'start', { kind: 'work', content: 'Prepare notes' })
    const started = result('start')
    if (started && first('wait-report')) return useTool('wait_for', 'wait-report', { ...started, until: 'handoff' })
    if (incoming('report') && first('finish')) return useTool('team_finish', 'finish', { workId })
    if (result('finish')) return textResponse('Team notes ready.')

    const work = incoming('work')
    if (work && first('delegate')) {
      workId = work[2]!
      return useTool('delegate', 'delegate', { workId, target: 'explorer', delivery: 'document', work: 'Write notes' })
    }
    const dispatched = result('delegate')
    if (dispatched && first('wait-member')) {
      delegationId = dispatched.interactionId
      return useTool('wait_for', 'wait-member', { ...dispatched, until: 'member_outcome' })
    }
    const question = incoming('question')
    if (question && first('answer-member')) {
      questionId = question[1]!
      return useTool('member_reply', 'answer-member', { interactionId: questionId, content: 'Use a short format.' })
    }
    if (incoming('result') && first('report')) return useTool('team_handoff', 'report', { kind: 'report', workId, content: 'Notes complete.' })

    const delegation = incoming('delegate')
    if (delegation && first('question')) {
      await waitRegistered.promise
      return useTool('member_report', 'question', { kind: 'question', interactionId: delegation[1], content: 'What format?' })
    }
    const answer = result('question')
    if (answer && first('member-result')) {
      expect(answer).toEqual({ questionInteractionId: questionId, content: 'Use a short format.' })
      return useTool('member_report', 'member-result', { kind: 'result', interactionId: delegationId, content: 'Short notes.' })
    }
    return textResponse('Standing by.')
  }
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Coordinate a test' }] }))
  await vi.waitFor(() => {
    expect(errors).toEqual([])
    expect(failedCalls).toEqual([])
    expect(agent.session.snapshotEvents().some(event => event.type === 'tool/result'
      && event.data.message.toolCallId === 'finish')).toBe(true)
  }, { timeout: 8_000 })
  const members = await ctx.subagents.listDescendants(agentId)
  const explorer = members.find(member => member.path === 'explorer')!
  await vi.waitFor(async () => {
    using observation = await ctx.sessionQuery.observeSession(explorer.id)
    expect(observation.events.some(event => event.type === 'tool/result' && event.data.message.toolCallId === 'member-result')).toBe(true)
  }, { timeout: 2_000 })
  using observation = await ctx.sessionQuery.observeSession(explorer.id)
  const firstRequest = observation.events.find(event => event.type === 'request/header')
  expect(firstRequest?.data.header.tools?.map(tool => tool.name)).toEqual(
    expect.arrayContaining(['read', 'grep', 'skill', 'member_report']),
  )
  const catalog = observation.events.find(event => event.type === 'user/message' && String(event.data.source.kind) === 'skill-catalog')
  expect(catalog).toMatchObject({ data: { source: { entries: [{ name: 'report-format', description: 'Format a short report.' }] } } })
  expect(catalog!.seq).toBeLessThan(firstRequest!.seq)
  const toolResults = observation.events.flatMap(event => event.type === 'tool/result' ? [event.data] : [])
  const answer = toolResults.find(event => event.message.toolCallId === 'question')
  expect(answer).toMatchObject({ message: { isError: false } })
  expect(toolResults.find(event => event.message.toolCallId === 'member-result')?.turn).toBe(answer?.turn)
  await dispose()
}, 20_000)

it('keeps a user question pending through unrelated input and records its specific reply', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arch-team-user-'))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const { ctx, model, pool } = await boot(root)
  const handle = await ctx.agents.create({
    sessionId: SessionId('user-architect'), meta: { cwd: root, agentPreset: presetId('architect') },
    agentOptions: { provider: 'test', model: 'test' }, setup: async agentCtx => {
      await ctx.agentPresets.mount(agentCtx, presetId('architect'))
    },
  })
  const { agent } = handle
  let requestId: string | undefined
  model.respond = request => {
    const last = request.messages.findLast(message => message.role === 'user'
      && message.content.some(block => block.type === 'text' && ['Plan a report', 'What day is it?', 'Use CSV'].includes(block.text)))
    const text = last?.content[0]
    if (text?.type !== 'text') throw new Error('Unexpected test input')
    if (text.text === 'Plan a report') return useTool('wait_for_user', 'ask-format', { question: 'What output format?' })
    if (text.text === 'Use CSV' && !request.messages.some(message => message.role === 'tool' && message.toolCallId === 'record-format')) {
      return useTool('record_user_reply', 'record-format', { requestId, answer: 'CSV' })
    }
    return textResponse('Acknowledged.')
  }
  async function send(text: string) {
    const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
    agent.followup(message)
    await agent.whenIdle()
    return message.id
  }
  function request() {
    const stored = storedState(pool, agent.id)
    const state = stored === undefined ? null : snapshotSchema.parse(stored)
    if (state?.role !== 'architect' || state.userRequests?.length !== 1) throw new Error('Missing user request')
    return { request: state.userRequests[0]!, listeners: state.listeners ?? [] }
  }
  await send('Plan a report')
  requestId = request().request.requestId
  expect(request()).toMatchObject({
    request: { question: 'What output format?' },
    listeners: [{ until: 'user_request', status: 'active' }],
  })
  expect(model.requests).toHaveLength(1)
  await send('What day is it?')
  expect(request().request.answer).toBeUndefined()
  expect(request().listeners).toMatchObject([{ status: 'active' }])
  const userMessageId = await send('Use CSV')
  expect(request().request).toMatchObject({ requestId, userMessageId, answer: 'CSV' })
  expect(request().listeners).toMatchObject([{ status: 'triggered', consumedAt: expect.any(Number) }])
  await handle.dispose()
}, 15_000)
