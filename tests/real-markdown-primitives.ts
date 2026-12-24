import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'
import * as ReactJSX from 'react/jsx-runtime'

type Loading = { id: string; chunk?: string; deps?: string[]; factory: (require: (name: string) => unknown) => Record<string, unknown> }

/**
 * Small Node/SSR loader for the real installed browser bundle. It executes only
 * the host's packaged factories (`react`, `react-dom`, the store stub, and the
 * bundle's own chunks); no Markdown parsing or rendering is reimplemented here.
 */
export function loadRealPrimitives(): Record<string, unknown> {
  const browserWindow = globalThis as unknown as { window: Record<string, unknown> | undefined; document: unknown }
  const previousWindow = browserWindow.window
  const previousDocument = browserWindow.document
  const registrations: Loading[] = []
  const loader = {
    load(registration: Loading) { registrations.push(registration) },
    register() {},
  }
  browserWindow.window = {
    __ModuleLoader__: loader,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  browserWindow.document = {
    documentElement: {},
    addEventListener() {},
    removeEventListener() {},
    querySelector: () => null,
    createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
    head: { appendChild() {} },
    body: { appendChild() {} },
  }
  try {
    const file = join(process.cwd(), 'node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/client.js')
    new Function(readFileSync(file, 'utf8'))()
    const cache = new Map<string, unknown>()
    let entry: Record<string, unknown> | undefined
    const requireModule = (name: string): unknown => {
      if (name === 'react') return React
      if (name === 'react/jsx-runtime') return ReactJSX
      if (name === 'react-dom') return {}
      if (name === '@deepseek-ai/dsh-client-store') {
        return { createSnapshotStore: () => ({ getSnapshot: () => null, set() {}, subscribe: () => () => {} }) }
      }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        if (entry === undefined) entry = loadEntry(requireModule)
        return entry
      }
      if (name.startsWith('./')) {
        const chunk = name.slice(2)
        const existing = cache.get(chunk)
        if (existing !== undefined) return existing
        const registration = registrations.find(candidate => candidate.chunk === chunk)
        if (registration === undefined) throw new Error(`primitives test loader missing chunk ${chunk}`)
        const exports = registration.factory(requireModule)
        cache.set(chunk, exports)
        return exports
      }
      throw new Error(`primitives test loader missing external ${name}`)
    }
    const loadEntry = (req: (name: string) => unknown): Record<string, unknown> => {
      const registration = registrations.find(candidate => candidate.id === '@deepseek-ai/dsh-client-ui-primitives' && candidate.deps !== undefined)
      if (registration === undefined) throw new Error('primitives test loader missing entry')
      return registration.factory(req)
    }
    entry = loadEntry(requireModule)
    return entry ?? {}
  } finally {
    browserWindow.window = previousWindow
    browserWindow.document = previousDocument
  }
}
