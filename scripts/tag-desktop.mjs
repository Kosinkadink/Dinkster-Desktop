import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const repository = 'Kosinkadink/Dinkster-Desktop'

function run(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8' }).trim()
}

async function labeledMerge(source, gh) {
  const list = (path, fields) => {
    const rows = gh(
      'api',
      '--paginate',
      `repos/${repository}/${path}`,
      '--jq',
      `.[] | ${fields} | @json`,
    )
    return rows ? rows.split('\n').map((line) => JSON.parse(line)) : []
  }
  // Push delivery can precede indexing of the PR or its merge event.
  for (const wait of [0, 2000, 5000]) {
    if (wait) await delay(wait)
    const prs = list(
      `commits/${source}/pulls`,
      '{number,merged_at,merge_commit_sha,base:.base.ref,head:.head.repo.full_name}',
    )
    if (!prs.length) continue
    assert.equal(prs.length, 1, 'Ambiguous PR association for main commit')
    const [pr] = prs
    if (!pr.merged_at) continue
    if (
      pr.base !== 'main' ||
      pr.head !== repository ||
      pr.merge_commit_sha !== source
    )
      return false
    const events = list(
      `issues/${pr.number}/events`,
      '{event,created_at,commit_id,label:.label.name}',
    )
    const merges = events.filter((row) => row.event === 'merged')
    if (!merges.length) continue
    assert.equal(merges.length, 1)
    assert.equal(merges[0].commit_id, source)
    const changes = events.filter(
      (row) =>
        row.label === 'Release' &&
        ['labeled', 'unlabeled'].includes(row.event) &&
        row.created_at <= pr.merged_at,
    )
    changes.sort((a, b) => b.created_at.localeCompare(a.created_at))
    if (!changes.length) return false
    assert.ok(
      merges[0].created_at === pr.merged_at &&
        changes[0].created_at !== pr.merged_at &&
        changes[0].created_at !== changes[1]?.created_at,
      'Ambiguous Release label timing at merge',
    )
    return changes[0].event === 'labeled'
  }
  console.log('No confirmed merged PR for this push; no release')
  return false
}

export async function release(mode, event, env, exec = run) {
  const source = env.GITHUB_SHA
  assert.equal(env.GITHUB_EVENT_NAME, 'push')
  assert.equal(event.repository.full_name, repository)
  assert.equal(event.ref, 'refs/heads/main')
  assert.match(source, /^[0-9a-f]{40}$/)
  assert.equal(event.after, source)
  assert.equal(exec('git', 'rev-parse', 'HEAD'), source)
  const gh = (...args) => exec('gh', ...args)
  if (mode === 'check' && !(await labeledMerge(source, gh))) return
  assert.ok(
    !event.forced &&
      !event.created &&
      !event.deleted &&
      exec('git', 'show', '-s', '--format=%P', 'HEAD') === event.before,
    'Release PRs require a squash merge: push one commit with the previous main tip as its only parent',
  )
  const versionAt = (ref) =>
    JSON.parse(exec('git', 'show', `${ref}:packages/desktop/package.json`))
      .version
  const version = versionAt(source)
  assert.match(version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
  if (version === versionAt(`${source}^`)) {
    console.log('Package version unchanged; no tag or release dispatched')
    return
  }
  const tag = `desktop-v${version}`
  if (mode === 'check') return tag
  assert.equal(mode, 'tag')
  assert.equal(env.RELEASE_TAG, tag)
  const ref = `refs/tags/${tag}`
  const matches = JSON.parse(
    gh('api', `repos/${repository}/git/matching-refs/tags/${tag}`),
  )
  if (matches.some((row) => row.ref === ref)) {
    const existing = JSON.parse(gh('api', `repos/${repository}/commits/${ref}`))
    assert.equal(
      existing.sha,
      source,
      'Existing release tag points to another commit',
    )
    console.log('Tag already exists at this source; no repeat dispatch')
    return
  }
  gh(
    'api',
    '--method',
    'POST',
    `repos/${repository}/git/refs`,
    '-f',
    `ref=${ref}`,
    '-f',
    `sha=${source}`,
  )
  gh(
    'workflow',
    'run',
    'publish-desktop.yml',
    '--repo',
    repository,
    '--ref',
    tag,
  )
  console.log(`Release workflow dispatched for ${tag} at ${source}`)
}

if (import.meta.main) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  const tag = await release(process.argv[2], event, process.env)
  if (tag) appendFileSync(process.env.GITHUB_OUTPUT, `tag=${tag}\n`)
}
