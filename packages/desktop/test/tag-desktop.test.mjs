import { expect, it } from 'vitest'
import { release } from '../../../scripts/tag-desktop.mjs'

const repo = 'Kosinkadink/Dinkster-Desktop'
const source = 'a'.repeat(40)
const before = 'b'.repeat(40)
const event = { repository: { full_name: repo }, ref: 'refs/heads/main', after: source, before }
const merged = { event: 'merged', commit_id: source, created_at: '2026-11-14T23:41:31Z' }
const labeled = { event: 'labeled', label: 'Release', created_at: '2026-11-14T23:40:56Z' }
const pr = { number: 66, head: repo, base: 'main', merged_at: merged.created_at, merge_commit_sha: source }

function fixture({ prs = [pr], events = [labeled, merged], parents = before, version = '0.2.5', existing, race } = {}) {
  const writes = []
  const env = { GITHUB_SHA: source, GITHUB_EVENT_NAME: 'push' }
  const exec = (cmd, ...args) => {
    if (cmd === 'git') {
      if (args[0] === 'rev-parse') return source
      if (args.includes('--format=%P')) return parents
      return JSON.stringify({ version: args[1].startsWith(`${source}^:`) ? '0.2.4' : version })
    }
    if (args[0] === 'workflow' || args.includes('POST')) {
      if (race && args.includes('POST')) throw Error('ref already created')
      writes.push(args.join(' '))
      return
    }
    if (args.includes('--paginate')) {
      const rows = args[2].endsWith(`/commits/${source}/pulls`) ? prs : events
      return rows.map((row) => JSON.stringify(row)).join('\n')
    }
    if (args[1].includes('/matching-refs/')) return JSON.stringify(existing ? [{ ref: `refs/tags/desktop-v${version}` }] : [])
    return JSON.stringify({ sha: existing })
  }
  return {
    writes,
    check: (push = event) => release('check', push, env, exec),
    tag: (tag) => release('tag', event, { ...env, RELEASE_TAG: tag }, exec),
  }
}

it.each(['0.2.5', '0.2.5-rc.2'])('authorizes a fresh %s tag at the pushed SHA before dispatch', async (version) => {
  const { check, tag, writes } = fixture({ version })
  const approved = await check()
  expect(approved).toBe(`desktop-v${version}`)
  expect(writes).toEqual([])
  await tag(approved)
  expect(writes).toEqual([
    `api --method POST repos/${repo}/git/refs -f ref=refs/tags/${approved} -f sha=${source}`,
    `workflow run publish-desktop.yml --repo ${repo} --ref ${approved}`,
  ])
})

it('uses the label at merge, ignoring later changes and rejecting ambiguous timing', async () => {
  const late = { ...labeled, created_at: '2026-11-14T23:41:32Z' }
  const removed = { ...labeled, event: 'unlabeled', created_at: '2026-11-14T23:41:30Z' }
  for (const events of [[merged], [{ ...labeled, label: 'ready-to-land' }, merged], [merged, late], [labeled, removed, merged, late]]) {
    expect(await fixture({ events }).check()).toBeUndefined()
  }
  expect(await fixture({ events: [labeled, merged, { ...late, event: 'unlabeled' }] }).check()).toBe('desktop-v0.2.5')
  await expect(fixture({ events: [merged, { ...labeled, created_at: merged.created_at }] }).check()).rejects.toThrow(/Ambiguous/)
})

it('requires one matching same-repository main PR, exact checkout and changed valid version', async () => {
  for (const change of [{ head: 'fork/desktop' }, { base: 'other' }, { merge_commit_sha: before }]) {
    expect(await fixture({ prs: [{ ...pr, ...change }] }).check()).toBeUndefined()
  }
  await expect(fixture({ prs: [pr, pr] }).check()).rejects.toThrow(/Ambiguous/)
  await expect(fixture().check({ ...event, after: before })).rejects.toThrow()
  await expect(fixture({ events: [labeled, { ...merged, commit_id: before }] }).check()).rejects.toThrow()
  expect(await fixture({ version: '0.2.4' }).check()).toBeUndefined()
  await expect(fixture({ version: '0.2.5-beta.1' }).check()).rejects.toThrow()
  await expect(fixture().tag('desktop-v0.2.6')).rejects.toThrow()
})

it('diagnoses merge commits, multi-commit pushes and forced updates on release PRs', async () => {
  for (const parents of [`${before} ${source}`, 'c'.repeat(40)]) {
    await expect(fixture({ parents }).check()).rejects.toThrow(/squash merge/)
  }
  await expect(fixture().check({ ...event, forced: true })).rejects.toThrow(/squash merge/)
})

it('never dispatches for an existing, conflicting or concurrently created tag', async () => {
  for (const options of [{ existing: source }, { existing: before }, { race: true }]) {
    const { tag, writes } = fixture(options)
    const result = tag('desktop-v0.2.5')
    if (options.existing === source) await result
    else await expect(result).rejects.toThrow(/another commit|already created/)
    expect(writes).toEqual([])
  }
})
