import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DESKTOP_OFFER_KEYS,
  verifyDesktopOffer,
} from '../packages/desktop/src/desktop-offer.ts'
import { sha256 } from '../packages/desktop/src/io.ts'
import pkg from '../packages/desktop/package.json' with { type: 'json' }
import tools from '../packages/desktop/src/environment-tools-release.json' with { type: 'json' }
import frontend from './frontend-release.json' with { type: 'json' }

// The channel publisher signs the final bytes, after native signing. Reuse
// the installed client's parser and public root, never keys from the bundle.
export async function verifyReleaseOffers(
  root,
  source,
  version,
  keys = DESKTOP_OFFER_KEYS,
) {
  const channel = version.includes('-rc.') ? 'rc' : 'stable'
  const directory = join(root, 'offers')
  assert((await lstat(directory)).isDirectory())
  const paths = []
  let shared
  for (const [platform, arch, folder] of [
    ['windows', 'x64', 'release'],
    ['linux', 'x64', 'linux-release'],
    ['macos', 'arm64', 'macos-release'],
  ]) {
    const name = `desktop-${channel}-${platform}-${arch}.json`
    const path = join(directory, name)
    const info = await lstat(path)
    assert(info.isFile() && info.size <= 128 * 1024, `Invalid ${name}`)
    const offer = verifyDesktopOffer(
      await readFile(path, 'utf8'),
      { keys, currentVersion: version, platform, arch },
      true,
    )
    assert.equal(offer.version, version)
    assert.equal(offer.commit, source)
    const location = join(root, folder)
    const metadata = join(location, `desktop-${folder}.json`)
    assert((await lstat(location)).isDirectory())
    assert((await lstat(metadata)).isFile())
    const receipt = JSON.parse(await readFile(metadata, 'utf8'))
    assert.equal(receipt.repository, offer.repository)
    assert.equal(receipt.version, version)
    assert.equal(receipt.commit, source)
    assert.equal(offer.archive, receipt.archive)
    assert.equal(offer.size, receipt.size)
    assert.equal(offer.sha256, receipt.sha256)
    const archive = join(root, folder, offer.archive)
    const file = await lstat(archive)
    assert(file.isFile() && file.size === offer.size)
    assert.equal(await sha256(archive), offer.sha256)
    if (platform === 'windows') {
      assert.equal(offer.publisher.identity, receipt.publisher)
      assert.deepEqual(receipt.tools, tools)
    } else {
      assert.deepEqual(receipt.platform, { os: platform, arch })
      assert.deepEqual(receipt.frontend, frontend)
      if (platform === 'macos')
        assert.equal(offer.publisher.identity, receipt.team)
    }
    const { release, notes, compatibility } = offer
    assert.deepEqual(compatibility.frontend, {
      version: frontend.version,
      sha256: frontend.sha256,
    })
    assert.equal(compatibility.tools.manifestSha256, tools.manifest.sha256)
    const common = { release, notes, compatibility }
    shared ??= common
    assert.deepEqual(common, shared, 'Mixed Desktop release offers')
    paths.push(path)
  }
  assert.equal((await readdir(directory)).length, paths.length)
  return paths
}

if (import.meta.main) {
  const source = execFileSync('git', ['rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
  const paths = await verifyReleaseOffers(process.argv[2], source, pkg.version)
  console.log(`Verified ${paths.length} Desktop offers for ${source}`)
}
