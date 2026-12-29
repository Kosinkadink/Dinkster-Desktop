import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import {
  DESKTOP_OFFER_KEYS,
  verifyDesktopOffer,
} from '../packages/desktop/src/desktop-offer.ts'
import { sha256 } from '../packages/desktop/src/io.ts'
import pkg from '../packages/desktop/package.json' with { type: 'json' }
import tools from '../packages/desktop/src/environment-tools-release.json' with { type: 'json' }
import frontend from './frontend-release.json' with { type: 'json' }

const { lt } = createRequire(
  new URL('../packages/desktop/package.json', import.meta.url),
)('semver')

async function inspectInstallers(root, source, version) {
  const installers = []
  for (const [platform, arch, folder, suffix] of [
    ['windows', 'x64', 'release', '-Setup.exe'],
    ['linux', 'x64', 'linux-release', '-linux-x86_64.AppImage'],
    ['macos', 'arm64', 'macos-release', '-macos-arm64.zip'],
  ]) {
    const location = join(root, folder)
    const metadata = join(location, `desktop-${folder}.json`)
    assert((await lstat(location)).isDirectory())
    assert((await lstat(metadata)).isFile())
    const receipt = JSON.parse(await readFile(metadata, 'utf8'))
    assert.equal(receipt.repository, 'Kosinkadink/Dinkster-Desktop')
    assert.equal(receipt.version, version)
    assert.equal(receipt.commit, source)
    assert.equal(receipt.archive, `Dinkster-${version}${suffix}`)
    const archive = join(location, receipt.archive)
    const file = await lstat(archive)
    assert(file.isFile() && file.size > 0 && file.size === receipt.size)
    assert.equal(await sha256(archive), receipt.sha256)
    assert.deepEqual(receipt.tools, tools)
    assert.deepEqual(receipt.frontend, frontend)
    if (platform === 'windows') assert.match(receipt.publisher, /.+/)
    else assert.deepEqual(receipt.platform, { os: platform, arch })
    if (platform === 'macos') assert.match(receipt.team, /^[A-Z0-9]{10}$/)
    installers.push({ platform, arch, receipt })
  }
  return {
    installers,
    sums: join(root, 'release/SHA256SUMS'),
    expected: installers.map(
      ({ receipt }) => `${receipt.sha256}  ${receipt.archive}`,
    ),
  }
}

export async function writeInstallerChecksums(root, source, version) {
  const { sums, expected } = await inspectInstallers(root, source, version)
  await writeFile(sums, `${expected.join('\n')}\n`, { flag: 'wx' })
}

export async function verifyInstallers(root, source, version) {
  const { installers, sums, expected } = await inspectInstallers(
    root,
    source,
    version,
  )
  const info = await lstat(sums)
  assert(info.isFile() && info.size <= 1024, 'Invalid SHA256SUMS')
  const lines = (await readFile(sums, 'utf8')).split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  assert.deepEqual(
    lines.sort(),
    expected.sort(),
    'SHA256SUMS must match all three installers exactly',
  )
  return installers
}

// The channel publisher signs the final bytes, after native signing. Reuse
// the installed client's parser and public root, never keys from the bundle.
export async function verifyReleaseOffers(
  root,
  source,
  version,
  keys = DESKTOP_OFFER_KEYS,
  expectedRelease,
) {
  const channel = version.includes('-rc.') ? 'rc' : 'stable'
  const directory = join(root, 'offers')
  assert((await lstat(directory)).isDirectory())
  const paths = []
  let shared
  const installers = await verifyInstallers(root, source, version)
  for (const { platform, arch, receipt } of installers) {
    const name = `desktop-${channel}-${platform}-${arch}.json`
    const path = join(directory, name)
    const info = await lstat(path)
    assert(info.isFile() && info.size <= 128 * 1024, `Invalid ${name}`)
    const envelope = await readFile(path, 'utf8')
    const policy = { keys, currentVersion: version, platform, arch }
    const offer = verifyDesktopOffer(envelope, policy, true)
    assert.equal(offer.version, version)
    assert.equal(offer.commit, source)
    if (version === '0.2.10-rc.3') {
      assert.equal(offer.release, 3, 'Unexpected RC3 release counter')
      assert.equal(offer.compatibility.minimumDesktop, version)
      assert.equal(offer.compatibility.maximumDesktopExclusive, null)
      for (const currentVersion of ['0.2.10-rc.1', '0.2.10-rc.2']) {
        assert.throws(
          () =>
            verifyDesktopOffer(envelope, { ...policy, currentVersion }, true),
          /intermediate compatible update/,
        )
      }
    } else {
      assert(
        lt(offer.compatibility.minimumDesktop, version),
        'Invalid automatic update floor',
      )
      if (channel === 'rc' && lt('0.2.10-rc.3', version)) {
        assert(
          !lt(offer.compatibility.minimumDesktop, '0.2.10-rc.3'),
          'Automatic updates require the RC3 baseline',
        )
      }
    }
    if (expectedRelease !== undefined)
      assert.equal(offer.release, expectedRelease)
    assert.equal(offer.archive, receipt.archive)
    assert.equal(offer.size, receipt.size)
    assert.equal(offer.sha256, receipt.sha256)
    if (platform === 'windows')
      assert.equal(offer.publisher.identity, receipt.publisher)
    if (platform === 'macos')
      assert.equal(offer.publisher.identity, receipt.team)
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
  if (process.argv[2] === 'checksums') {
    await writeInstallerChecksums(process.argv[3], source, pkg.version)
  } else {
    const paths = await verifyReleaseOffers(
      process.argv[2],
      source,
      pkg.version,
    )
    console.log(`Verified ${paths.length} Desktop offers for ${source}`)
  }
}
