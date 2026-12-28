import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { openSync } from 'node:fs'
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import { FuseState } from '@electron/fuses/dist/constants.js'
import {
  _electron as electron,
  chromium,
  expect,
  request,
} from '@playwright/test'
import {
  DESKTOP_OFFER_KEYS,
  verifyDesktopOffer,
  desktopOfferDigest,
} from '../../desktop/src/desktop-offer.ts'
import { defaultDataDirectory } from '../../desktop/src/desktop-manager.ts'
import { verifyMacApp } from '../../desktop/src/mac-update.ts'
import { verifyWindowsExecutable } from '../../desktop/dist/platform-update.js'
import {
  installedSmokeArgs,
  verifyInstalledLaunch,
} from './installed-smoke.mjs'
import { generate } from './rc-project.mjs'

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const root = join(process.env.RUNNER_TEMP, 'rc-installed')
const output = join(root, 'evidence')
await mkdir(root)
await mkdir(output)
const home = 'http://127.0.0.1:3638'
await assert.rejects(
  fetch(`${home}/supervisor/status`),
  (error) => error.cause?.code === 'ECONNREFUSED',
)
const data = defaultDataDirectory()
for (const directory of [data, join(homedir(), '.dinkster')])
  await assert.rejects(stat(directory), { code: 'ENOENT' })
const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[
  process.platform
]
const arch = process.arch
const channel = `rc-${platform}-${arch}`
const versions = ['0.2.10-rc.1', '0.2.10-rc.2']
const publicUrl = (version, asset) =>
  `https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v${version}/${asset}`
const offers = []
for (const [index, version] of versions.entries()) {
  const response = await fetch(publicUrl(version, `desktop-${channel}.json`))
  assert(response.ok)
  const envelope = await response.text()
  const offer = verifyDesktopOffer(
    envelope,
    { currentVersion: versions[0], keys: DESKTOP_OFFER_KEYS, platform, arch },
    index === 0,
  )
  assert.equal(offer.version, version)
  assert.equal(offer.release, index + 1)
  assert.equal(offer.commit, process.env[`RC${index + 1}_COMMIT`])
  await writeFile(join(output, `${version}-offer.json`), envelope)
  offers.push(offer)
}
const [first, second] = offers
assert.equal(second.publisher.identity, first.publisher.identity)
assert.equal(first.compatibility.minimumDesktop, '0.2.9')
assert.equal(second.compatibility.minimumDesktop, first.version)
const response = await fetch(publicUrl(first.version, first.archive), {
  signal: AbortSignal.timeout(600000),
})
assert(response.ok)
const archive = join(root, first.archive)
const bytes = Buffer.from(await response.arrayBuffer())
assert.equal(bytes.length, first.size)
assert.equal(createHash('sha256').update(bytes).digest('hex'), first.sha256)
await writeFile(archive, bytes, { mode: 0o755 })
let executablePath = archive
const bundle = join(root, 'Dinkster.app')
if (platform === 'macos') {
  execFileSync('ditto', ['-x', '-k', archive, root])
  if (process.versions.electron) {
    const original = await import('./original-mac.ts')
    await assert.rejects(
      original.verifyMacApp(bundle, first.version),
      (error) => {
        console.log('Original verifier', error.message)
        return error.code === 'EISDIR' && error.path.endsWith('/app.asar')
      },
    )
    const { ShellUpdater } = await import('../../desktop/dist/shell-updater.js')
    const updater = new ShellUpdater({
      target: { setFeedURL() {} },
      dataDirectory: data,
      currentVersion: first.version,
      packaged: true,
      installedMacApp: bundle,
      installedCommit: first.commit,
      installedExecutable: join(bundle, 'Contents/MacOS/Dinkster'),
      diagnostic: console.log,
    })
    await updater.checkAutomatically()
    console.log(
      'Electron',
      process.versions.electron,
      updater.status.state,
      updater.status.detail,
    )
    assert.equal(updater.status.state, 'ready')
    assert.equal(updater.status.offerSha256, desktopOfferDigest(second))
    assert.equal((await updater.check()).state, 'ready')
    await assert.rejects(
      verifyMacApp(bundle, '0.0.0'),
      /bundle identity differs/,
    )
    await writeFile(
      join(output, 'verified.json'),
      JSON.stringify(updater.status),
    )
    process.exit(0)
  }
  await verifyMacApp(bundle, first.version, first.publisher.identity)
  const flags = await getCurrentFuseWire(bundle)
  await writeFile(join(output, 'rc1-fuses.json'), JSON.stringify(flags))
  assert.equal(
    flags[FuseV1Options.EnableNodeCliInspectArguments],
    FuseState.ENABLE,
    'Sealed RC1 does not allow Playwright main-process inspection',
  )
  executablePath = join(bundle, 'Contents/MacOS/Dinkster')
}
if (platform === 'windows') {
  await verifyWindowsExecutable(archive, first.publisher.identity)
  const folder = join(root, 'Dinkster')
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `$p=Start-Process -FilePath $env:RC_INPUT -ArgumentList @('/S','/currentuser','/NODESKTOPSHORTCUT',"/D=$env:RC_DEST") -Wait -PassThru;exit $p.ExitCode`,
    ],
    {
      env: { ...process.env, RC_INPUT: archive, RC_DEST: folder },
      timeout: 180000,
    },
  )
  executablePath = join(folder, 'Dinkster.exe')
  await verifyWindowsExecutable(executablePath, first.publisher.identity)
}
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !/TOKEN|CREDENTIAL|SECRET|PASSWORD|^DINKSTER_|^GIT_|^ELECTRON_/i.test(
        key,
      ),
  ),
)
env.APPIMAGE_EXTRACT_AND_RUN = '1'
env.CUDA_VISIBLE_DEVICES = ''
env.DINKSTER_ACCELERATOR = 'cpu'
const cdp = 'http://127.0.0.1:19231'
let browser
async function attach() {
  await expect
    .poll(
      async () => {
        try {
          return (await fetch(`${cdp}/json/list`)).ok
        } catch {
          return false
        }
      },
      { timeout: 120000 },
    )
    .toBe(true)
  browser = await chromium.connectOverCDP(cdp)
  const context = browser.contexts()[0]
  const window =
    context.pages()[0] ??
    (await context.waitForEvent('page', { timeout: 120000 }))
  await expect(window).toHaveURL(/^http:\/\/127\.0\.0\.1:3638\//, {
    timeout: 180000,
  })
  return window
}
const app =
  platform === 'linux'
    ? undefined
    : await electron.launch({
        executablePath,
        env,
        args: installedSmokeArgs(root),
        timeout: 180000,
      })
if (!app) {
  await assert.rejects(
    fetch(cdp),
    (error) => error.cause?.code === 'ECONNREFUSED',
  )
  const started = spawn(
    executablePath,
    [...installedSmokeArgs(root), '--remote-debugging-port=19231'],
    {
      env,
      stdio: ['ignore', 'ignore', openSync(join(root, 'app.stderr'), 'wx')],
    },
  )
  started.on('exit', (code, signal) =>
    console.log('AppImage exit', code, signal),
  )
  started.unref()
}
if (app)
  await writeFile(
    join(output, 'rc1-launch.json'),
    JSON.stringify(await verifyInstalledLaunch(app, root)),
  )
const page = app ? await app.firstWindow({ timeout: 180000 }) : await attach()
if (app)
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), first.version)
const api = await request.newContext({ timeout: 180000 })
const get = async (path) => {
  const res = await api.get(`${home}/supervisor/${path}`)
  assert.equal(res.status(), 200, await res.text())
  return res.json()
}
await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:3638\//, {
  timeout: 180000,
})
const old = await get('status')
assert.equal(old.role, 'home')
assert(old.instance)
if (platform === 'macos') {
  console.log(
    'Sealed verification',
    await app.evaluate(async ({ app }) => {
      const require = process
        .getBuiltinModule('module')
        .createRequire(process.execPath)
      const path = require('node:path')
      const root = path.resolve(path.dirname(app.getPath('exe')), '..', '..')
      const archive = path.join(root, 'Contents/Resources/app.asar')
      const facts = { root, version: app.getVersion(), path: app.getAppPath() }
      for (const name of ['fs', 'original-fs']) {
        try {
          const fd = await require(name).promises.open(archive, 'r')
          try {
            const buffer = Buffer.alloc(8)
            facts[name] = (await fd.read(buffer, 0, 8, 0)).bytesRead
          } finally {
            await fd.close()
          }
        } catch (error) {
          facts[name] = error.message
        }
      }
      try {
        const { verifyMacApp } = require(
          path.join(archive, 'dist/mac-update.js'),
        )
        await verifyMacApp(root, app.getVersion())
        facts.verification = 'passed'
      } catch (error) {
        facts.verification = error.stack
      }
      return facts
    }),
  )
  const status = () =>
    page.evaluate(async () => (await window.dinksterDesktop.info()).update)
  let state
  await expect
    .poll(
      async () => {
        state = await status()
        console.log(
          'Desktop update',
          state.state,
          state.detail,
          state.downloadedBytes,
        )
        return ['failed', 'ready', 'blocked'].includes(state.state)
      },
      { timeout: 600000, intervals: [5000] },
    )
    .toBe(true)
  if (state.state !== 'ready') {
    const log = await readFile(join(data, 'logs', 'desktop.log'), 'utf8')
    console.log(
      log.split('\n').filter((line) => line.includes('desktop-update-feed')),
    )
    const { verifyPlatformUpdate } = await import(
      '../../desktop/dist/platform-update.js'
    )
    const candidate = join(root, second.archive)
    const download = await fetch(publicUrl(second.version, second.archive))
    assert(download.ok)
    await writeFile(candidate, download.body, { flag: 'wx' })
    assert.equal(
      createHash('sha256')
        .update(await readFile(candidate))
        .digest('hex'),
      second.sha256,
    )
    await verifyPlatformUpdate(
      { offer: second, directory: root, archive: candidate },
      { executable: executablePath, version: first.version, macApp: bundle },
    )
    console.log(
      'Independent verification passed. Retrying discovery explicitly.',
    )
    await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
    const checked = await status()
    console.log('Manual check', checked)
    if (checked.state === 'available')
      await page.evaluate(
        (digest) => window.dinksterDesktop.downloadUpdate(digest),
        checked.offerSha256,
      )
    assert.equal((await status()).state, 'ready')
  }
}
const install = join(root, 'installation')
const variant = { windows: 'win-cpu', linux: 'linux-cpu', macos: 'mac-arm64' }[
  platform
]
const { plan } = await get(
  `setup?root=${encodeURIComponent(install)}&variant=${variant}`,
)
assert.equal(plan.channel, 'stable')
assert.equal(plan.refusal, null)
const start = await api.post(`${home}/supervisor/setup`, {
  data: { planId: plan.id },
})
assert.equal(start.status(), 202, await start.text())
const job = await start.json()
await expect
  .poll(
    async () => {
      const step = await get(`setup/${job.id}`)
      assert(
        !['failed', 'cancelled'].includes(step.state),
        JSON.stringify(step.error),
      )
      return step.state
    },
    { timeout: 1800000, intervals: [3000] },
  )
  .toBe('completed')
const before = await generate(api, home, install, output, first.version)
const open = page.getByTestId('projects-open').filter({ visible: true })
const canvas = page.getByTestId('graph-canvas')
await expect(open.or(canvas).first()).toBeVisible({ timeout: 120000 })
if (await open.isVisible()) await open.click()
await expect(canvas).toBeVisible({ timeout: 120000 })
const journal = async () =>
  JSON.parse(
    await readFile(join(data, 'updates', channel, 'journal.json'), 'utf8'),
  )
const expected = desktopOfferDigest(second)
await expect
  .poll(
    async () => {
      try {
        return (await journal()).queued?.digest
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    },
    { timeout: 600000 },
  )
  .toBe(expected)
await page
  .getByTestId('app-shell-editor')
  .getByTestId('settings-button')
  .click()
await page.getByRole('button', { name: 'Open Updates', exact: true }).click()
const restart = page.getByRole('button', {
  name: 'Restart to update',
  exact: true,
})
await expect(restart).toBeEnabled({ timeout: 60000 })
await page.screenshot({ path: join(output, 'restart.png') })
page.on('pageerror', (error) => console.error(error.message))
assert.equal(
  await page.evaluate(
    async () => (await window.dinksterDesktop.info()).appVersion,
  ),
  first.version,
)
await page.evaluate(() => {
  window.dinksterDesktop.onUpdateRestart(({ phase }) =>
    console.log(`phase: ${phase}`),
  )
})
page.on('console', (message) => {
  if (message.text().startsWith('phase:')) console.log(message.text())
})
const save = page
  .getByRole('dialog', { name: 'Save changes before restarting?' })
  .getByRole('button', { name: 'Save all', exact: true })
if (
  before.engine ===
  'sha256:f4ba1777bbc20e6f133d05bfa1d06f92ed7b39d21db60843007952c4c24408ff'
) {
  const abort = page.waitForEvent('console', {
    predicate: (event) => event.text() === 'phase: abort',
    timeout: 60000,
  })
  await restart.click()
  await abort
  assert.equal((await journal()).queued.digest, expected)
  assert.equal((await get('status')).state, 'ready')
  const stopped = await api.post(`${home}/supervisor/engine/stop`)
  assert.equal(stopped.status(), 200, await stopped.text())
  assert.equal((await stopped.json()).state, 'stopped')
  await page.screenshot({ path: join(output, 'stopped.png') })
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect(restart).toBeEnabled({ timeout: 60000 })
  assert.equal((await journal()).queued.digest, expected)
  console.log('Retrying with Stable 0.0.24 explicitly stopped')
}
// Windows checks the cache, installed publisher and staged installer before exit.
try {
  const closed = (app ?? page).waitForEvent('close', {
    timeout: platform === 'windows' ? 450000 : 180000,
  })
  await restart.click()
  await Promise.race([closed, save.waitFor({ timeout: 20000 }).catch(() => {})])
  if (!page.isClosed() && (await save.isVisible())) {
    await page.screenshot({ path: join(output, 'save.png') })
    await save.click()
  }
  if (!page.isClosed())
    await page.screenshot({ path: join(output, 'waiting.png') }).catch(() => {})
  await closed
} catch (error) {
  await page.screenshot({ path: join(output, 'failed.png') }).catch(() => {})
  await writeFile(join(output, 'journal.json'), JSON.stringify(await journal()))
  throw error
}
let driver
if (platform === 'windows')
  driver = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-File',
      join(import.meta.dirname, 'advance-update-installer.ps1'),
      '-Root',
      root,
    ],
    { env, stdio: 'inherit' },
  )
const leasePath = join(data, 'engine', 'lifecycle.lock')
async function installedOwner() {
  const owner = JSON.parse(await readFile(leasePath, 'utf8'))
  process.kill(owner.pid, 0)
  const log = await readFile(join(data, 'logs', 'desktop.log'), 'utf8')
  const started = log.split('\n').some((line) => {
    try {
      const row = JSON.parse(line)
      return (
        row.event === 'desktop-startup' &&
        row.pid === owner.pid &&
        row.version === second.version
      )
    } catch {
      return false
    }
  })
  assert(started)
  const state = await journal()
  assert.equal((state.attempt ?? state.healthy)?.digest, expected)
  const status = await get('status')
  assert.equal(status.role, 'home')
  assert.notEqual(status.instance, old.instance)
  return { owner, status }
}
if (platform === 'linux') {
  await writeFile(
    join(output, 'after-close.json'),
    JSON.stringify(await journal()),
  )
  assert.equal(
    createHash('sha256')
      .update(await readFile(executablePath))
      .digest('hex'),
    second.sha256,
  )
  await expect
    .poll(
      async () => {
        try {
          return (await installedOwner()).owner.pid > 0
        } catch {
          return false
        }
      },
      { timeout: 120000 },
    )
    .toBe(true)
    .catch(async (error) => {
      const log = await readFile(join(data, 'logs', 'desktop.log'), 'utf8')
      console.log(
        'Lifecycle',
        log
          .split('\n')
          .filter((line) =>
            /desktop-startup|startup-ready|windows-load|navigation-failed|renderer-gone/.test(
              line,
            ),
          ),
      )
      console.log('Journal', await journal())
      console.log(
        'Lease',
        await readFile(join(data, 'engine', 'lifecycle.lock'), 'utf8').then(
          (text) => JSON.parse(text).pid,
          (e) => e.code,
        ),
      )
      console.log(
        'Processes',
        execFileSync('ps', ['-eo', 'pid,ppid,state,comm'], { encoding: 'utf8' })
          .split('\n')
          .filter((line) => /dinkster|appimage|python|relaunch/i.test(line)),
      )
      const stderr = await readFile(join(root, 'app.stderr'), 'utf8')
      console.log(
        'Relaunch',
        stderr
          .split('\n')
          .filter((line) =>
            /relaunch|appimage|fatal|devtools listening|no such file|permission denied|execv/i.test(
              line,
            ),
          )
          .slice(-20),
      )
      throw error
    })
  const { owner, status } = await installedOwner()
  const windows = () =>
    execFileSync('wmctrl', ['-lp'], { encoding: 'utf8', timeout: 10000 })
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[2] === String(owner.pid))
      .map((fields) => fields[0])
  await expect.poll(windows, { timeout: 30000 }).toHaveLength(1)
  const [id] = windows()
  assert.deepEqual((await installedOwner()).owner, owner)
  await writeFile(
    join(output, 'successor.json'),
    JSON.stringify({
      pid: owner.pid,
      version: second.version,
      state: status.state,
      journal: await journal(),
    }),
  )
  execFileSync('wmctrl', ['-ic', id], { timeout: 10000 })
  await expect
    .poll(
      async () => {
        try {
          process.kill(owner.pid, 0)
          return false
        } catch (e) {
          assert.equal(e.code, 'ESRCH')
        }
        return (
          (await stat(leasePath).then(
            () => false,
            (e) => e.code === 'ENOENT',
          )) &&
          (await fetch(`${home}/supervisor/status`, {
            signal: AbortSignal.timeout(2000),
          }).then(
            () => false,
            (e) => e.cause?.code === 'ECONNREFUSED',
          ))
        )
      },
      { timeout: 60000 },
    )
    .toBe(true)
  spawn(
    executablePath,
    [...installedSmokeArgs(root), '--remote-debugging-port=19231'],
    { env, stdio: 'ignore' },
  ).unref()
  const successor = await attach()
  assert.notEqual((await installedOwner()).status.instance, status.instance)
  await successor.screenshot({ path: join(output, 'successor.png') })
  assert.equal(
    await successor.evaluate(
      async () => (await window.dinksterDesktop.info()).appVersion,
    ),
    second.version,
  )
  const select = successor
    .getByTestId('projects-open')
    .filter({ visible: true })
  const editor = successor.getByTestId('graph-canvas')
  await expect(select.or(editor).first()).toBeVisible({ timeout: 120000 })
  console.log('RC2 project picker', await select.isVisible())
  if (await select.isVisible()) await select.click()
  await expect(editor).toBeVisible({ timeout: 120000 })
  await successor.screenshot({ path: join(output, 'reopened.png') })
  await writeFile(
    join(output, 'reopened.json'),
    JSON.stringify(await journal()),
  )
}
await expect
  .poll(
    async () => {
      try {
        await installedOwner()
        return (await journal()).healthy?.digest === expected
      } catch {
        return false
      }
    },
    { timeout: 300000 },
  )
  .toBe(true)
if (platform === 'windows')
  await verifyWindowsExecutable(executablePath, second.publisher.identity)
if (platform === 'linux')
  assert.equal(
    createHash('sha256')
      .update(await readFile(executablePath))
      .digest('hex'),
    second.sha256,
  )
if (platform === 'macos') {
  await verifyMacApp(bundle, second.version, first.publisher.identity)
  // ShipIt relaunches through Launch Services, outside Playwright's process.
  const { pid } = JSON.parse(
    await readFile(join(data, 'engine', 'lifecycle.lock'), 'utf8'),
  )
  assert(Number.isSafeInteger(pid) && pid > 0)
  const command = execFileSync(
    '/bin/ps',
    ['-ww', '-p', String(pid), '-o', 'command='],
    { encoding: 'utf8' },
  ).trim()
  assert(command === executablePath || command.startsWith(`${executablePath} `))
  await writeFile(
    join(output, 'rc2-launch.json'),
    JSON.stringify({
      pid,
      executablePath,
      mockKeychain: command.includes('--use-mock-keychain'),
      profileOverride: command.includes('--user-data-dir'),
      debugger: /--(?:inspect|remote-debugging)/.test(command),
    }),
  )
}
const binding = await get('projects/default/installation')
assert.equal(binding.root, install)
assert.equal(binding.project.uid, before.project)
const after = await generate(
  api,
  home,
  install,
  output,
  second.version,
  first.version,
)
assert.deepEqual(after, before)
await writeFile(
  join(output, 'confirmed.json'),
  JSON.stringify({ before, after, journal: await journal() }, null, 2),
)
await api.dispose()
await browser?.close()
driver?.unref()
