import { describe, expect, it } from 'vitest'
import { usesNativeTeamModelSelection } from '../src/runtime-version.ts'

describe('DSH model selection boundary', () => {
  it.each([
    ['0.2.2-rc.1', false],
    ['0.2.9', false],
    ['0.3.0-rc.1', true],
    ['0.3.0', true],
    ['0.4.0', true],
    ['1.0.0', true],
  ])('maps %s to native=%s', (version, expected) => {
    expect(usesNativeTeamModelSelection(version)).toBe(expected)
  })

  it('rejects an invalid version instead of guessing a model mode', () => {
    expect(() => usesNativeTeamModelSelection('not-a-version')).toThrow(/not a supported semver/)
  })
})
