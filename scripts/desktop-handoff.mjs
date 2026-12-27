import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import pkg from '../packages/desktop/package.json' with { type: 'json' }
import { sha256 } from '../packages/desktop/src/io.ts'
import { canonicalDesktopJson } from '../packages/desktop/src/desktop-offer.ts'
import { verifyInstallers, verifyReleaseOffers } from './desktop-offer.mjs'

const require = createRequire(
  new URL('../packages/desktop/package.json', import.meta.url),
)
const { openPromise } = require('yauzl')
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

// The artifact API identifies the run, not its attempt. Only the producing
// job's independently collected output links the upload to that attempt.
export async function verifyUpload(evidence, identity, jobId, expected) {
  const { repository, artifactName, ...binding } = expected
  const read = async (kind) =>
    JSON.parse(
      await readFile(join(evidence, `${artifactName}.${kind}.json`), 'utf8'),
    )
  const [run, job, upload, artifact] = await Promise.all(
    ['run', 'job', 'upload', 'artifact'].map(read),
  )
  const {
    runId,
    runAttempt,
    workflow,
    workflowCommit,
    artifactId,
    artifactSha256,
  } = identity
  for (const id of [runId, runAttempt, artifactId, jobId, run.repository.id])
    assert(Number.isSafeInteger(id) && id > 0)
  assert.match(workflow, /^\.github\/workflows\/[\w-]+\.ya?ml$/)
  assert.match(workflowCommit, /^[0-9a-f]{40}$/)
  assert.match(artifactSha256, /^[0-9a-f]{64}$/)
  assert.equal(run.repository.full_name, repository)
  assert.equal(run.head_repository.full_name, repository)
  assert.equal(run.head_repository.id, run.repository.id)
  assert.equal(run.id, runId, 'Unexpected approved run')
  assert.equal(run.run_attempt, runAttempt)
  assert.equal(run.path, workflow)
  assert.equal(run.event, 'workflow_dispatch')
  for (const result of [run, job]) {
    assert.equal(result.head_sha, workflowCommit)
    assert.equal(result.status, 'completed')
    assert.equal(result.conclusion, 'success')
  }
  assert.equal(job.id, jobId, 'Producer differs from approved job')
  assert.equal(
    job.url,
    `https://api.github.com/repos/${repository}/actions/jobs/${jobId}`,
  )
  assert.equal(job.run_id, runId)
  assert.equal(job.run_attempt, runAttempt)
  assert.deepEqual(
    upload,
    {
      jobId,
      runId,
      runAttempt,
      artifactId,
      artifactSha256,
      ...binding,
    },
    'Upload differs from approved run',
  )
  assert.equal(artifact.id, artifactId)
  assert.equal(artifact.name, artifactName)
  assert.equal(artifact.workflow_run.id, runId)
  assert.equal(artifact.workflow_run.head_sha, workflowCommit)
  assert.equal(artifact.workflow_run.repository_id, run.repository.id)
  assert.equal(artifact.workflow_run.head_repository_id, run.repository.id)
  assert.equal(artifact.digest, `sha256:${artifactSha256}`)
  assert.equal(artifact.expired, false)
  assert(Date.parse(artifact.expires_at) > Date.now(), 'Expired artifact')
}

async function unpack(input, root, evidence, pin, expected, names) {
  const { recordSha256, jobId, ...identity } = pin
  assert.deepEqual(Object.keys(identity).sort(), [
    'artifactId',
    'artifactSha256',
    'runAttempt',
    'runId',
    'workflow',
    'workflowCommit',
  ])
  await verifyUpload(evidence, identity, jobId, expected)
  const zip = join(input, `${expected.artifactName}.zip`)
  assert.equal(
    await sha256(zip),
    identity.artifactSha256,
    'Changed Actions ZIP',
  )
  const files = {}
  const pending = new Set(names)
  const archive = await openPromise(zip, { strictFileNames: true })
  try {
    for await (const entry of archive.eachEntry()) {
      const name = entry.fileName
      assert(pending.delete(name), `Unexpected or duplicate member: ${name}`)
      const type = (entry.externalFileAttributes >>> 16) & 0xf000
      assert(type === 0 || type === 0x8000, 'Expected a regular file')
      assert(
        entry.uncompressedSize > 0 && entry.uncompressedSize <= 4 * 1024 ** 3,
      )
      const path = join(root, name)
      await mkdir(dirname(path), { recursive: true })
      await pipeline(
        await archive.openReadStreamPromise(entry),
        createWriteStream(path, { flags: 'wx' }),
      )
      files[name] = { size: entry.uncompressedSize, sha256: await sha256(path) }
    }
  } finally {
    archive.close()
  }
  assert.equal(pending.size, 0, 'Incomplete artifact')
  return { ...identity, ...expected, files }
}

async function checkRecord(path, evidence, expected) {
  const canonical = Buffer.from(canonicalDesktopJson(expected))
  const bytes = path ? await readFile(path) : canonical
  assert.equal(
    digest(bytes),
    evidence.recordSha256,
    'Unapproved transfer record',
  )
  assert(bytes.equals(canonical), 'Transfer differs from approved run or files')
}

export async function desktopHandoff(
  mode,
  input,
  destination,
  approval,
  source,
  version,
  evidence,
  keys,
) {
  assert(['prepare', 'resume', 'publish'].includes(mode))
  assert.match(source, /^[0-9a-f]{40}$/)
  assert.match(version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
  const tag = `desktop-v${version}`
  const channel = version.includes('-rc.') ? 'rc' : 'stable'
  const feed = channel === 'rc' ? 'rc' : 'latest'
  const setup = `release/Dinkster-${version}-Setup.exe`
  const root = await mkdtemp(join(destination, `${mode}-`))
  try {
    const prepared = await unpack(
      input,
      root,
      evidence,
      approval.prepare,
      {
        repository: 'Kosinkadink/Dinkster-Desktop',
        artifactName: 'desktop-release-assets',
        sourceCommit: source,
        tag,
      },
      [
        setup,
        `${setup}.blockmap`,
        'release/desktop-release.json',
        'release/SHA256SUMS',
        `release/${feed}.yml`,
        `linux-release/Dinkster-${version}-linux-x86_64.AppImage`,
        'linux-release/desktop-linux-release.json',
        `linux-release/${feed}-linux.yml`,
        `macos-release/Dinkster-${version}-macos-arm64.zip`,
        'macos-release/desktop-macos-release.json',
      ],
    )
    if (mode === 'prepare') {
      await verifyInstallers(root, source, version)
      const bytes = canonicalDesktopJson(prepared)
      await writeFile(join(root, 'prepare.json'), bytes, { flag: 'wx' })
      return { root, prepareSha256: digest(bytes) }
    }
    // Actions supplies independently pinned record digests, not loose JSON files.
    const record = (name) =>
      mode === 'publish' ? undefined : join(input, name)
    await checkRecord(record('prepare.json'), approval.prepare, prepared)
    const { release, ...offers } = approval.offers
    const previous = JSON.parse(
      await readFile(join(evidence, 'previous-releases.json'), 'utf8'),
    )[channel]
    assert(
      Number.isSafeInteger(previous) &&
        previous >= 0 &&
        Number.isSafeInteger(release) &&
        release > previous,
      'Stale or unknown channel release',
    )
    const returned = await unpack(
      input,
      join(root, 'offers'),
      evidence,
      offers,
      {
        repository: 'Kosinkadink/Dinkster',
        artifactName: 'desktop-offers',
        sourceCommit: source,
        tag,
        channel,
        release,
        prepareSha256: approval.prepare.recordSha256,
      },
      ['windows-x64', 'macos-arm64', 'linux-x64'].map(
        (target) => `desktop-${channel}-${target}.json`,
      ),
    )
    await checkRecord(record('offers.json'), approval.offers, returned)
    await verifyReleaseOffers(root, source, version, keys, release)
    return { root, prepareSha256: approval.prepare.recordSha256 }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) {
  const [mode, input, destination, approvalPath, evidence] =
    process.argv.slice(2)
  assert(['prepare', 'resume'].includes(mode))
  const source = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const approval = JSON.parse(await readFile(approvalPath, 'utf8'))
  console.log(
    await desktopHandoff(
      mode,
      input,
      destination,
      approval,
      source,
      pkg.version,
      evidence,
    ),
  )
}
