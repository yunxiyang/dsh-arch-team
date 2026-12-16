import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { Interactions } from '../src/interactions.ts'

function fixture(input: { taskBalance?: number; questionBalance?: number } = {}) {
  const agent = { id: SessionId('commander-session') }
  const sendMessage = vi.fn(async (..._args: unknown[]) => 'message-id')
  const ctx = {
    on: vi.fn(() => () => undefined),
    subagents: { sendMessage },
  }
  const store = { read: vi.fn(() => null) }
  const ledger = {
    balance: vi.fn((_root: unknown, node: string, peer: string, channel: string) => {
      if (node === 'executor' && peer === 'commander' && channel === 'task') {
        return input.taskBalance ?? 1
      }
      if (node === 'commander' && peer === 'executor' && channel === 'question') {
        return input.questionBalance ?? 0
      }
      return 0
    }),
    record: vi.fn(async () => {
      throw new Error('member_supplement must not change the ledger')
    }),
  }
  const team = {
    rootId: SessionId('root-session'),
    role: 'commander',
    root: { activeTask: true },
    members: {
      executor: { childId: 'executor-session', messageId: 'ready' },
    },
  }
  const teams = { contextOf: vi.fn(async () => team) }
  const interactions = new Interactions(
    ctx as never,
    store as never,
    teams as never,
    ledger as never,
    async () => undefined,
  )
  const exec = { agent, signal: new AbortController().signal }
  return { interactions, exec, sendMessage, ledger }
}

describe('member supplement', () => {
  it('delivers a supplement into the existing task without changing the ledger', async () => {
    const { interactions, exec, sendMessage, ledger } = fixture()

    await expect(interactions.supplementMember(exec as never, {
      target: 'executor',
      content: '  补充边界  ',
    })).resolves.toEqual({ accepted: true })

    expect(sendMessage).toHaveBeenCalledTimes(1)
    const [, target, content, options] = sendMessage.mock.calls[0]!
    expect(target).toBe('executor-session')
    expect(content).toEqual([{ type: 'text', text: 'Team supplement\n\n补充边界' }])
    expect(options).toEqual({ signal: exec.signal })
    expect(ledger.record).not.toHaveBeenCalled()
  })

  it('rejects a member without an open task', async () => {
    const { interactions, exec, sendMessage } = fixture({ taskBalance: 0 })

    await expect(interactions.supplementMember(exec as never, {
      target: 'executor',
      content: '补充边界',
    })).rejects.toMatchObject({ code: 'ARCH_LEDGER_NO_DEBT' })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('rejects a member waiting for member_reply', async () => {
    const { interactions, exec, sendMessage } = fixture({ questionBalance: 1 })

    await expect(interactions.supplementMember(exec as never, {
      target: 'executor',
      content: '补充边界',
    })).rejects.toMatchObject({ code: 'ARCH_QUESTION_OPEN' })
    expect(sendMessage).not.toHaveBeenCalled()
  })
})
