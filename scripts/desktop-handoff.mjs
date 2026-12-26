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

// Match the producing job's upload to the independent pin before opening it.
async function unpack(input, root, evidence, expected, names) {
  const { recordSha256, ...identity } = evidence
  assert.deepEqual(Object.keys(identity).sort(), [
    'artifactId',
    'artifactSha256',
    'runAttempt',
    'runId',
    'workflow',
    'workflowCommit',
  ])
  const prefix = join(input, expected.artifactName)
  const { conclusion, expiresAt, ...observed } = JSON.parse(
    await readFile(`${prefix}.run.json`, 'utf8'),
  )
  assert.deepEqual(
    observed,
    {
      ...identity,
      repository: expected.repository,
      artifactName: expected.artifactName,
    },
    'Upload differs from approved run',
  )
  assert.equal(conclusion, 'success')
  assert(Date.parse(expiresAt) > Date.now(), 'Expired artifact')
  for (const id of [identity.runId, identity.runAttempt, identity.artifactId])
    assert(Number.isSafeInteger(id) && id > 0)
  assert.match(identity.workflow, /^\.github\/workflows\/[\w-]+\.ya?ml$/)
  assert.match(identity.workflowCommit, /^[0-9a-f]{40}$/)
  const zip = `${prefix}.zip`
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
  const bytes = await readFile(path)
  assert.equal(
    digest(bytes),
    evidence.recordSha256,
    'Unapproved transfer record',
  )
  assert(
    bytes.equals(Buffer.from(canonicalDesktopJson(expected))),
    'Transfer differs from approved run or files',
  )
}

export async function desktopHandoff(
  mode,
  input,
  destination,
  approval,
  source,
  version,
  keys,
) {
  assert(['prepare', 'resume'].includes(mode))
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
    await checkRecord(join(input, 'prepare.json'), approval.prepare, prepared)
    const { release, ...offers } = approval.offers
    assert(Number.isSafeInteger(release) && release > 0)
    const returned = await unpack(
      input,
      join(root, 'offers'),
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
    await checkRecord(join(input, 'offers.json'), approval.offers, returned)
    await verifyReleaseOffers(root, source, version, keys, release)
    return { root, prepareSha256: approval.prepare.recordSha256 }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) {
  const [mode, input, destination, approvalPath] = process.argv.slice(2)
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
    ),
  )
}
