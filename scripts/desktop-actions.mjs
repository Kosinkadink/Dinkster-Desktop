// Read-only GitHub client. No workflow dispatch or signing capability.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFile,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { buffer } from 'node:stream/consumers'
import { join } from 'node:path'
import pkg from '../packages/desktop/package.json' with { type: 'json' }
import {
  canonicalDesktopJson,
  DESKTOP_OFFER_KEYS,
  verifyDesktopOffer,
} from '../packages/desktop/src/desktop-offer.ts'
import { desktopHandoff, verifyUpload } from './desktop-handoff.mjs'
import { verifyInstallers } from './desktop-offer.mjs'

const desktop = 'Kosinkadink/Dinkster-Desktop'
const signer = 'Kosinkadink/Dinkster'
const require = createRequire(
  new URL('../packages/desktop/package.json', import.meta.url),
)
const { rcompare } = require('semver')
const { openPromise } = require('yauzl')
const prefix = 'Desktop upload '

async function api(path) {
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    headers: process.env.GH_TOKEN
      ? { Authorization: `Bearer ${process.env.GH_TOKEN}` }
      : {},
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  assert(response.ok, `GitHub ${response.status}: ${path}`)
  return response.json()
}

async function download(repository, id, path) {
  assert(Number.isSafeInteger(id) && id > 0)
  const file = await open(path, 'wx')
  try {
    execFileSync(
      'gh',
      ['api', `repos/${repository}/actions/artifacts/${id}/zip`],
      { stdio: ['ignore', file.fd, 'inherit'] },
    )
  } finally {
    await file.close()
  }
}

async function pages(path) {
  const rows = []
  for (let page = 1; ; page++) {
    const batch = await api(`${path}?per_page=100&page=${page}`)
    assert(Array.isArray(batch))
    rows.push(...batch)
    if (batch.length < 100) return rows
  }
}

function uploadOutput(job, annotations) {
  const matches = annotations.filter(
    (a) => a.annotation_level === 'notice' && a.message.startsWith(prefix),
  )
  assert.equal(matches.length, 1, 'Expected one producing-job upload notice')
  const message = matches[0].message.slice(prefix.length)
  const fields = JSON.parse(message)
  assert.equal(message, canonicalDesktopJson(fields))
  for (const key of ['runId', 'runAttempt', 'jobId'])
    assert(!Object.hasOwn(fields, key))
  return {
    ...fields,
    runId: job.run_id,
    runAttempt: job.run_attempt,
    jobId: job.id,
  }
}

// Resolve a reviewed job name only for a proposal. Consumption always starts
// from the separately approved numeric job and artifact IDs.
async function propose(repository, runId) {
  assert(Number.isSafeInteger(runId) && runId > 0)
  const path = `${repository}/actions/runs/${runId}`
  const run = await api(path)
  const {
    run_attempt: runAttempt,
    path: workflow,
    head_sha: workflowCommit,
  } = run
  assert(Number.isSafeInteger(runAttempt) && runAttempt > 0)
  assert.match(workflowCommit, /^[a-f0-9]{40}$/)
  assert.equal(run.conclusion, 'success')
  const { jobs, total_count } = await api(
    `${path}/attempts/${runAttempt}/jobs?per_page=100`,
  )
  assert.equal(jobs.length, total_count, 'Incomplete producing job list')
  const matches = jobs.filter((job) => job.name === 'sign')
  assert.equal(matches.length, 1, 'Expected one reviewed producer')
  const job = matches[0]
  assert.equal(job.conclusion, 'success')
  const {
    upload: { artifactId, artifactSha256, release },
    recordSha256,
  } = await notice(repository, job)
  return {
    ...(recordSha256 ? { recordSha256, release } : {}),
    workflow,
    workflowCommit,
    runId,
    runAttempt,
    jobId: job.id,
    artifactId,
    artifactSha256,
  }
}

async function notice(repository, job) {
  assert(Number.isSafeInteger(job.id) && job.id > 0)
  const check = `${repository}/check-runs/${job.id}`
  assert.equal(job.check_run_url, `https://api.github.com/repos/${check}`)
  const annotations = await pages(`${check}/annotations`)
  const records = annotations.filter(
    (a) =>
      a.annotation_level === 'notice' &&
      a.message.startsWith('Desktop record '),
  )
  assert.equal(
    records.length,
    repository === desktop ? 0 : 1,
    'Unexpected Desktop record notices',
  )
  const recordSha256 = records[0]?.message.slice('Desktop record '.length)
  if (repository !== desktop) assert.match(recordSha256, /^[a-f0-9]{64}$/)
  return { upload: uploadOutput(job, annotations), recordSha256 }
}

async function collect(directory, pin, expected) {
  const { repository, artifactName } = expected
  const { runId, jobId, artifactId } = pin
  for (const id of [runId, jobId, artifactId])
    assert(Number.isSafeInteger(id) && id > 0)
  const [run, job, artifact] = await Promise.all([
    api(`${repository}/actions/runs/${runId}`),
    api(`${repository}/actions/jobs/${jobId}`),
    api(`${repository}/actions/artifacts/${artifactId}`),
  ])
  assert.equal(job.id, jobId)
  assert.equal(job.name, 'sign')
  assert.equal(
    run.path,
    repository === desktop
      ? '.github/workflows/publish-desktop.yml'
      : '.github/workflows/desktop-offers.yml',
  )
  assert.equal(run.head_branch, 'main')
  if (repository === desktop) {
    assert.equal(pin.workflowCommit, expected.sourceCommit)
    const ref = encodeURIComponent(`refs/tags/${expected.tag}`)
    assert.equal(
      (await api(`${desktop}/commits/${ref}`)).sha,
      expected.sourceCommit,
    )
  }
  const { upload, recordSha256 } = await notice(repository, job)
  if (repository !== desktop)
    assert.equal(recordSha256, pin.recordSha256, 'Unexpected Desktop record')
  for (const [key, value] of Object.entries({ run, job, artifact, upload })) {
    await writeFile(
      join(directory, `${artifactName}.${key}.json`),
      JSON.stringify(value),
      { flag: 'wx' },
    )
  }
  await verifyUpload(directory, pin, jobId, expected)
}

// Only Desktop offers carry Desktop sequence numbers. Neither an engine
// release label nor a missing GitHub asset is evidence of a zero counter.
function counter(version, envelopes, approved) {
  let previous
  for (const [platform, arch] of [
    ['windows', 'x64'],
    ['linux', 'x64'],
    ['macos', 'arm64'],
  ]) {
    const {
      release,
      commit,
      notes,
      compatibility,
      version: signedVersion,
    } = verifyDesktopOffer(
      envelopes[`${platform}-${arch}`],
      { keys: DESKTOP_OFFER_KEYS, currentVersion: version, platform, arch },
      true,
    )
    assert.equal(signedVersion, version)
    assert.equal(commit, approved.sourceCommit)
    assert.equal(release, approved.release)
    const common = { release, commit, notes, compatibility }
    previous ??= common
    assert.deepEqual(common, previous, 'Mixed signed Desktop predecessors')
  }
  return previous.release
}

async function previousRelease(channel, approved, candidate, input) {
  assert(['stable', 'rc'].includes(channel))
  assert(Number.isSafeInteger(approved.release) && approved.release >= 0)
  assert.match(approved.tag, /^desktop-v\d+\.\d+\.\d+(-rc\.\d+)?$/)
  assert.equal(approved.tag.includes('-rc.'), channel === 'rc')
  const priorVersion = approved.tag.slice(9)
  assert(
    rcompare(priorVersion, candidate.slice(9)) > 0,
    'Candidate is not newer',
  )
  const releases = (await pages(`${desktop}/releases`)).filter(
    (r) =>
      !r.draft &&
      /^desktop-v\d+\.\d+\.\d+(-rc\.\d+)?$/.test(r.tag_name) &&
      r.tag_name.includes('-rc.') === (channel === 'rc'),
  )
  assert(releases.length, 'Missing Desktop release history')
  assert(releases.every((r) => r.prerelease === (channel === 'rc')))
  const version = (r) => r.tag_name.slice('desktop-v'.length)
  releases.sort((a, b) => rcompare(version(a), version(b)))
  const release = releases[0]
  if (channel === 'stable')
    assert.equal(
      (await api(`${desktop}/releases/latest`)).id,
      release.id,
      'Desktop latest moved',
    )
  assert(
    rcompare(version(release), priorVersion) >= 0,
    'Desktop predecessor moved',
  )
  if (approved.release === 0) {
    assert.deepEqual(approved, {
      release: 0,
      tag: channel === 'stable' ? 'desktop-v0.2.9' : 'desktop-v0.2.5-rc.2',
    })
    assert.equal(approved.tag, release.tag_name)
    assert(
      !releases.some((r) =>
        r.assets.some((a) => a.name.startsWith(`desktop-${channel}-`)),
      ),
    )
    return 0
  }
  const envelopes = {}
  const hashes = {}
  const unpublished = new Map()
  if (release.tag_name !== approved.tag) {
    assert(Number.isSafeInteger(approved.artifactId) && approved.artifactId > 0)
    const path = join(input, `previous-${approved.artifactId}.zip`)
    await download(signer, approved.artifactId, path)
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      approved.artifactSha256,
    )
    const archive = await openPromise(path, { strictFileNames: true })
    try {
      for await (const entry of archive.eachEntry()) {
        assert(
          Object.hasOwn(approved.sha256, entry.fileName) &&
            !unpublished.has(entry.fileName) &&
            entry.uncompressedSize <= 128 * 1024,
        )
        unpublished.set(
          entry.fileName,
          await buffer(await archive.openReadStreamPromise(entry)),
        )
      }
    } finally {
      archive.close()
    }
  }
  for (const target of ['windows-x64', 'linux-x64', 'macos-arm64']) {
    const name = `desktop-${channel}-${target}.json`
    let bytes
    if (release.tag_name !== approved.tag) {
      // The signer may have issued a triplet that was never published.
      bytes = unpublished.get(name)
      assert(bytes, `Missing ${name}`)
    } else {
      const matches = release.assets.filter((a) => a.name === name)
      assert.equal(matches.length, 1, `Missing or ambiguous ${name}`)
      assert(matches[0].size <= 128 * 1024)
      const response = await fetch(
        `https://github.com/${desktop}/releases/download/${release.tag_name}/${name}`,
        { signal: AbortSignal.timeout(15000) },
      )
      assert(response.ok)
      bytes = Buffer.from(await response.arrayBuffer())
    }
    assert(bytes.length <= 128 * 1024)
    hashes[name] = createHash('sha256').update(bytes).digest('hex')
    envelopes[target] = bytes.toString('utf8')
  }
  assert.deepEqual(
    hashes,
    approved.sha256,
    'Last-issued Desktop inventory differs',
  )
  return counter(priorVersion, envelopes, approved)
}

async function ledger(channel, offers) {
  const { workflowCommit, release } = offers
  assert(Number.isSafeInteger(release) && release > 0)
  assert.match(workflowCommit, /^[0-9a-f]{40}$/)
  const branch = await api(`${signer}/branches/main`)
  assert.equal(branch.protected, true)
  const path = `${signer}/contents/.github/desktop-approvals/${channel}`
  const entries = await api(`${path}?ref=${branch.commit.sha}`)
  const files = entries.filter((e) => e.name.endsWith('.json'))
  assert.equal(files.length, release, 'Not the latest Desktop approval')
  const file = await api(`${path}/${release}.json?ref=${workflowCommit}`)
  assert.equal(file.sha, files.find((e) => e.name === `${release}.json`)?.sha)
  const policy = JSON.parse(
    Buffer.from(file.content, 'base64').toString('utf8'),
  )
  assert.equal(policy.channel, channel)
  assert.equal(policy.release, release)
  return policy
}

if (import.meta.main) {
  const [mode, id] = process.argv.slice(2)
  assert(['prepare', 'review', 'resume'].includes(mode))
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const tag = `desktop-v${pkg.version}`
  const channel = tag.includes('-rc.') ? 'rc' : 'stable'
  const directory = await mkdtemp('.desktop-transfer-')
  try {
    const offers =
      mode === 'prepare'
        ? undefined
        : mode === 'review'
          ? await propose(signer, Number(id))
          : JSON.parse(process.env.DESKTOP_RESUME)
    const policy = offers
      ? await ledger(channel, offers)
      : { prepare: await propose(desktop, Number(id)), sourceCommit, tag }
    assert.equal(policy.sourceCommit, sourceCommit)
    assert.equal(policy.tag, tag)
    const { prepare } = policy
    await collect(directory, prepare, {
      repository: desktop,
      artifactName: 'desktop-release-assets',
      sourceCommit,
      tag,
    })
    await download(
      desktop,
      prepare.artifactId,
      join(directory, 'desktop-release-assets.zip'),
    )
    if (offers) {
      const previous = await previousRelease(
        channel,
        policy.previous,
        tag,
        directory,
      )
      assert.equal(offers.release, previous + 1, 'Unexpected Desktop release')
      await collect(directory, offers, {
        repository: signer,
        artifactName: 'desktop-offers',
        sourceCommit,
        tag,
        channel,
        release: offers.release,
        prepareSha256: prepare.recordSha256,
      })
      await download(
        signer,
        offers.artifactId,
        join(directory, 'desktop-offers.zip'),
      )
      await writeFile(
        join(directory, 'previous-releases.json'),
        JSON.stringify({ [channel]: previous }),
        { flag: 'wx' },
      )
      const { root } = await desktopHandoff(
        'publish',
        directory,
        directory,
        { prepare, offers },
        sourceCommit,
        pkg.version,
        directory,
      )
      if (mode === 'review') console.log(canonicalDesktopJson(offers))
      else {
        await rename(root, 'release-assets')
        if (process.env.GITHUB_OUTPUT)
          await appendFile(
            process.env.GITHUB_OUTPUT,
            `prepare_run=${prepare.runId}\n`,
          )
      }
    } else {
      const { root, prepareSha256 } = await desktopHandoff(
        'prepare',
        directory,
        directory,
        { prepare },
        sourceCommit,
        pkg.version,
        directory,
      )
      const installers = await verifyInstallers(root, sourceCommit, pkg.version)
      console.log(
        JSON.stringify(
          {
            channel,
            sourceCommit,
            tag,
            prepare: { ...prepare, recordSha256: prepareSha256 },
            windowsSubject: installers[0].receipt.publisher,
            appleTeam: installers[2].receipt.team,
            approvedArchives: Object.fromEntries(
              installers.map(({ receipt }) => [
                receipt.archive,
                receipt.sha256,
              ]),
            ),
          },
          null,
          2,
        ),
      )
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
