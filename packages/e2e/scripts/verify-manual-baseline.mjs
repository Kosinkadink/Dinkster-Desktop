import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { _electron, expect } from '@playwright/test'
import {
  DESKTOP_OFFER_KEYS,
  verifyDesktopOffer,
} from '../../desktop/src/desktop-offer.ts'
import { verifyFile } from '../../desktop/src/io.ts'
import { verifyMacApp } from '../../desktop/src/mac-update.ts'
import { verifyWindowsExecutable } from '../../desktop/dist/platform-update.js'
import { cpuEnvironment } from './cpu-environment.mjs'
import {
  installedSmokeArgs,
  verifyInstalledLaunch,
} from './installed-smoke.mjs'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'Kosinkadink/Dinkster-Desktop')
const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[
  process.platform
]
const arch = process.arch
const old = process.env.PRIOR_RC
const version = '0.2.10-rc.3'
assert(['0.2.10-rc.1', '0.2.10-rc.2'].includes(old))
assert.equal(process.env.RELEASE_TAG, `desktop-v${version}`)
const root = join(process.env.RUNNER_TEMP, 'manual')
await mkdir(root)
const data = join(root, 'data')
const home = 'http://127.0.0.1:3638'
const channel = `rc-${platform}-${arch}`
const manifest = `desktop-${channel}.json`
const journal = join(data, 'updates', channel, 'journal.json')
const policy = { keys: DESKTOP_OFFER_KEYS, platform, arch }
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/TOKEN|CREDENTIAL|SECRET|PASSWORD|^DINKSTER_|^GIT_|^ELECTRON_|^ACTIONS_/i.test(
          key,
        ),
    ),
  ),
  ...cpuEnvironment,
  DINKSTER_DESKTOP_DATA: data,
  DINKSTER_HOME: join(root, 'home'),
  APPIMAGE_EXTRACT_AND_RUN: '1',
}
await mkdir(env.DINKSTER_HOME)
await writeFile(
  join(env.DINKSTER_HOME, 'model-settings.json'),
  JSON.stringify({ version: 1, downloadLocation: null, locations: [] }),
)
async function acquire(currentVersion, commit, release) {
  const url = `https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v${currentVersion}`
  const response = await fetch(`${url}/${manifest}`, {
    signal: AbortSignal.timeout(60000),
  })
  assert.equal(response.status, 200)
  const envelope = await response.text()
  const offer = verifyDesktopOffer(
    envelope,
    { ...policy, currentVersion },
    true,
  )
  assert.equal(offer.version, currentVersion)
  assert.equal(offer.commit, commit)
  assert.equal(offer.release, release)
  const archive = join(root, offer.archive)
  const download = await fetch(`${url}/${offer.archive}`, {
    signal: AbortSignal.timeout(600000),
  })
  assert.equal(download.status, 200)
  const bytes = Buffer.from(await download.arrayBuffer())
  assert.equal(bytes.length, offer.size)
  await writeFile(archive, bytes, { flag: 'wx' })
  await verifyFile(archive, offer.sha256)
  return { archive, envelope, offer }
}
const prior = old.endsWith('.1')
  ? await acquire(old, 'c256e968e86d8a741f54851d94f6e2a0f0219e44', 1)
  : await acquire(old, 'bda9af22e798bb92f8bcc732f11da225512b0041', 2)
const envelope = await readFile(join(process.env.RUNNER_TEMP, manifest), 'utf8')
const current = {
  envelope,
  offer: verifyDesktopOffer(
    envelope,
    { ...policy, currentVersion: version },
    true,
  ),
}
assert.equal(current.offer.commit, process.env.DESKTOP_SOURCE_COMMIT)
assert.equal(current.offer.release, 3)
assert.equal(current.offer.version, version)
assert.deepEqual(current.offer.publisher, prior.offer.publisher)
assert.equal(current.offer.compatibility.minimumDesktop, version)
assert.equal(current.offer.compatibility.maximumDesktopExclusive, null)
assert.throws(
  () =>
    verifyDesktopOffer(
      current.envelope,
      { ...policy, currentVersion: old },
      true,
    ),
  /intermediate compatible update/,
)
assert.throws(
  () =>
    verifyDesktopOffer(current.envelope, {
      ...policy,
      currentVersion: version,
    }),
  /not newer/,
)

const requests = []
const server = createServer((req, res) => {
  requests.push(req.url)
  if (req.url === `/${manifest}`) res.end(current.envelope)
  else res.writeHead(404).end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
env.DINKSTER_UPDATE_FEED_URL = `http://127.0.0.1:${server.address().port}`
async function install({ archive, offer }) {
  await verifyFile(archive, offer.sha256)
  if (platform === 'windows') {
    await verifyWindowsExecutable(archive, offer.publisher.identity)
    const folder = join(root, 'Dinkster')
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:SETUP_INPUT -ArgumentList @('/S','/currentuser','/NODESKTOPSHORTCUT',"/D=$env:SETUP_DEST") -Wait -PassThru;exit $p.ExitCode`,
      ],
      {
        env: { ...env, SETUP_INPUT: archive, SETUP_DEST: folder },
        timeout: 240000,
      },
    )
    const path = join(folder, 'Dinkster.exe')
    await verifyWindowsExecutable(path, offer.publisher.identity)
    return path
  }
  if (platform === 'macos') {
    const staging = join(root, offer.version)
    await mkdir(staging)
    execFileSync('ditto', ['-x', '-k', archive, staging])
    const candidate = join(staging, 'Dinkster.app')
    const bundle = join(root, 'Dinkster.app')
    await verifyMacApp(candidate, offer.version, offer.publisher.identity)
    await rename(candidate, bundle)
    await verifyMacApp(bundle, offer.version, offer.publisher.identity)
    return join(bundle, 'Contents/MacOS/Dinkster')
  }
  const path = join(root, 'Dinkster.AppImage')
  await copyFile(archive, path)
  await chmod(path, 0o755)
  await verifyFile(path, offer.sha256)
  return path
}
async function stopped() {
  await expect
    .poll(
      async () => {
        try {
          await fetch(home, { signal: AbortSignal.timeout(2000) })
          return false
        } catch (error) {
          return error.cause?.code === 'ECONNREFUSED'
        }
      },
      { timeout: 60000 },
    )
    .toBe(true)
  await assert.rejects(stat(join(data, 'engine', 'lifecycle.lock')), {
    code: 'ENOENT',
  })
}
async function exercise(release, executablePath) {
  await stopped()
  const app = await _electron.launch({
    executablePath,
    env,
    args: installedSmokeArgs(root),
    timeout: 180000,
  })
  try {
    await verifyInstalledLaunch(app, root)
    assert.equal(
      await app.evaluate(({ app }) => app.getVersion()),
      release.offer.version,
    )
    const page = await app.firstWindow({ timeout: 180000 })
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:363[78]\//, {
      timeout: 180000,
    })
    const update = () =>
      page.evaluate(async () => (await window.dinksterDesktop.info()).update)
    await expect
      .poll(async () => (await update()).state, { timeout: 180000 })
      .toBe('failed')
    const status = await update()
    if (platform === 'macos') {
      assert.match(status.detail, /Mac updates require a verified Developer ID/)
      assert.equal(requests.length, 0)
    } else {
      assert(requests.length > 0)
      assert.match(status.detail, /Unable to verify the Desktop update/)
    }
    assert(requests.every((path) => path === `/${manifest}`))
    const pending = await readFile(journal, 'utf8')
      .then(JSON.parse)
      .catch((error) => {
        assert.equal(error.code, 'ENOENT')
      })
    assert(!pending?.queued && !pending?.attempt)
    console.log(release.offer.version, status.state, status.detail, requests)
  } finally {
    await app.close()
    await stopped()
  }
}
try {
  const executable = await install(prior)
  for (const launch of ['first', 'cold']) {
    console.log(launch, old, platform, current.offer.commit)
    requests.length = 0
    await exercise(prior, executable)
    assert(requests.every((path) => path === `/${manifest}`))
  }
} finally {
  server.close()
}
