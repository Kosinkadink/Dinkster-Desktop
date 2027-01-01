import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  appendFile,
  chmod,
  mkdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron, expect, request } from '@playwright/test'
import {
  DESKTOP_OFFER_KEYS,
  desktopOfferDigest,
  verifyDesktopOffer,
} from '../../desktop/src/desktop-offer.ts'
import { defaultDataDirectory } from '../../desktop/src/desktop-manager.ts'
import pkg from '../../desktop/package.json' with { type: 'json' }
import { acquirePublicRC } from './public-rc.mjs'
import { verifyWindowsExecutable } from '../../desktop/dist/platform-update.js'
import { verifyMacApp } from '../../desktop/dist/mac-update.js'
import { verifyFile } from '../../desktop/dist/io.js'
import {
  installedSmokeArgs,
  verifyInstalledLaunch,
} from './installed-smoke.mjs'
import { cpuEnvironment } from './cpu-environment.mjs'
import { defaultSelection, generate } from './pair-project.mjs'

assert.equal(process.env.GITHUB_ACTIONS, 'true')
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
assert.equal(process.env.GITHUB_REPOSITORY, 'Kosinkadink/Dinkster-Desktop')
assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
const scenario = process.env.PAIR_SCENARIO
assert(['setup', 'repair', 'candidate'].includes(scenario))
const candidate = scenario === 'candidate'
const mac = process.platform === 'darwin'
const windows = process.platform === 'win32'
const linux = process.platform === 'linux'
assert(mac || windows || (candidate && linux))
const platform = mac ? 'macos' : windows ? 'windows' : 'linux'
const variant = mac ? 'mac-arm64' : windows ? 'win-cpu' : 'linux-cpu'
const arch = process.arch
const root = join(process.env.RUNNER_TEMP, 'private-pair')
// Native installers relaunch without the initial shell environment.
const data = candidate ? defaultDataDirectory() : join(root, 'data')
const json = async (path) => JSON.parse(await readFile(path, 'utf8'))
const report = (message) => {
  console.log(`PAIR: ${message}`)
  return appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`)
}
await report(`### ${platform} ${arch} ${scenario} replacement`)
const channel = `${candidate ? 'rc' : 'stable'}-${platform}-${arch}`
const pair = []
if (candidate) {
  const currentVersion = '0.2.10-rc.3'
  const policy = { keys: DESKTOP_OFFER_KEYS, platform, arch, currentVersion }
  const envelope = join('release-assets', 'offers', `desktop-${channel}.json`)
  const offer = verifyDesktopOffer(await readFile(envelope, 'utf8'), policy)
  assert.equal(offer.version, pkg.version)
  assert.equal(offer.commit, process.env.GITHUB_SHA)
  assert(offer.release > 3)
  const path = join(
    'release-assets',
    windows ? 'release' : `${platform}-release`,
    offer.archive,
  )
  await verifyFile(path, offer.sha256)
  await mkdir(root)
  const prior = await acquirePublicRC(
    root,
    policy,
    currentVersion,
    'c9df3b7792fcb4846a74b2064231bb31100298c1',
    3,
  )
  pair.push(
    { offer: prior.offer, path: prior.archive },
    { offer, path, envelope },
  )
} else {
  const keys = await json(join(root, 'keys.json'))
  for (const i of [0, 1]) {
    const envelope = join(root, `${i}.json`)
    const offer = verifyDesktopOffer(
      await readFile(envelope, 'utf8'),
      { keys, platform, arch, currentVersion: '0.2.11' },
      i === 0,
    )
    assert.equal(offer.version, ['0.2.11', '0.2.12'][i])
    assert.equal(offer.commit, process.env.GITHUB_SHA)
    const path = join(root, offer.version, mac ? 'sealed' : '', offer.archive)
    assert.equal(
      createHash('sha256')
        .update(await readFile(path))
        .digest('hex'),
      offer.sha256,
    )
    pair.push({ offer, path, envelope })
  }
}
const [a, b] = pair
assert.deepEqual(a.offer.publisher, b.offer.publisher)
const expected = desktopOfferDigest(b.offer)
const journal = () => json(join(data, 'updates', channel, 'journal.json'))
const lease = () => json(join(data, 'engine', 'lifecycle.lock'))
const home = 'http://127.0.0.1:3638'
await assert.rejects(fetch(home), (e) => e.cause?.code === 'ECONNREFUSED')
const api = await request.newContext({ timeout: 180000 })
async function get(path) {
  const response = await api.get(`${home}/supervisor/${path}`)
  assert.equal(response.status(), 200)
  return response.json()
}
async function applyPlan(path, planId, jobs) {
  const response = await api.post(`${home}/supervisor/${path}`, {
    data: { planId },
  })
  assert.equal(response.status(), 202)
  const job = await response.json()
  await expect
    .poll(
      async () => {
        const { state } = await get(`${jobs}/${job.id}`)
        assert(!['failed', 'cancelled'].includes(state), `${path} ${state}`)
        return state
      },
      { timeout: 1800000, intervals: [3000] },
    )
    .toBe('completed')
}
async function liveMain(install, snapshot, homeId) {
  const record = await json(join(install, 'runtime', snapshot, 'main.json'))
  assert(homeId && record.homeOwner === homeId)
  assert.equal(record.generation, Number(snapshot))
  assert.equal(record.name, 'main')
  assert(Number.isSafeInteger(record.pid) && record.pid > 1)
  assert(
    Number.isInteger(record.port) && record.port > 0 && record.port <= 65535,
  )
  assert.equal(record.url, `http://127.0.0.1:${record.port}`)
  const response = await api.get(`${record.url}/supervisor/status`, {
    maxRedirects: 0,
  })
  assert.equal(response.status(), 200)
  const status = await response.json()
  assert.equal(status.state, 'ready')
  assert.equal(status.supervisor.pid, record.pid)
  assert(
    record.instance &&
      status.instance === record.instance &&
      status.engine.instance,
  )
  process.kill(record.pid, 0)
  return {
    pid: record.pid,
    supervisor: record.instance,
    engine: status.engine.instance,
  }
}
const requests = []
const server = createServer(async (req, res) => {
  const path =
    req.url === `/desktop-${channel}.json`
      ? b.envelope
      : req.url === `/${b.offer.archive}`
        ? b.path
        : null
  if (!path || req.method !== 'GET') return res.writeHead(404).end()
  requests.push(req.url)
  res.writeHead(200, { 'Content-Length': (await stat(path)).size })
  createReadStream(path).pipe(res)
})
const port = candidate ? 0 : await json(join(root, 'port.json'))
if (!candidate) assert(Number.isInteger(port) && port > 0 && port < 65536)
await new Promise((done, fail) =>
  server.once('error', fail).listen(port, '127.0.0.1', done),
)
const bundle = join(root, 'Dinkster.app')
const folder = join(root, 'Dinkster')
const executablePath = mac
  ? join(bundle, 'Contents/MacOS/Dinkster')
  : windows
    ? join(folder, 'Dinkster.exe')
    : a.path
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/TOKEN|CREDENTIAL|SECRET|PASSWORD|^DINKSTER_|^GIT|^ELECTRON_|^ACTIONS_/i.test(
          name,
        ),
    ),
  ),
  ...cpuEnvironment,
}
env.GITHUB_ACTIONS = process.env.GITHUB_ACTIONS
if (candidate) {
  await assert.rejects(stat(data), { code: 'ENOENT' })
  env.DINKSTER_HOME = join(homedir(), '.dinkster')
  await mkdir(env.DINKSTER_HOME)
  await writeFile(
    join(env.DINKSTER_HOME, 'model-settings.json'),
    JSON.stringify({ version: 1, downloadLocation: null, locations: [] }),
  )
  env.DINKSTER_UPDATE_FEED_URL = `http://127.0.0.1:${server.address().port}`
  if (linux) env.APPIMAGE_EXTRACT_AND_RUN = '1'
}
const ps = (command, extra = {}) =>
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `$ErrorActionPreference='Stop';${command}`],
    { env: { ...env, ...extra }, timeout: 240000 },
  )
async function launch(version) {
  if (mac) await verifyMacApp(bundle, version, a.offer.publisher.identity)
  else if (linux)
    await verifyFile(
      executablePath,
      version === a.offer.version ? a.offer.sha256 : b.offer.sha256,
    )
  else await verifyWindowsExecutable(executablePath, a.offer.publisher.identity)
  const app = await _electron.launch({
    executablePath,
    env,
    args: installedSmokeArgs(root),
    timeout: 180000,
  })
  await verifyInstalledLaunch(app, root)
  assert.equal(await app.evaluate(({ app }) => app.getVersion()), version)
  const page = await app.firstWindow({ timeout: 180000 })
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:363[78]\//, {
    timeout: 180000,
  })
  return { app, page }
}
async function project(page) {
  const open = page.getByTestId('projects-open').filter({ visible: true })
  const editor = page.getByTestId('graph-canvas')
  await expect(open.or(editor).first()).toBeVisible({ timeout: 180000 })
  if (await open.isVisible()) await open.click()
  await expect(editor).toBeVisible({ timeout: 180000 })
}
let driver, observer
try {
  if (mac) execFileSync('ditto', ['-x', '-k', a.path, root])
  else if (linux) await chmod(a.path, 0o755)
  else {
    await verifyWindowsExecutable(a.path, a.offer.publisher.identity)
    ps(
      `$p=Start-Process -FilePath $env:PAIR_INPUT -ArgumentList @('/S','/currentuser','/NODESKTOPSHORTCUT',"/D=$env:PAIR_DEST") -Wait -PassThru;exit $p.ExitCode`,
      { PAIR_INPUT: a.path, PAIR_DEST: folder },
    )
  }
  const { app, page } = await launch(a.offer.version)
  await report(`Installed and verified A: ${a.offer.sha256}`)
  const old = await get('status')
  assert(old.instance)
  const install = join(root, 'installation')
  const { plan } = await get(
    `setup?root=${encodeURIComponent(install)}&variant=${variant}`,
  )
  assert.equal(plan.channel, 'stable')
  assert.equal(plan.refusal, null)
  await applyPlan('setup', plan.id, 'setup')
  const current = async () =>
    (await readFile(join(install, 'current'), 'utf8')).trim()
  let snapshot = await current()
  async function verifyBuild(snapshot) {
    assert.match(snapshot, /^[1-9][0-9]*$/)
    const build = join(install, 'builds', snapshot)
    const installed = await json(join(build, 'build.json'))
    assert.equal(installed.engine.release, plan.engineRelease)
    assert.equal(installed.variant, variant)
    const venv = windows ? 'Scripts/python.exe' : 'bin/python'
    const shared = join(build, 'inference', 'shared-inference', venv)
    const interpreters = [
      join(build, 'python', windows ? 'python.exe' : 'bin/python3'),
    ]
    const { names } = await defaultSelection(build, installed.engine.release)
    for (const pack of names) {
      assert.match(pack, /^[a-z0-9][a-z0-9_-]*$/)
      interpreters.push(join(build, 'packs', pack, venv))
    }
    if (
      await stat(shared).catch((e) => {
        assert.equal(e.code, 'ENOENT')
        return null
      })
    )
      interpreters.push(shared)
    let checked = false
    for (const python of interpreters) {
      const probe = JSON.parse(
        execFileSync(
          python,
          ['-IB', join(import.meta.dirname, 'cpu-visibility.py')],
          { env, timeout: 120000 },
        ),
      )
      assert.equal(probe.visibility, cpuEnvironment.CUDA_VISIBLE_DEVICES)
      if (probe.torch) {
        assert.equal(probe.cudaDevices, 0)
        checked = true
      }
      console.log('CPU check', probe.torch, probe.cudaDevices)
    }
    assert(checked, 'No installed Torch interpreter verified')
    await report(
      'Installed Torch reported zero CUDA devices and no CUDA access.',
    )
  }
  await verifyBuild(snapshot)
  const before = await generate(api, home, install, root, a.offer.version)
  assert.equal(before.environment.snapshot, snapshot)
  assert.equal(before.engine, plan.engineRelease)
  await report(`Generated first PNG with ${before.packs.length} packs.`)
  await project(page)
  await expect
    .poll(async () => (await journal().catch(() => null))?.queued?.digest, {
      timeout: 600000,
    })
    .toBe(expected)
  await report(`Staged B: ${b.offer.sha256}`)
  if (candidate) {
    assert.equal(requests[0], `/desktop-${channel}.json`)
    assert(requests.includes(`/${b.offer.archive}`))
    const staged = join(data, 'updates', channel, expected)
    assert.deepEqual(
      await readFile(join(staged, 'offer.json')),
      await readFile(b.envelope),
    )
    await verifyFile(join(staged, b.offer.archive), b.offer.sha256)
    await report(`Automatic discovery and download: ${requests.join(', ')}`)
  }
  let replacement
  if (scenario === 'repair') {
    const prior = await liveMain(install, snapshot, old.homeId)
    const { plan: repair } = await get(
      `installations/repair?root=${encodeURIComponent(install)}`,
    )
    assert(repair.id && !repair.refusal && repair.operation === 'repair')
    assert.equal(repair.root, install)
    assert.equal(String(repair.current), snapshot)
    await applyPlan('installations/repair', repair.id, 'installations/jobs')
    await expect
      .poll(
        async () => {
          const status = await get('status')
          assert.equal(status.homeId, old.homeId)
          return status.state
        },
        { timeout: 180000 },
      )
      .toBe('ready')
    snapshot = await current()
    assert(Number(snapshot) > Number(before.environment.snapshot))
    assert.match(snapshot, /^[1-9][0-9]*$/)
    await verifyFile(
      join(install, 'builds', snapshot, 'dinkster.lock'),
      before.lockSha256,
    )
    assert.throws(() => process.kill(prior.pid, 0), { code: 'ESRCH' })
    replacement = await liveMain(install, snapshot, old.homeId)
    assert.notEqual(replacement.pid, prior.pid)
    assert.notEqual(replacement.supervisor, prior.supervisor)
    assert.notEqual(replacement.engine, prior.engine)
    await report(
      `Repair replaced snapshot ${before.environment.snapshot} with ${snapshot} and retained the Home owner and pack lock.`,
    )
    await project(page)
  }
  await page
    .getByTestId('app-shell-editor')
    .getByTestId('settings-button')
    .click()
  const hub = page.getByRole('button', { name: 'Open Updates', exact: true })
  const restart = page.getByRole('button', {
    name: 'Restart to update',
    exact: true,
  })
  await expect(hub.or(restart).first()).toBeVisible({ timeout: 60000 })
  if (await hub.isVisible()) await hub.click()
  await expect(restart).toBeEnabled({ timeout: 60000 })
  const manualStop =
    before.engine ===
    'sha256:f4ba1777bbc20e6f133d05bfa1d06f92ed7b39d21db60843007952c4c24408ff'
  if (manualStop) {
    assert.equal(scenario, 'setup')
    const stopped = await api.post(`${home}/supervisor/engine/stop`)
    assert.equal((await stopped.json()).state, 'stopped')
    await report('Older Stable engine explicitly stopped before replacement.')
  }
  const started = Date.now()
  const trace = (step) =>
    console.log(`PAIR: +${Date.now() - started}ms ${step}`)
  await page.evaluate(() => {
    window.dinksterDesktop.onUpdateRestart(({ phase }) =>
      console.log(`restart:${phase}`),
    )
    window.dinksterDesktop.onInfo(({ update }) =>
      console.log(`update:${update.state}`),
    )
  })
  let blocked = false
  page.on('console', (event) => {
    const text = event.text()
    if (
      /^(restart:(prepare|confirm|save|commit|abort)|update:(installing|blocked|failed))$/.test(
        text,
      )
    ) {
      trace(text)
      if (text === 'update:blocked') blocked = true
    }
  })
  // On Windows Playwright returns cmd.exe, which can outlive Electron.
  const owner = await app.evaluate(() => process.pid)
  assert.equal(owner, (await lease()).pid)
  if (windows) {
    observer = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `$ErrorActionPreference='Stop'
         $p=Get-Process -Id ${owner}
         if ($p.Path -ne $env:PAIR_EXE) { throw 'Wrong Desktop owner' }
         $null=$p.Handle
         [Console]::WriteLine('ready')
         if (!$p.WaitForExit(660000) -or $p.ExitCode -ne 0) { exit 1 }
         exit 0`,
      ],
      { env: { ...env, PAIR_EXE: executablePath } },
    )
    await expect
      .poll(() => observer.stdout.read()?.toString().trim(), { timeout: 30000 })
      .toBe('ready')
  }
  const child = observer ?? app.process()
  if (mac) assert.equal(child.pid, owner)
  app.once('close', () => trace('Electron transport closed'))
  const save = page
    .getByRole('dialog', { name: 'Save changes before restarting?' })
    .getByRole('button', { name: 'Save all', exact: true })
  let enginePid
  if (!manualStop) {
    const running = await get('status')
    assert.equal(running.state, 'ready')
    assert.equal(running.open.root, install)
    assert.equal(running.open.engine, 'main')
    assert.equal(running.homeId, old.homeId)
    const live = await liveMain(install, snapshot, old.homeId)
    if (replacement) assert.deepEqual(live, replacement)
    enginePid = live.pid
    assert.notEqual(enginePid, owner)
    trace('Installed engine running at Restart')
  }
  await restart.click()
  try {
    await expect
      .poll(
        async () => {
          if (blocked || child.exitCode !== null || child.signalCode !== null)
            return true
          if (!page.isClosed() && (await save.isVisible().catch(() => false))) {
            trace('Confirming save of the disposable project')
            await save.click({ timeout: 10000 })
          }
          return false
        },
        { timeout: 600000, intervals: [500, 1000] },
      )
      .toBe(true)
    assert.equal(child.exitCode, 0)
    assert.throws(() => process.kill(owner, 0), { code: 'ESRCH' })
    if (!manualStop) {
      assert.throws(() => process.kill(enginePid, 0), { code: 'ESRCH' })
      trace('Original engine exited with Desktop')
    }
    assert.equal((await journal()).attempt?.digest, expected)
  } catch (error) {
    const update = await Promise.race([
      page
        .evaluate(async () => (await window.dinksterDesktop.info()).update)
        .catch(() => null),
      delay(5000, null, { ref: false }),
    ])
    // Report only known categories. Errors can contain paths, tokens and command lines.
    const reason = [
      'Home is busy',
      'Home update preparation expired',
      'Home update identity',
      'The owned Home update session was lost',
      'The owned Home update connection closed',
      'Home refused',
      'The owned Home child did not exit',
      'Home update abort',
      'A Desktop window',
      'A Desktop document',
      'Desktop restart was postponed',
      'Local NSIS readiness timed out',
      'NSIS',
      'The local NSIS offer',
      'Windows update publisher',
      'Command failed',
      'Cannot find channel',
      'No published versions',
      'New version',
      'net::',
      'ENOENT',
      'EPERM',
      'EACCES',
    ].find((prefix) => update?.detail?.startsWith(prefix))
    trace(
      `Blocked=${blocked} reason=${reason ?? 'unknown'} exit=${child.exitCode} lease=${(await lease().catch(() => null))?.pid === owner} handoff=${(await journal()).attempt?.digest === expected}`,
    )
    throw error
  }
  await report('A closed after Restart to update.')
  if (windows)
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
  let pid, instance
  let installerSeen = false
  await expect
    .poll(
      async () => {
        if (windows && !installerSeen) {
          const installers = await json(
            join(root, 'installer-processes.json'),
          ).catch(() => [])
          if (installers.length) {
            trace('Assisted installer detected')
            installerSeen = true
          }
        }
        try {
          pid = (await lease()).pid
          process.kill(pid, 0)
          const lines = (
            await readFile(join(data, 'logs', 'desktop.log'), 'utf8')
          )
            .split('\n')
            .flatMap((line) => {
              try {
                return [JSON.parse(line)]
              } catch {
                return []
              }
            })
          if (
            !lines.some(
              (row) =>
                row.pid === pid &&
                row.event === 'desktop-startup' &&
                row.version === b.offer.version,
            ) ||
            !lines.some(
              (row) => row.pid === pid && row.event === 'windows-loaded',
            )
          )
            return false
          instance = (await get('status')).instance
          const state = await journal()
          return (
            !!instance &&
            instance !== old.instance &&
            (state.attempt ?? state.healthy)?.digest === expected
          )
        } catch {
          return false
        }
      },
      { timeout: 600000 },
    )
    .toBe(true)
  assert.equal((await lease()).pid, pid)
  assert(Number.isSafeInteger(pid) && pid > 1)
  if (mac && !candidate) {
    assert.equal(
      await readFile(join(root, `mock-${pid}`), 'utf8'),
      b.offer.version,
    )
    await report('Successor enabled mock Keychain before loading Desktop.')
  }
  await report(
    'Native successor opened the window and acquired a new Home instance.',
  )
  if (mac)
    execFileSync(
      '/usr/bin/swift',
      [
        '-e',
        `import AppKit; guard let app = NSRunningApplication(processIdentifier: ${pid}), app.bundleIdentifier == "com.dinkster.desktop", app.bundleURL?.resolvingSymlinksInPath() == URL(fileURLWithPath: CommandLine.arguments[1]).resolvingSymlinksInPath(), app.terminate() else { exit(1) }`,
        bundle,
      ],
      { timeout: 90000 },
    )
  else if (linux) {
    const windowsForOwner = () =>
      execFileSync('wmctrl', ['-lp'], { encoding: 'utf8', timeout: 10000 })
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((fields) => fields[2] === String(pid))
        .map((fields) => fields[0])
    await expect.poll(windowsForOwner, { timeout: 30000 }).toHaveLength(1)
    const [id] = windowsForOwner()
    assert.equal((await lease()).pid, pid)
    execFileSync('wmctrl', ['-ic', id], { timeout: 10000 })
  } else
    ps(
      `$p=Get-Process -Id ${pid};if($p.Path -ne $env:PAIR_EXE -or !$p.CloseMainWindow()){throw 'Wrong successor'}`,
      { PAIR_EXE: executablePath },
    )
  await expect
    .poll(
      async () => {
        try {
          process.kill(pid, 0)
          return false
        } catch (e) {
          assert.equal(e.code, 'ESRCH')
        }
        return (
          !(await lease().catch((e) => {
            assert.equal(e.code, 'ENOENT')
            return null
          })) &&
          (await fetch(home).then(
            () => false,
            (e) => e.cause?.code === 'ECONNREFUSED',
          ))
        )
      },
      { timeout: 120000 },
    )
    .toBe(true)
  const cold = await launch(b.offer.version)
  assert.notEqual((await get('status')).instance, instance)
  await report('Verified the installed B signature and cold launch.')
  await project(cold.page)
  await expect
    .poll(async () => (await journal()).healthy?.digest, { timeout: 600000 })
    .toBe(expected)
  if (replacement) await verifyBuild(snapshot)
  const after = await generate(
    api,
    home,
    install,
    root,
    b.offer.version,
    a.offer.version,
  )
  assert.deepEqual(after, {
    ...before,
    environment: { ...before.environment, snapshot },
  })
  if (candidate) {
    const first = await json(join(root, `${a.offer.version}.json`))
    const last = await json(join(root, `${b.offer.version}.json`))
    assert.notEqual(first.result.jobId, last.result.jobId)
    for (const { result } of [first, last]) {
      assert(result.executed.length > 0 && result.cached.length === 0)
    }
  }
  await cold.app.close()
  await report(
    JSON.stringify({
      platform,
      arch,
      commit: b.offer.commit,
      from: a.offer.sha256,
      to: b.offer.sha256,
      healthy: expected,
      engine: after.engine,
      scenario,
      snapshot,
      manualStop,
      lock: after.lockSha256,
      packs: after.packs.length,
      retained: true,
    }),
  )
} finally {
  observer?.kill()
  driver?.kill()
  server.close()
  await api.dispose()
  if (!candidate) await unlink(join(root, 'runner-only'))
}
