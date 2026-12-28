import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { _electron as electron, chromium, expect } from '@playwright/test'
import { cpuEnvironment } from './cpu-environment.mjs'

// Only disposable installed fixtures and a private loopback feed are accepted.
for (const name of [
  'DINKSTER_UPDATE_OLD_EXECUTABLE',
  'DINKSTER_UPDATE_RELEASE',
  'DINKSTER_UPDATE_PROOF_ROOT',
])
  assert(process.env[name], `Set ${name}`)
assert(['linux', 'win32'].includes(process.platform))
if (process.platform === 'win32')
  assert(
    process.env.GITHUB_ACTIONS === 'true' &&
      process.env.RUNNER_ENVIRONMENT === 'github-hosted',
    'NSIS successors require a disposable hosted user',
  )
const executable = resolve(process.env.DINKSTER_UPDATE_OLD_EXECUTABLE)
const feed = resolve(process.env.DINKSTER_UPDATE_RELEASE)
const root = resolve(process.env.DINKSTER_UPDATE_PROOF_ROOT)
const fixture = JSON.parse(await readFile(join(feed, 'fixture.json'), 'utf8'))
assert.equal(fixture.format, 'dinkster.desktop-fixture/1')
assert.equal(fixture.platform, process.platform)
assert.equal(fixture.versions.length, 3)
assert.equal(new Set(fixture.versions).size, 3)
assert(/^[a-f0-9]{40}$/.test(fixture.commit))
assert(
  Number.isInteger(fixture.feedPort) &&
    fixture.feedPort > 0 &&
    fixture.feedPort < 65536,
)
assert(
  Number.isInteger(fixture.debugPort) &&
    fixture.debugPort > 0 &&
    fixture.debugPort < 65536,
)
assert(
  Number.isInteger(fixture.homePort) &&
    fixture.homePort > 0 &&
    fixture.homePort < 65536,
)
const positive = process.env.DINKSTER_UPDATE_POSITIVE === '1'
async function openProject() {
  const canvas = page.getByTestId('graph-canvas')
  const open = page.getByTestId('projects-open').filter({ visible: true })
  await expect(open.or(canvas).first()).toBeVisible({ timeout: 30_000 })
  if (await open.isVisible()) await open.click()
  await expect(canvas).toBeVisible({ timeout: 30_000 })
  await expect(page).toHaveURL(/[?&]dinksterProject=default(?:&|$)/)
}
await mkdir(root)
const platform = process.platform === 'win32' ? 'windows' : 'linux'
const offerName = `desktop-stable-${platform}-x64.json`
const requests = []
const results = []
let completed = false
let active = 'offline'
let online = false
const server = createServer(async (request, response) => {
  const name = new URL(request.url, 'http://127.0.0.1').pathname.slice(1)
  const entry = { name, scenario: active, online, status: 503 }
  requests.push(entry)
  try {
    if (!online) return response.writeHead(503).end()
    assert.equal(basename(name), name)
    const path = join(feed, name === offerName ? `${active}.json` : name)
    const size = (await stat(path)).size
    entry.status = 200
    response.writeHead(200, { 'content-length': size })
    const stream = createReadStream(path)
    stream.on('error', () => response.destroy())
    response.on('close', () => stream.destroy())
    if (active === 'corrupt-bytes' && name !== offerName) {
      let first = true
      stream
        .pipe(
          new Transform({
            transform(chunk, _encoding, done) {
              if (first) {
                chunk[0] ^= 1
                first = false
              }
              done(null, chunk)
            },
          }),
        )
        .pipe(response)
    } else stream.pipe(response)
  } catch {
    entry.status = 404
    response.writeHead(404).end()
  }
})
await new Promise((done, reject) => {
  server.once('error', reject)
  server.listen(fixture.feedPort, '127.0.0.1', done)
})
const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name, value]) =>
      value !== undefined &&
      !/TOKEN|SECRET|PASSWORD|CREDENTIAL|ELECTRON_RUN_AS_NODE|^DINKSTER_|^UV_|^PYTHON|^VIRTUAL_ENV$|^GIT_/i.test(
        name,
      ),
  ),
)
let app
let browser
let env
let data
let page
const homeUrl = `http://127.0.0.1:${fixture.homePort}`
let homePid
let homeInstance
let directory
const readJournal = async () => {
  try {
    return JSON.parse(
      await readFile(
        join(data, 'updates', `stable-${platform}-x64`, 'journal.json'),
        'utf8',
      ),
    )
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}
const update = () =>
  page.evaluate(async () => (await window.dinksterDesktop.info()).update)
async function downloadReviewedUpdate() {
  const reviewed = await update()
  assert.equal(reviewed.state, 'available')
  assert.match(reviewed.offerSha256, /^[a-f0-9]{64}$/)
  await page.evaluate(
    (digest) => window.dinksterDesktop.downloadUpdate(digest),
    reviewed.offerSha256,
  )
}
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
function processExited(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    if (error.code === 'ESRCH') return true
    throw error
  }
}
async function close() {
  if (!app && !browser) return
  if (app) {
    const closed = app.waitForEvent('close', { timeout: 30_000 })
    await app.evaluate(({ app }) => app.quit()).catch(() => undefined)
    await closed
    app = undefined
  } else {
    // Native renderer close, not a signal or a browser-disconnect shortcut.
    for (const context of browser.contexts())
      for (const window of context.pages())
        await window.evaluate(() => window.close()).catch(() => undefined)
    await expect
      .poll(() => browser.isConnected(), { timeout: 30_000 })
      .toBe(false)
    browser = undefined
  }
  await expect.poll(homeStopped, { timeout: 30_000 }).toBe(true)
  if (homePid !== undefined)
    await expect
      .poll(() => processExited(homePid), { timeout: 30_000 })
      .toBe(true)
  await assert.rejects(readFile(join(data, 'engine', 'lifecycle.lock')), {
    code: 'ENOENT',
  })
}
async function launch(version) {
  homePid = undefined
  app = await electron.launch({
    executablePath: executable,
    args: ['--no-sandbox'],
    env,
    timeout: 120_000,
  })
  const runtime = await app.evaluate(({ app }) => ({
    packaged: app.isPackaged,
    version: app.getVersion(),
  }))
  assert.deepEqual(runtime, { packaged: true, version })
  page = await app.firstWindow({ timeout: 120_000 })
  await expect(page).toHaveURL(
    new RegExp(`^${homeUrl.replaceAll('.', '\\.')}[/?]`),
    { timeout: 120_000 },
  )
  await page.waitForFunction(() => !!window.dinksterDesktop)
  const response = await page.request.get(`${homeUrl}/supervisor/status`)
  assert.equal(response.status(), 200)
  const home = await response.json()
  assert.equal(home.role, 'home')
  assert(Number.isSafeInteger(home.supervisor.pid))
  assert.equal(typeof home.instance, 'string')
  assert(home.instance)
  homePid = home.supervisor.pid
  homeInstance = home.instance
}
async function scenario(name, body) {
  active = name
  online = false
  directory = join(root, name)
  await mkdir(directory)
  // Chromium's Unix singleton socket must fit below the kernel path limit.
  const temporary = await mkdtemp(join(tmpdir(), 'du-'))
  env = {
    ...baseEnv,
    DINKSTER_UPDATE_FEED_URL: `http://127.0.0.1:${server.address().port}`,
    DINKSTER_DESKTOP_DATA: join(directory, 'data'),
    HOME: join(directory, 'home'),
    USERPROFILE: join(directory, 'home'),
    XDG_DATA_HOME: join(directory, 'xdg-data'),
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    APPDATA: join(directory, 'roaming'),
    LOCALAPPDATA: join(directory, 'local'),
    ...cpuEnvironment,
    APPIMAGE_EXTRACT_AND_RUN: '1',
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  }
  if (process.platform === 'win32') {
    env.APPDATA = process.env.APPDATA
    env.LOCALAPPDATA = process.env.LOCALAPPDATA
    env.HOME = env.USERPROFILE = process.env.USERPROFILE
    env.DINKSTER_DESKTOP_DATA = join(env.LOCALAPPDATA, 'Dinkster Desktop')
  }
  env.DINKSTER_HOME = join(env.HOME, '.dinkster')
  data = env.DINKSTER_DESKTOP_DATA
  // Refuse existing user data; only these exclusively created roots may move.
  await mkdir(data, { recursive: process.platform !== 'win32' })
  await mkdir(env.DINKSTER_HOME, { recursive: process.platform !== 'win32' })
  await writeFile(join(data, 'update-retains-user-data.txt'), 'retained\n')
  assert(await homeStopped(), 'Leave an existing Home alone')
  try {
    await launch(fixture.versions[0])
    // Keep the startup check from racing manual approval when the feed opens.
    await page.evaluate(() => window.dinksterDesktop.setAutomaticChecks(false))
    await body()
    assert.equal(
      await readFile(join(data, 'update-retains-user-data.txt'), 'utf8'),
      'retained\n',
    )
  } finally {
    await close()
    await rm(temporary, { recursive: true, force: true })
    if (process.platform === 'win32') {
      // The hosted runner's proof directory may be on a different drive.
      for (const source of [data, env.DINKSTER_HOME]) {
        const retained = await mkdtemp(`${source}-${basename(directory)}-`)
        await rename(source, join(retained, 'data'))
      }
    }
  }
}
try {
  for (const name of [
    'bad-signature',
    'unknown-key',
    'wrong-channel',
    'downgrade',
    'incompatible',
    'corrupt-bytes',
    ...(process.platform === 'win32' && !positive ? ['unsigned-platform'] : []),
  ]) {
    await scenario(name, async () => {
      // A failed feed must not delay opening the actual Home document.
      await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
      assert.equal((await update()).state, 'failed')
      assert.equal((await readJournal())?.attempt, undefined)
      online = true
      const firstRequest = requests.length
      await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
      const payload = ['corrupt-bytes', 'unsigned-platform'].includes(name)
      if (payload) {
        assert(
          requests
            .slice(firstRequest)
            .every((entry) => entry.name === offerName),
        )
        await downloadReviewedUpdate()
      }
      assert.equal((await update()).state, 'failed', name)
      assert.equal((await readJournal())?.queued, undefined, name)
      assert.equal((await readJournal())?.attempt, undefined, name)
      const seen = requests.slice(firstRequest)
      assert(
        seen.some((entry) => entry.name === offerName && entry.status === 200),
      )
      if (!payload) assert(seen.every((entry) => entry.name === offerName))
      else {
        assert(
          seen.some(
            (entry) =>
              entry.name === fixture.archives[1].name && entry.status === 200,
          ),
        )
        assert.equal(
          (await readJournal()).highest.release,
          2,
          'The valid offer must authenticate before rejecting archive bytes or native publisher',
        )
      }
      assert.equal(
        await app.evaluate(({ app }) => app.getVersion()),
        fixture.versions[0],
      )
      results.push({ name, refused: true, homePid, status: await update() })
    })
  }
  if (process.platform === 'linux')
    await scenario('staged-offline', async () => {
      active = 'upgrade-b'
      online = true
      await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
      await downloadReviewedUpdate()
      assert.equal((await update()).state, 'ready')
      const staged = await readJournal()
      assert.equal(staged.queued.version, fixture.versions[1])
      assert.equal(staged.attempt, undefined)
      await close()
      online = false
      await launch(fixture.versions[0])
      await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
      assert.equal((await update()).state, 'ready')
      assert.deepEqual(await readJournal(), staged)
      results.push({
        name: 'staged-offline',
        verifiedBytesRetained: true,
        runtimeVersion: fixture.versions[0],
        automaticHandoff: false,
      })
    })
  if (positive)
    await scenario('two-upgrades', async () => {
      for (const [index, version] of fixture.versions.slice(1).entries()) {
        active = index === 0 ? 'upgrade-b' : 'upgrade-c'
        online = true
        await page.evaluate(() => window.dinksterDesktop.checkForUpdates())
        await downloadReviewedUpdate()
        await expect
          .poll(async () => (await update()).state, { timeout: 120_000 })
          .toBe('ready')
        assert.equal((await update()).version, version)
        const staged = await readJournal()
        assert.equal(staged.queued.version, version)
        assert.equal(staged.attempt, undefined)
        const automatic = index === 1
        if (automatic)
          await page.evaluate(() =>
            window.dinksterDesktop.setAutomaticInstall(true),
          )
        await close()
        online = false
        // Normal quit must leave the queued update alone even after opt-in.
        assert.equal((await readJournal()).attempt, undefined)
        if (automatic) {
          app = await electron.launch({
            executablePath: executable,
            args: ['--no-sandbox'],
            env,
            timeout: 120_000,
          })
          await app.waitForEvent('close', { timeout: 120_000 })
        } else {
          await launch(fixture.versions[index])
          await expect.poll(async () => (await update()).state).toBe('ready')
          assert.equal((await readJournal()).attempt, undefined)
          await openProject()
          await page
            .getByTestId('app-shell-editor')
            .getByTestId('settings-button')
            .click({ timeout: 10_000 })
          await page
            .getByRole('button', { name: 'Open Updates', exact: true })
            .click({ timeout: 10_000 })
          await Promise.all([
            app.waitForEvent('close', { timeout: 120_000 }),
            page
              .getByRole('button', { name: 'Restart to update', exact: true })
              .click({ timeout: 10_000 }),
          ])
        }
        app = undefined
        const oldHome = homePid
        const oldInstance = homeInstance
        await expect
          .poll(() => processExited(oldHome), { timeout: 30_000 })
          .toBe(true)
        // A replacement does not inherit Playwright's main-process inspector.
        // The fixture-only loopback CDP endpoint attaches to its real renderer.
        const endpoint = `http://127.0.0.1:${fixture.debugPort}`
        await expect
          .poll(
            async () => {
              try {
                return (await fetch(`${endpoint}/json/version`)).ok
              } catch {
                return false
              }
            },
            { timeout: 120_000 },
          )
          .toBe(true)
        browser = await chromium.connectOverCDP(endpoint)
        await expect
          .poll(
            () =>
              browser
                .contexts()
                .flatMap((context) => context.pages())
                .some((window) => window.url().startsWith(homeUrl)),
            { timeout: 120_000 },
          )
          .toBe(true)
        page = browser
          .contexts()
          .flatMap((context) => context.pages())
          .find((window) => window.url().startsWith(homeUrl))
        await page.waitForFunction(() => !!window.dinksterDesktop)
        assert.equal(
          await page.evaluate(
            async () => (await window.dinksterDesktop.info()).appVersion,
          ),
          version,
        )
        const installedJournal = await readJournal()
        assert.equal(
          (installedJournal.attempt ?? installedJournal.healthy).version,
          version,
        )
        await openProject()
        await expect
          .poll(async () => (await readJournal())?.healthy?.version, {
            timeout: 120_000,
          })
          .toBe(version)
        assert.equal((await readJournal()).attempt, undefined)
        const status = await page.request.get(`${homeUrl}/supervisor/status`)
        const home = await status.json()
        assert.notEqual(home.supervisor.pid, oldHome)
        assert.notEqual(home.instance, oldInstance)
        homePid = home.supervisor.pid
        homeInstance = home.instance
        if (process.platform === 'linux') {
          const digest = createHash('sha256')
            .update(await readFile(executable))
            .digest('hex')
          assert.equal(digest, fixture.archives[index + 1].sha256)
        }
        results.push({
          name: active,
          version,
          healthy: true,
          homePid,
          automatic,
        })
        if (index === 0) {
          await close()
          await launch(version)
        }
      }
    })
  completed = true
} catch (error) {
  await writeFile(
    join(root, 'failure.json'),
    JSON.stringify(
      { error: String(error), active, requests, results },
      null,
      2,
    ),
  )
  throw error
} finally {
  try {
    await close()
    await writeFile(
      join(root, 'result.json'),
      JSON.stringify(
        {
          fixture,
          positive,
          completed,
          twoHealthyUpgrades: completed && positive,
          results,
          requests,
          nativePublisherQualification:
            completed && (process.platform !== 'win32' || positive),
        },
        null,
        2,
      ),
    )
  } finally {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  }
}
