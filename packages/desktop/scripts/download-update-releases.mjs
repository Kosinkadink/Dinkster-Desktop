import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { lt, rcompare, valid } from 'semver'
import { DESKTOP_OFFER_KEYS, verifyDesktopOffer } from '../src/desktop-offer.ts'
import { verifyUpdateFeed } from './verify-update-feed.mjs'

const repository = 'Kosinkadink/Dinkster-Desktop'
// A manual baseline cannot reach the automatic archive verifier. Exercise
// that verifier with the preceding compatible signed pair instead.
const corruptionControl = process.env.RELEASE_TAG === 'desktop-v0.2.10-rc.3' && process.env.SCENARIO === 'corruption'
const tag = corruptionControl ? 'desktop-v0.2.10-rc.2' : process.env.RELEASE_TAG
const source = corruptionControl ? 'bda9af22e798bb92f8bcc732f11da225512b0041' : process.env.DESKTOP_SOURCE_COMMIT
const root = resolve(process.env.DINKSTER_VERIFY_WORK ?? '')
assert(process.env.DINKSTER_VERIFY_WORK && /^desktop-v/.test(tag ?? ''))
const version = tag.slice('desktop-v'.length)
assert(valid(version) && /^[a-f0-9]{40}$/.test(source ?? ''))
const channel = version.includes('-rc.') ? 'rc' : 'latest'
const linux = process.platform === 'linux'
const mac = process.platform === 'darwin'
const platform = linux ? 'linux' : mac ? 'macos' : 'windows'
const metadataName = `desktop${platform === 'windows' ? '' : `-${platform}`}-release.json`
const manifestName = `${channel}${linux ? '-linux' : ''}.yml`
const offerName = `desktop-${channel === 'rc' ? 'rc' : 'stable'}-${platform}-${process.arch}.json`
const feedFiles = [metadataName, offerName, ...(mac ? [] : [manifestName])]
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' })
const releases = []
for (let page = 1; ; page += 1) {
  const batch = JSON.parse(gh('api', `repos/${repository}/releases?per_page=100&page=${page}`))
  releases.push(...batch)
  if (batch.length < 100) break
}
function archiveName(version) {
  if (mac) return `Dinkster-${version}-macos-arm64.zip`
  return linux ? `Dinkster-${version}-linux-x86_64.AppImage` : `Dinkster-${version}-Setup.exe`
}
function eligible(release) {
  const candidate = release.tag_name?.slice('desktop-v'.length)
  return !release.draft && release.tag_name?.startsWith('desktop-v') && valid(candidate)
    && (candidate.includes('-rc.') ? 'rc' : 'latest') === channel
    && release.prerelease === (channel === 'rc')
    && [...feedFiles, archiveName(candidate)].every((name) => release.assets.some((asset) => asset.name === name))
}
const current = releases.find((release) => release.tag_name === tag)
assert(current && eligible(current), 'The newly published platform update feed must exist')
assert.equal(current.prerelease, channel === 'rc')
const previous = releases.filter((release) => eligible(release) && lt(release.tag_name.slice('desktop-v'.length), version))
  .sort((a, b) => rcompare(a.tag_name.slice('desktop-v'.length), b.tag_name.slice('desktop-v'.length)))[0]
await mkdir(root)
async function download(release, folder) {
  const directory = join(root, folder)
  await mkdir(directory)
  const releaseVersion = release.tag_name.slice('desktop-v'.length)
  const archive = archiveName(releaseVersion)
  for (const name of [...feedFiles, archive, ...(platform === 'windows' ? [`${archive}.blockmap`] : [])]) {
    assert.equal(basename(name), name)
    const asset = release.assets.find((item) => item.name === name)
    assert(asset, `Missing published asset ${name}`)
    gh('release', 'download', release.tag_name, '--repo', repository, '--pattern', name, '--dir', directory)
    const bytes = await readFile(join(directory, name))
    assert.equal(bytes.length, asset.size)
    if (asset.digest) assert.equal(`sha256:${createHash('sha256').update(bytes).digest('hex')}`, asset.digest)
  }
  const metadata = JSON.parse(await readFile(join(directory, metadataName), 'utf8'))
  assert.equal(metadata.repository, repository)
  assert.equal(metadata.version, releaseVersion)
  assert.equal(metadata.archive, archive)
  const commit = JSON.parse(gh('api', `repos/${repository}/commits/${release.tag_name}`)).sha
  assert.equal(metadata.commit, commit, 'Published metadata must match its immutable source tag')
  if (folder === 'current') assert.equal(commit, source)
  const bytes = await readFile(join(directory, archive))
  assert.equal(metadata.size, bytes.length)
  assert.equal(metadata.sha256, createHash('sha256').update(bytes).digest('hex'))
  const offer = verifyDesktopOffer(await readFile(join(directory, offerName), 'utf8'), {
    currentVersion: releaseVersion, platform, arch: process.arch, keys: DESKTOP_OFFER_KEYS,
  }, true)
  assert.equal(offer.version, releaseVersion)
  assert.equal(offer.commit, commit)
  assert.equal(offer.archive, archive)
  assert.equal(offer.sha256, metadata.sha256)
  assert.equal(offer.size, metadata.size)
  if (mac) {
    assert.equal(offer.publisher.identity, metadata.team)
    assert(metadata.signed && metadata.notarized)
  } else {
    if (!linux) assert.equal(offer.publisher.identity, metadata.publisher)
    await verifyUpdateFeed(directory, releaseVersion)
  }
  return { directory, archive, version: releaseVersion, commit, tag: release.tag_name, offer }
}
const receipt = { current: await download(current, 'current'), previous: previous ? await download(previous, 'previous') : null }
if (corruptionControl) {
  assert.equal(receipt.previous?.commit, 'c256e968e86d8a741f54851d94f6e2a0f0219e44')
  assert.equal(receipt.previous.version, '0.2.10-rc.1')
}
if (channel === 'rc' && !lt(version, '0.2.10-rc.3')) {
  assert(receipt.previous, 'Missing published RC predecessor')
  assert.equal(receipt.previous.offer.release + 1, receipt.current.offer.release)
  if (version === '0.2.10-rc.3') {
    assert.equal(receipt.previous.version, '0.2.10-rc.2')
    assert.equal(receipt.previous.commit, 'bda9af22e798bb92f8bcc732f11da225512b0041')
    assert.equal(receipt.current.offer.release, 3)
    assert.equal(receipt.current.offer.compatibility.minimumDesktop, version)
  } else {
    assert(!lt(receipt.previous.version, '0.2.10-rc.3'))
    verifyDesktopOffer(await readFile(join(receipt.current.directory, offerName), 'utf8'), {
      currentVersion: receipt.previous.version, platform, arch: process.arch, keys: DESKTOP_OFFER_KEYS,
    })
  }
}
await writeFile(join(root, 'releases.json'), JSON.stringify(receipt, null, 2))
console.log(previous ? `Acquired signed-update candidates ${receipt.previous.version} -> ${version}` : `Bootstrap ${version}: no older updater-capable ${channel} release; cross-version acceptance remains open`)
