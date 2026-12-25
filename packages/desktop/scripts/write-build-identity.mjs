import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'

// Dirty builds remain runnable but cannot confirm a signed release handoff.
const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
}).trim()
const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
  encoding: 'utf8',
})
await writeFile(
  'dist/build-identity.json',
  JSON.stringify({ commit: !dirty && /^[a-f0-9]{40}$/.test(commit) ? commit : null }),
)
