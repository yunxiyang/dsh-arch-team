import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function manifestVersion(): string {
  try {
    const manifest = require('@deepseek-ai/dsh-agent/package.json') as { version?: unknown }
    if (typeof manifest.version === 'string' && manifest.version !== '') return manifest.version
  } catch (error) {
    throw new Error('arch-team: cannot read the installed DSH agent version', { cause: error })
  }
  throw new Error('arch-team: the installed DSH agent manifest has no version')
}

function majorMinor(version: string): { major: number; minor: number } {
  const match = /^(\d+)\.(\d+)(?:[.-]|$)/u.exec(version)
  if (match === null) throw new Error(`arch-team: DSH version "${version}" is not a supported semver value`)
  return { major: Number(match[1]), minor: Number(match[2]) }
}

/** Whether the running DSH exposes native model selection to every team member. */
export function usesNativeTeamModelSelection(version = manifestVersion()): boolean {
  const parsed = majorMinor(version)
  return parsed.major > 0 || parsed.minor >= 3
}
