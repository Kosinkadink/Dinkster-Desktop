import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { verifyMacApp } from '../../desktop/src/mac-update.ts'

assert.equal(
  process.platform,
  'darwin',
  'Run native trust checks on macOS 14 or later',
)
// Plain Node cannot reproduce Electron's virtual directory for app.asar.
if (!process.versions.electron) {
  const require = createRequire(
    new URL('../../desktop/package.json', import.meta.url),
  )
  execFileSync(require('electron'), [import.meta.filename], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  })
  process.exit(0)
}
for (const name of [
  'DINKSTER_MAC_CURRENT_APP',
  'DINKSTER_MAC_CURRENT_VERSION',
  'DINKSTER_MAC_CANDIDATE_APP',
  'DINKSTER_MAC_CANDIDATE_VERSION',
  'DINKSTER_MAC_UNSTAPLED_APP',
  'DINKSTER_MAC_VERIFY_ROOT',
])
  assert(process.env[name], `Set ${name}`)
const current = resolve(process.env.DINKSTER_MAC_CURRENT_APP)
const candidate = resolve(process.env.DINKSTER_MAC_CANDIDATE_APP)
const unstapled = resolve(process.env.DINKSTER_MAC_UNSTAPLED_APP)
const currentVersion = process.env.DINKSTER_MAC_CURRENT_VERSION
const candidateVersion = process.env.DINKSTER_MAC_CANDIDATE_VERSION
const root = resolve(process.env.DINKSTER_MAC_VERIFY_ROOT)
await mkdir(root)
const results = []
try {
  const team = await verifyMacApp(current, currentVersion)
  assert.equal(await verifyMacApp(candidate, candidateVersion, team), team)
  results.push(
    'The installed Developer ID app supplies the team; the target app verifies against it',
  )
  await assert.rejects(
    verifyMacApp(candidate, '0.0.0'),
    /bundle identity differs/,
  )
  await assert.rejects(
    verifyMacApp(
      candidate,
      candidateVersion,
      team === 'AAAAAAAAAA' ? 'BBBBBBBBBB' : 'AAAAAAAAAA',
    ),
    /publisher differs/,
  )
  results.push('A changed target version or a different team is refused')
  await assert.rejects(
    verifyMacApp(unstapled, candidateVersion, team),
    /syspolicy_check|stapled-ticket/,
  )
  results.push(
    'The separately supplied, otherwise valid unstapled app is refused by distribution verification',
  )
  const modified = join(root, 'Modified.app')
  // Copy only into this new evidence root. Ditto preserves quarantine and xattrs.
  execFileSync(
    '/usr/bin/ditto',
    ['--rsrc', '--extattr', '--qtn', candidate, modified],
    { timeout: 60_000 },
  )
  const info = join(modified, 'Contents', 'Info.plist')
  await writeFile(
    info,
    Buffer.concat([await readFile(info), Buffer.from('\n')]),
  )
  await assert.rejects(
    verifyMacApp(modified, candidateVersion, team),
    /codesign/,
  )
  results.push(
    'Changing a sealed resource is refused without modifying the original candidate',
  )
  await writeFile(
    join(root, 'result.json'),
    JSON.stringify(
      { team, currentVersion, candidateVersion, results },
      null,
      2,
    ),
  )
} catch (error) {
  await writeFile(
    join(root, 'failure.json'),
    JSON.stringify({ error: String(error), results }, null, 2),
  )
  throw error
}
console.log(results.join('\n'))
