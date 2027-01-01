import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  copyFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { _electron as electron, expect } from '@playwright/test'
import { sha256 } from '../../desktop/dist/io.js'
import { WslHost, wslLocation, wslWindowsPath } from '../../desktop/dist/wsl.js'
import { cpuEnvironment } from './cpu-environment.mjs'

assert.equal(
  process.platform,
  'win32',
  'Run on the Windows host, not inside WSL',
)
const artifacts = process.env.DINKSTER_WSL_ARTIFACTS
assert(
  artifacts,
  'DINKSTER_WSL_ARTIFACTS must name an owned evidence directory',
)
await mkdir(artifacts, { recursive: true })
const scratch = await mkdtemp(join(resolve(artifacts), 'private-wsl-'))
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const pin = JSON.parse(
  await readFile(
    join(repository, 'packages/desktop/src/environment-tools-release.json'),
    'utf8',
  ),
)
const tools = {
  label: pin.label,
  sha256: pin.manifest.sha256,
  manifest: `https://releases.dinkster.org/tools/${pin.label}/tools-manifest.json`,
  release: `https://releases.dinkster.org/tools/${pin.label}`,
}
const data = join(scratch, 'desktop')
const host = new WslHost(data, tools)
const receipt = {
  distribution: host.distribution,
  data,
  tools,
  result: 'running',
  steps: [],
}
function checkpoint(stage) {
  receipt.stage = stage
  receipt.updatedAt = new Date().toISOString()
  // Windows can terminate this process without running finally or signal handlers.
  // Persist before each operation, including cleanup, rather than only at exit.
  writeFileSync(
    join(scratch, 'receipt.pending'),
    JSON.stringify(receipt, null, 2) + '\n',
  )
  renameSync(join(scratch, 'receipt.pending'), join(scratch, 'receipt.json'))
  appendFileSync(
    join(scratch, 'progress.log'),
    `${receipt.updatedAt} ${stage}\n`,
  )
  console.log(`WSL acceptance: ${stage}`)
}
function retainHomeLog() {
  try {
    copyFileSync(join(data, 'home.log'), join(scratch, 'home.log'))
    copyFileSync(
      join(data, 'logs', 'desktop.log'),
      join(scratch, 'desktop.log'),
    )
  } catch (error) {
    if (error.code !== 'ENOENT') {
      appendFileSync(join(scratch, 'progress.log'), `Home log: ${error}\n`)
    }
  }
}
checkpoint('initializing')
writeFileSync(join(scratch, 'home.log'), '')
const logTimer = setInterval(retainHomeLog, 5000)
logTimer.unref()
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name, value]) =>
      value !== undefined &&
      !/TOKEN|SECRET|PASSWORD|CREDENTIAL|ELECTRON_RUN_AS_NODE|^DINKSTER_|^UV_|^PYTHON|^VIRTUAL_ENV$|^GIT_/i.test(
        name,
      ),
  ),
)
Object.assign(env, {
  HOME: join(scratch, 'home'),
  USERPROFILE: join(scratch, 'home'),
  DINKSTER_HOME: join(scratch, 'home'),
  DINKSTER_DESKTOP_DATA: data,
  XDG_DATA_HOME: join(scratch, 'xdg-data'),
  XDG_CONFIG_HOME: join(scratch, 'xdg-config'),
  XDG_CACHE_HOME: join(scratch, 'xdg-cache'),
  APPDATA: join(scratch, 'app-data'),
  LOCALAPPDATA: join(scratch, 'local-app-data'),
  ...cpuEnvironment,
})
await mkdir(env.DINKSTER_HOME)
await writeFile(
  join(env.DINKSTER_HOME, 'model-settings.json'),
  JSON.stringify({ version: 1, downloadLocation: null, locations: [] }),
)
const homeUrl = 'http://127.0.0.1:3638'
async function homeStopped() {
  try {
    await fetch(`${homeUrl}/supervisor/status`, {
      signal: AbortSignal.timeout(2000),
    })
    return false
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return true
    if (error.cause?.code === 'ECONNRESET') return false
    throw error
  }
}
checkpoint('checking Home port is unused')
assert.equal(
  await homeStopped(),
  true,
  'Leave an existing Home on port 3638 alone',
)
let app
let page

async function finishWslJob(job) {
  let current = job
  let previous
  await expect
    .poll(
      async () => {
        current = await page.evaluate(
          (id) => window.dinksterDesktop.wslJob(id),
          job.id,
        )
        receipt.job = current
        const state = JSON.stringify(current)
        if (state !== previous) {
          checkpoint(
            `job ${current.operation}: ${current.state} ${current.progress.stage}`,
          )
          previous = state
        }
        return current.state
      },
      { timeout: 30 * 60_000 },
    )
    .not.toMatch(/^(running|cancelling)$/)
  if (current.state !== 'completed')
    throw new Error(current.error ?? `WSL job ${current.state}`)
  return current.result
}
let restoreOwner = false
let distributionPrepared = false
async function quit() {
  checkpoint('requesting Desktop quit')
  const closed = app.waitForEvent('close')
  await app
    .evaluate(({ Menu, dialog }) => {
      // An unattended error dialog would hold the lifecycle queue and block cleanup.
      const original = dialog.showMessageBox
      dialog.showMessageBox = async (...args) => {
        if (args[0]?.title !== 'Dinkster could not quit')
          return original(...args)
        console.error('WSL acceptance: Desktop reported a failed Quit')
        return { response: 0, checkboxChecked: false }
      }
      Menu.getApplicationMenu()
        .items[0].submenu.items.find((item) => item.label === 'Quit')
        .click()
    })
    .catch(() => undefined)
  await closed
  app = undefined
  checkpoint('waiting for Home to stop')
  await expect.poll(homeStopped, { timeout: 30_000 }).toBe(true)
}
async function setOwner(owner) {
  await promisify(execFile)(
    'wsl.exe',
    [
      '--distribution',
      host.distribution,
      '--user',
      'root',
      '--cd',
      '/',
      '--exec',
      '/bin/sh',
      '-ec',
      'printf "%s\\n" "$1" > /etc/dinkster-desktop-owner',
      'owner-check',
      owner,
    ],
    { timeout: 30_000, windowsHide: true },
  )
}
try {
  checkpoint('checking host status')
  receipt.initial = await host.status()
  assert.equal(receipt.initial.available, true, receipt.initial.detail)
  assert.equal(
    receipt.initial.ready,
    false,
    'Use a fresh data directory, never an existing private distribution',
  )
  checkpoint('checking existing distributions')
  const { stdout } = await promisify(execFile)(
    'wsl.exe',
    ['--list', '--quiet'],
    { encoding: 'buffer', timeout: 30_000, windowsHide: true },
  )
  const distributions = stdout
    .toString(stdout.includes(0) ? 'utf16le' : 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
  assert.equal(
    distributions.some(
      (name) => name.trim().toLowerCase() === host.distribution.toLowerCase(),
    ),
    false,
    'Never prepare or terminate a pre-existing distribution',
  )
  checkpoint('launching Desktop')
  app = await electron.launch({
    executablePath: process.env.DINKSTER_DESKTOP_EXECUTABLE
      ? resolve(process.env.DINKSTER_DESKTOP_EXECUTABLE)
      : createRequire(join(repository, 'packages/desktop/package.json'))(
          'electron',
        ),
    args: [
      ...(process.env.DINKSTER_DESKTOP_EXECUTABLE
        ? []
        : [join(repository, 'packages/desktop')]),
      `--user-data-dir=${join(scratch, 'chromium')}`,
    ],
    env,
    timeout: 180_000,
  })
  receipt.desktopPid = app.process().pid
  app
    .process()
    .stderr?.on('data', (bytes) =>
      appendFileSync(join(scratch, 'desktop-stderr.log'), bytes),
    )
  app
    .process()
    .once('exit', (code, signal) =>
      appendFileSync(
        join(scratch, 'desktop-stderr.log'),
        `\nDesktop exit: ${code}, signal: ${signal}\n`,
      ),
    )
  checkpoint('waiting for Home window')
  page = await app.firstWindow({ timeout: 180_000 })
  await expect(page).toHaveURL(
    new RegExp(`^${homeUrl.replaceAll('.', '\\.')}[/?]`),
  )
  await expect(page.locator('.dinkster-window-toolbar-host')).toHaveAttribute(
    'data-desktop-chrome',
    '',
  )
  checkpoint('checking native bridge status')
  const initial = await page.evaluate(() => window.dinksterDesktop.wslStatus())
  assert.equal(initial.distribution, host.distribution)
  assert.equal(initial.ready, false)
  distributionPrepared = true
  checkpoint('preparing private distribution')
  receipt.ready = await finishWslJob(
    await page.evaluate(() => window.dinksterDesktop.prepareWsl()),
  )
  assert.equal(receipt.ready.ready, true)
  assert.equal(receipt.ready.distribution, host.distribution)
  assert.equal(
    (await page.evaluate(() => window.dinksterDesktop.wslStatus())).ready,
    true,
  )
  receipt.steps.push(
    'Shared Home native bridge prepared its derived private distribution',
  )

  checkpoint('checking on-demand Linux tools')
  const cache = wslWindowsPath(
    host.distribution,
    `/home/dinkster/tools/${tools.sha256}`,
  )
  await assert.rejects(stat(cache), { code: 'ENOENT' })
  const projectRoot = await page.evaluate(() =>
    window.dinksterDesktop.wslProjectRoot('wsl-check'),
  )
  assert.deepEqual(wslLocation(projectRoot), {
    distribution: host.distribution,
    path: '/home/dinkster/projects/wsl-check',
  })
  receipt.root = projectRoot
  const { python } = JSON.parse(
    await readFile(join(data, 'wsl-context.json'), 'utf8'),
  )
  const guest = pin.artifacts.find(
    (row) => row.name === 'dinkster-tools-linux-x86_64.zip',
  )
  const allocation = resolve(
    wslWindowsPath(host.distribution, python),
    '../../../..',
  )
  assert.equal(dirname(allocation), cache)
  const archive = join(allocation, guest.name)
  receipt.guestTools = {
    name: guest.name,
    size: (await stat(archive)).size,
    sha256: await sha256(archive),
  }
  assert.deepEqual(receipt.guestTools, guest)
  checkpoint('checking cancelled model copy')
  await app.evaluate(({ dialog }) => {
    globalThis.wslOriginalDialog = dialog.showOpenDialog
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
  })
  assert.equal(
    await page.evaluate(() => window.dinksterDesktop.copyWslModels()),
    undefined,
  )
  receipt.cancelledCopy = true
  const source = join(scratch, 'models')
  await mkdir(source)
  const bytes = Buffer.from('Desktop WSL model-copy acceptance\n')
  await writeFile(join(source, 'sentinel.safetensors'), bytes)
  // Select an owned fixture folder without opening a blocking native dialog.
  await app.evaluate(({ dialog }, source) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [source],
    })
  }, source)
  checkpoint('copying model fixture')
  assert.equal(
    await finishWslJob(
      await page.evaluate(() => window.dinksterDesktop.copyWslModels()),
    ),
    '/home/dinkster/models/models',
  )
  checkpoint('checking model bytes and replacement refusal')
  const copied = wslWindowsPath(
    host.distribution,
    '/home/dinkster/models/models/sentinel.safetensors',
  )
  assert.deepEqual(await readFile(copied), bytes)
  assert.deepEqual(await readFile(join(source, 'sentinel.safetensors')), bytes)
  await assert.rejects(
    page
      .evaluate(() => window.dinksterDesktop.copyWslModels())
      .then(finishWslJob),
    /already exists/,
  )
  assert.deepEqual(await readFile(copied), bytes)
  receipt.copy = {
    source,
    destination: copied,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    replacementRefused: true,
  }
  receipt.steps.push(
    'Real Windows-to-WSL copy preserved originals and refused replacement',
  )

  checkpoint('checking ownership revocation during folder choice')
  const revokedSource = join(scratch, 'revoked-models')
  await mkdir(revokedSource)
  await writeFile(join(revokedSource, 'sentinel.safetensors'), bytes)
  await app.evaluate(({ dialog }) => {
    globalThis.wslDialogEntered = false
    dialog.showOpenDialog = () =>
      new Promise((done) => {
        globalThis.wslFinishDialog = done
        globalThis.wslDialogEntered = true
      })
  })
  const pending = page.evaluate(async () => {
    try {
      return { path: await window.dinksterDesktop.copyWslModels() }
    } catch (error) {
      return { error: error.message }
    }
  })
  await expect
    .poll(() => app.evaluate(() => globalThis.wslDialogEntered))
    .toBe(true)
  restoreOwner = true
  checkpoint('replacing distribution owner')
  await setOwner('unrecognized-owner')
  try {
    await app.evaluate(
      (source) =>
        globalThis.wslFinishDialog({ canceled: false, filePaths: [source] }),
      revokedSource,
    )
    const refused = await pending
    if (refused.path) {
      await assert.rejects(finishWslJob(refused.path), /not owned/)
    } else {
      assert.match(refused.error, /not owned/)
    }
    assert.equal(
      (await page.evaluate(() => window.dinksterDesktop.wslStatus())).ready,
      false,
    )
    await assert.rejects(
      page.evaluate(() => window.dinksterDesktop.wslProjectRoot('wsl-check')),
      /not owned/,
    )
    await assert.rejects(
      page
        .evaluate(() => window.dinksterDesktop.prepareWsl())
        .then(finishWslJob),
      /not owned/,
    )
    receipt.ownerReplacementRefused = true
  } finally {
    checkpoint('restoring distribution owner')
    await setOwner(host.distribution)
    restoreOwner = false
  }
  checkpoint('checking restored ownership')
  assert.equal(
    (await page.evaluate(() => window.dinksterDesktop.wslStatus())).ready,
    true,
  )
  assert.deepEqual(await readFile(copied), bytes)
  await assert.rejects(
    stat(
      wslWindowsPath(host.distribution, '/home/dinkster/models/revoked-models'),
    ),
    { code: 'ENOENT' },
  )
  receipt.steps.push(
    'Changed distribution ownership during folder choice denied copy, root and preparation; restored ownership recovered readiness',
  )
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = globalThis.wslOriginalDialog
    delete globalThis.wslOriginalDialog
    delete globalThis.wslFinishDialog
    delete globalThis.wslDialogEntered
  })
  await quit()
  receipt.ownedShutdown = true
  receipt.result = 'pass'
  checkpoint('verification passed')
} catch (error) {
  receipt.result = 'fail'
  receipt.error = {
    name: error.name,
    message: error.message,
    stack: error.stack,
  }
  receipt.failureStage = receipt.stage
  checkpoint('verification failed')
  throw error
} finally {
  retainHomeLog()
  checkpoint('cleanup started')
  if (restoreOwner)
    await setOwner(host.distribution).catch((error) => {
      receipt.restoreError = String(error)
      process.exitCode = 1
    })
  if (app) {
    checkpoint('cleanup restoring dialog')
    await app
      .evaluate(({ dialog }) => {
        if (globalThis.wslOriginalDialog)
          dialog.showOpenDialog = globalThis.wslOriginalDialog
        globalThis.wslFinishDialog?.({ canceled: true, filePaths: [] })
      })
      .catch(() => undefined)
    await quit().catch((error) => {
      receipt.stopError = String(error)
      process.exitCode = 1
      // Playwright close requests graceful Quit again and can wait forever.
      // Only terminate the Electron child we launched, never a Home by port.
      if (app) {
        checkpoint('terminating Desktop after cleanup quit failure')
        app.process().kill()
      }
    })
  }
  if (distributionPrepared) {
    checkpoint('terminating owned distribution')
    await promisify(execFile)('wsl.exe', ['--terminate', host.distribution], {
      timeout: 30_000,
      windowsHide: true,
    }).catch((error) => {
      receipt.terminateError = String(error)
      process.exitCode = 1
    })
  }
  clearInterval(logTimer)
  retainHomeLog()
  if (process.exitCode) receipt.result = 'fail'
  checkpoint('cleanup completed')
  console.log(`WSL acceptance artifacts: ${scratch}`)
}
