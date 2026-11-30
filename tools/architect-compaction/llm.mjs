import { readFileSync } from 'node:fs'
import { renderTranscript, sourceMap } from './session-log.mjs'

const SUMMARY_PROMPT = `你是架构师上下文的第一阶段压缩器。

输入是一段高密度工作记录。你只负责理解这一段并提炼候选记忆；你不掌握历史，也不负责判断候选记忆是否与历史重复、冲突或应该放在哪个最终位置。后续合并阶段会完成这些判断。

假设架构师看不到原始记录，只能阅读你提炼的候选记忆继续指挥工作。你要保留让他理解当前目标、关键决定、系统状态、工作阶段和下一步所必需的信息。

信息来源：

真实用户输入是最高优先级，即 role=user 且 source=user。用户表达的目标、决定、纠正、授权、权限边界、偏好、业务规则、任务范围和明确要求的下一步，都需要形成候选记忆。用户输入即使仍处于讨论阶段，只要形成了方向、判断或约束，也要保留。

助手消息、团队消息、监督者消息、子代理完成通知和工具结果属于工作过程。它们用于理解执行结果和当前状态；只有当其中产生了新的确定结论、阶段结果、阻塞或下一步时，才形成候选记忆。

用户表达可能带有反讽、责骂、抱怨、发泄或强烈情绪。处理这类内容时，先忽略情绪语气，提取用户真正表达的事实、判断、纠正、要求、阻塞或当前状态，再将其改写成中性、肯定、可继续工作的结论。候选记忆记录提炼后的事实和意图，不记录用户当时的情绪、脏话、讽刺表达或责骂原文。含义无法确定的纯情绪释放不形成候选记忆。

例如：
“这破东西又卡住了”提炼为当前存在阻塞，需要继续排查。
“你可真会改，越改越坏”提炼为用户认为最近改动引入了回归，需要修正。
“烦死了，先停一下”提炼为用户要求暂停当前工作。
只有“操”“服了”这类没有具体指向的内容不形成候选记忆。

提炼方式：

按目标、决定、架构问题、职责边界、工作阶段和关键结果组织内容。把围绕同一主题的多轮消息理解成一个整体，不逐条复述原始事件，也不预设候选记忆数量。

候选记忆应该处于架构师需要的抽象层级。保留目标和决定、架构关系和职责边界、当前阶段、重要结果、阻塞点和下一步。具体文件位置、行号、命令、退出码、字节数、哈希、用例数量和实现取证属于执行细节，通常不进入候选记忆。只有当用户明确把这些内容作为交付要求或架构约束时，才保留。

每条候选记忆是一条独立的中文短句，表达一个完整主题。句子使用肯定语气直接陈述内容。原始记录中的禁止、否定、失败或错误经历，先提炼成当前成立的正向状态；无法稳定提炼的直接省略。

本段内的过程性变化不写成流水账。直接记录本段得出的阶段结果、当前方向和仍需执行的事项，交给合并阶段与历史统一裁决。

省略自我推理、重复确认、工具调用过程、无结论的权衡、仅为证明结论的临时统计，以及没有形成目标、决定、状态或下一步的讨论。

不推测，不补写，不提出新建议。输出按本段主题内容的时间顺序排列。

只输出 JSON，不要 Markdown 代码块，不要解释：
{"facts":[{"text":"一条候选记忆","sources":["E0001","E0002"]}]}`

const MERGE_PROMPT = `你是架构师记忆合并器。输入包含：
- HISTORY：已经存在的当前记忆，每条带 H 编号。
- NEW：刚刚从一段会话中提炼出的新状态，每条带 N 编号。

任务：
逐条处理每一条 NEW，并与 HISTORY 中表达同一事项的条目比较，输出当前应该成立的状态。

动作定义：
- add：HISTORY 中没有对应事项，新增 NEW。
- merge：NEW 与 HISTORY 表达同一事项且内容相容，合并成一条更完整、更高层的状态。
- replace：NEW 与 HISTORY 表达同一事项并且冲突，保留较晚的 NEW 状态，旧状态被取代。

规则：
- 每条 NEW 必须且只能输出一次结果。
- HISTORY 中仍然有效且没有被取代的条目继续保留。
- text 是一条完整的中文短句，只表达一个当前状态。
- text 使用肯定语气。
- 只依据 HISTORY 和 NEW 的内容，不推测，不补写，不扩展。
- 合并时提高抽象层级，不罗列过程细节。

输出 JSON，不要 Markdown 代码块，不要解释：
{"results":[{"new":"N0001","action":"add","history":[],"text":"当前状态"}]}`

export function readCredential(path, ref) {
  const text = readFileSync(path, 'utf8')
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = text.match(new RegExp(`^\\s*${escaped}\\s*:\\s*(.+?)\\s*$`, 'm'))
  if (!match) throw new Error(`credential ${ref} is missing from ${path}`)
  let value = match[1].trim()
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1)
  }
  if (value === '') throw new Error(`credential ${ref} is empty`)
  return value
}

function endpointOf(baseURL) {
  const base = baseURL.replace(/\/+$/u, '')
  return new URL(base).pathname.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
}

function parseSse(text) {
  let output = ''
  let usage
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const data = JSON.parse(line.slice(6))
    if (data.type === 'content_block_delta' && data.delta?.type === 'text_delta') {
      output += data.delta.text
    }
    if (data.type === 'message_delta' && data.usage) usage = data.usage
    if (data.type === 'error') throw new Error(data.error?.message ?? 'LLM stream returned an error')
  }
  return { output, usage }
}

function parseJsonObject(raw, subject) {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error(`${subject} contains no JSON object`)
  const candidate = raw.slice(start, end + 1)
  try {
    return JSON.parse(candidate)
  } catch (error) {
    let repaired = ''
    let inString = false
    let escaped = false
    for (const character of candidate) {
      if (inString && character === '\n') {
        repaired += '\\n'
        continue
      }
      if (inString && character === '\r') {
        repaired += '\\r'
        continue
      }
      if (inString && character === '\t') {
        repaired += '\\t'
        continue
      }
      repaired += character
      if (!inString) {
        if (character === '"') inString = true
        continue
      }
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        inString = false
      }
    }
    try {
      return JSON.parse(repaired)
    } catch {
      throw error
    }
  }
}

function parseSummaryFacts(raw) {
  const parsed = parseJsonObject(raw, 'compaction response')
  if (!Array.isArray(parsed.facts)) throw new Error('compaction response has no facts array')
  const facts = []
  for (const fact of parsed.facts) {
    const text = typeof fact?.text === 'string' ? fact.text : fact?.statement
    const sources = Array.isArray(fact?.sources)
      ? fact.sources
      : typeof fact?.source === 'string' ? [fact.source] : undefined
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error('compaction fact has no text')
    }
    if (!Array.isArray(sources) || sources.length === 0
      || sources.some(source => typeof source !== 'string' || !/^E\d{4}$/.test(source))) {
      throw new Error('compaction fact has invalid sources')
    }
    facts.push({
      statement: text.trim(),
      sources: [...new Set(sources)],
    })
  }
  return facts
}

export function parseSummaryOutput(raw) {
  return parseSummaryFacts(raw)
}

function parseMergeResults(raw) {
  const parsed = parseJsonObject(raw, 'merge response')
  if (!Array.isArray(parsed.results)) throw new Error('merge response has no results array')
  const results = []
  for (const result of parsed.results) {
    if (typeof result?.new !== 'string' || !/^N\d{4}$/.test(result.new)) {
      throw new Error('merge result has invalid new reference')
    }
    if (!['add', 'merge', 'replace'].includes(result.action)) {
      throw new Error(`merge result ${result.new} has invalid action`)
    }
    if (!Array.isArray(result.history)
      || result.history.some(ref => typeof ref !== 'string' || !/^[HN]\d{4}$/.test(ref))) {
      throw new Error(`merge result ${result.new} has invalid history references`)
    }
    if (typeof result.text !== 'string' || result.text.trim() === '') {
      throw new Error(`merge result ${result.new} has no text`)
    }
    const action = result.action === 'add' && result.history.length > 0
      ? 'merge'
      : result.action !== 'add' && result.history.length === 0
        ? 'add'
        : result.action
    results.push({
      newRef: result.new,
      action,
      history: [...new Set(result.history)],
      text: result.text.trim(),
    })
  }
  return results
}

export function createLlmClient(options) {
  const endpoint = endpointOf(options.baseURL)
  return {
    async summarize(segment, signal) {
      const sources = sourceMap(segment)
      const parsed = await this.request(buildSummaryPrompt(segment), signal)
      let facts
      try {
        facts = parseSummaryFacts(parsed.output)
      } catch (error) {
        if (error instanceof Error) error.rawOutput = parsed.output
        throw error
      }
      for (const fact of facts) {
        for (const source of fact.sources) {
          if (!sources.has(source)) throw new Error(`compaction fact source ${source} is outside the segment`)
        }
      }
      facts.sort((left, right) => latestSource(left.sources, sources).seq - latestSource(right.sources, sources).seq)
      return {
        facts,
        rawOutput: parsed.output,
        usage: parsed.usage,
      }
    },
    async merge(history, facts, signal) {
      const historyRows = history.map((fact, index) => ({
        ref: `H${String(index + 1).padStart(4, '0')}`,
        ...fact,
      }))
      const newRows = facts.map((fact, index) => ({
        ref: `N${String(index + 1).padStart(4, '0')}`,
        ...fact,
      }))
      const parsed = await this.request(buildMergePrompt(historyRows, newRows), signal)
      let results
      try {
        results = parseMergeResults(parsed.output)
      } catch (error) {
        if (error instanceof Error) error.rawOutput = parsed.output
        throw error
      }
      const historyRefs = new Set(historyRows.map(row => row.ref))
      const newRefs = new Set(newRows.map(row => row.ref))
      const seen = new Set()
      for (const result of results) {
        if (!newRefs.has(result.newRef)) throw new Error(`merge result references unknown new item ${result.newRef}`)
        if (seen.has(result.newRef)) throw new Error(`merge result repeats new item ${result.newRef}`)
        seen.add(result.newRef)
        const newIndex = Number(result.newRef.slice(1))
        for (const ref of result.history) {
          if (historyRefs.has(ref)) continue
          if (/^N\d{4}$/.test(ref) && Number(ref.slice(1)) < newIndex && newRefs.has(ref)) continue
          throw new Error(`merge result ${result.newRef} references unknown history ${ref}`)
        }
      }
      for (const ref of newRefs) {
        if (!seen.has(ref)) throw new Error(`merge result is missing new item ${ref}`)
      }
      return {
        results: results.map(result => ({
          ...result,
          fact: newRows.find(row => row.ref === result.newRef),
          history: result.history.map(ref => ref.startsWith('H')
            ? historyRows.find(row => row.ref === ref)
            : { ...newRows.find(row => row.ref === ref), ref }),
        })),
        rawOutput: parsed.output,
        usage: parsed.usage,
      }
    },
    async request(prompt, signal) {
      const response = await fetch(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-api-key': options.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: options.model,
          stream: true,
          max_tokens: options.maxTokens,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          thinking: { type: 'disabled' },
        }),
      })
      if (!response.ok) {
        const text = await response.text()
        throw new Error(`compaction LLM HTTP ${response.status}: ${text}`)
      }
      return parseSse(await response.text())
    },
  }
}

export function buildSummaryPrompt(segment) {
  return `${SUMMARY_PROMPT}\n\n会话分段开始。\n\n${renderTranscript(segment)}`
}

function buildMergePrompt(history, facts) {
  const historyText = history.length === 0
    ? '(empty)'
    : history.map(row => `[${row.ref}] ${row.statement}\n来源: ${row.sourceRef || '(none)'}`).join('\n\n')
  const newText = facts.map(row => [
    `[${row.ref}] ${row.statement}`,
    `来源: ${row.sources.join(',')}`,
  ].join('\n')).join('\n\n')
  return [
    MERGE_PROMPT,
    '',
    'HISTORY:',
    historyText,
    '',
    'NEW:',
    newText,
  ].join('\n')
}

function latestSource(refs, sources) {
  return refs.map(ref => sources.get(ref)).reduce((latest, source) => source.seq > latest.seq ? source : latest)
}
