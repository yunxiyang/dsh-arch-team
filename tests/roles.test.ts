import { expect, it } from 'vitest'
import { permitsWrite, type Role } from '../src/roles.ts'

const root = '/workspace/project'

it.each<{ role: Role; file: string; allowed: boolean }>([
  { role: 'architect', file: 'README.md', allowed: false },
  { role: 'commander', file: 'README.md', allowed: false },
  { role: 'explorer', file: 'docs/design.md', allowed: true },
  { role: 'explorer', file: 'src/index.ts', allowed: false },
  { role: 'executor', file: 'src/index.ts', allowed: true },
  { role: 'executor', file: 'tests/unit/example.test.ts', allowed: true },
  { role: 'executor', file: 'tests/functional/example.test.ts', allowed: false },
  { role: 'executor', file: 'docs/design.md', allowed: false },
  { role: 'reviewer', file: 'tests/example.e2e.ts', allowed: true },
  { role: 'reviewer', file: 'tests/unit/example.test.ts', allowed: false },
  { role: 'reviewer', file: 'src/index.ts', allowed: false },
  { role: 'explorer', file: '../unrelated.md', allowed: false },
])('$role write intent for $file is $allowed', ({ role, file, allowed }) => {
  expect(permitsWrite(role, root, `${root}/${file}`)).toBe(allowed)
})

