import { expect, it } from 'vitest'
import { validateToolsManifest } from '../src/environment-tools.js'

it('accepts core and extended tools sets but rejects partial or foreign coverage', () => {
  const targets = ['linux-x86_64', 'windows-x86_64', 'macos-arm64', 'linux-arm64', 'windows-arm64']
  const validate = (names: string[]) => validateToolsManifest({
    format: 'dinkster.tools/1', repository: 'Kosinkadink/Dinkster', commit: 'a'.repeat(40),
    version: '1.0.0', builtAt: '2026-01-01T00:00:00Z', label: '2026-01-01-1.0.0',
    artifacts: names.map((name) => ({ name: `dinkster-tools-${name}.zip`, size: 1, sha256: 'a'.repeat(64) })),
  }, 'b'.repeat(64), undefined)
  expect(validate(targets.slice(0, 3))).toHaveLength(3)
  expect(validate(targets)).toHaveLength(5)
  for (const omitted of targets) expect(() => validate(targets.filter((name) => name !== omitted))).toThrow('manifest artifacts')
  expect(() => validate([...targets.slice(0, 4), 'macos-x86_64'])).toThrow('manifest artifacts')
  expect(() => validate([...targets, targets[0]!])).toThrow('manifest artifacts')
})
