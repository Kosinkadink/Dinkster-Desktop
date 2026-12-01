// Exercise the real process-owned page, native window and tray lifecycle.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron, expect as baseExpect } from '@playwright/test'

const expect = baseExpect.configure({ timeout: 30_000 })
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
assert(process.env.DINKSTER_DESKTOP_VERIFY_ROOT, 'Set a new evidence directory')
const root = resolve(process.env.DINKSTER_DESKTOP_VERIFY_ROOT)
await mkdir(root)
const scratch = join(root, 'scratch')
const homeUrl = 'http://127.0.0.1:3638'
try {
  await fetch(`${homeUrl}/supervisor/status`, {
    signal: AbortSignal.timeout(2000),
  })
  throw new Error('Port 3638 is occupied; leave the existing process alone')
} catch (error) {
  if (error.cause?.code !== 'ECONNREFUSED') throw error
}
const chrome = JSON.parse(
  await readFile(
    join(repository, 'packages/app/dist/site/desktop-chrome.json'),
    'utf8',
  ),
)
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
  XDG_DATA_HOME: join(scratch, 'xdg-data'),
  XDG_CONFIG_HOME: join(scratch, 'xdg-config'),
  LOCALAPPDATA: join(scratch, 'local-app-data'),
  APPDATA: join(scratch, 'app-data'),
  DINKSTER_HOME: join(scratch, 'home'),
  DINKSTER_DESKTOP_DATA: join(scratch, 'desktop'),
  CUDA_VISIBLE_DEVICES: '',
  DINKSTER_ACCELERATOR: 'cpu',
  TMPDIR: tmpdir(),
})
await mkdir(env.DINKSTER_HOME, { recursive: true })
await writeFile(
  join(env.DINKSTER_HOME, 'model-settings.json'),
  JSON.stringify({ version: 1, downloadLocation: null, locations: [] }),
)
const require = createRequire(join(repository, 'packages/desktop/package.json'))
const results = []
let app
let page
let electronProcess
let desktopPid
let homePid
let stdout = ''
let stderr = ''
const processEvents = []
const errors = []
const nativeMouse = join(root, 'native-window-mouse.exe')
const nativeFocusSession = `desktop-native-focus-${process.pid}`
let nativeFocusTrace = false
try {
  if (process.platform === 'win32') {
    const preparation = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(
          dirname(fileURLToPath(import.meta.url)),
          'native-window-mouse.ps1',
        ),
        '-OutputPath',
        nativeMouse,
      ],
      { windowsHide: true, timeout: 30_000 },
    )
    results.push({
      name: 'native-input-preparation',
      output: preparation.toString(),
    })
    nativeFocusTrace = true
    execFileSync(
      'logman.exe',
      [
        'start',
        nativeFocusSession,
        '-ets',
        '-p',
        'Microsoft-Windows-Win32k',
        '0x22000',
        '5',
        '-o',
        join(root, 'native-focus.etl'),
      ],
      { windowsHide: true, timeout: 30_000 },
    )
  }
  // Hold load completion so real renderer IPC overlaps window restoration.
  const metadata = JSON.parse(
    await readFile(join(repository, 'packages/desktop/package.json'), 'utf8'),
  )
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ ...metadata, main: 'startup-entry.mjs' }),
  )
  const startupEntry = join(root, 'startup-entry.mjs')
  await writeFile(
    startupEntry,
    `import { app, BrowserWindow, ipcMain } from 'electron'
import { appendFileSync } from 'node:fs'
import { HomeProcess } from ${JSON.stringify(pathToFileURL(join(repository, 'packages/desktop/dist/home-process.js')).href)}
import { EnvironmentClient } from ${JSON.stringify(pathToFileURL(join(repository, 'packages/desktop/dist/environment.js')).href)}
const trace = (event, details = {}) => appendFileSync(${JSON.stringify(join(root, 'shutdown.log'))}, JSON.stringify({ time: Date.now(), event, ...details }) + '\\n')
app.on('browser-window-created', (_event, window) => {
  for (const event of ['focus', 'blur', 'move', 'closed'])
    window.on(event, () => trace('window-' + event, { id: window.id }))
})
for (const [prototype, method, name] of [[HomeProcess.prototype, 'stop', 'home-stop'], [EnvironmentClient.prototype, 'dispose', 'environment-dispose']]) {
  const original = prototype[method]
  prototype[method] = async function (...args) {
    const child = name === 'home-stop' ? this.started?.child : undefined
    trace(name + '-started', { pid: child?.pid, exitCode: child?.exitCode, signal: child?.signalCode })
    for (const event of ['exit', 'close']) child?.once(event, (code, signal) => trace('home-process-' + event, { pid: child.pid, code, signal }))
    try { const value = await original.apply(this, args); trace(name + '-finished'); return value }
    catch (error) { trace(name + '-failed', { message: String(error) }); throw error }
  }
}
const destroy = BrowserWindow.prototype.destroy
BrowserWindow.prototype.destroy = function (...args) {
  trace('window-destroy-started', { id: this.id })
  const value = destroy.apply(this, args)
  trace('window-destroy-finished')
  return value
}
const exit = app.exit
app.exit = function (...args) { trace('app-exit', { code: args[0] }); return exit.apply(this, args) }
process.on('exit', code => trace('process-exit', { code }))
app.setAppPath(${JSON.stringify(join(repository, 'packages/desktop'))})
const load = BrowserWindow.prototype.loadURL
BrowserWindow.prototype.loadURL = async function (url, ...args) {
  const loaded = await load.call(this, url, ...args)
  if (new URL(url).searchParams.get('dinksterWindow') === 'primary') {
    BrowserWindow.prototype.loadURL = load
    await new Promise(resolve => { globalThis.releaseStartup = resolve })
  }
  return loaded
}
await import(${JSON.stringify(pathToFileURL(join(repository, 'packages/desktop/dist/entry.js')).href)})
const open = ipcMain._invokeHandlers.get('desktop:open-project-window')
ipcMain.removeHandler('desktop:open-project-window')
ipcMain.handle('desktop:open-project-window', (event, ...args) => {
  globalThis.startupRequestSeen = true
  return open(event, ...args)
})
`,
  )
  app = await electron.launch({
    executablePath: require('electron'),
    args: [
      '--no-sandbox',
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      `--user-data-dir=${join(scratch, 'chromium')}`,
      root,
    ],
    env,
    timeout: 180_000,
  })
  electronProcess = app.process()
  electronProcess.stdout.on('data', (data) => {
    stdout = (stdout + data).slice(-262144)
  })
  electronProcess.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-262144)
  })
  for (const event of ['exit', 'close']) {
    electronProcess.on(event, (code, signal) =>
      processEvents.push({ time: Date.now(), event, code, signal }),
    )
  }
  app.on('close', () =>
    processEvents.push({ time: Date.now(), event: 'playwright-close' }),
  )
  desktopPid = await app.evaluate(() => process.pid)
  page = await app.firstWindow({ timeout: 180_000 })
  page.on('pageerror', (error) => errors.push(error.message))
  await expect
    .poll(() => app.evaluate(() => typeof globalThis.releaseStartup))
    .toBe('function')
  await page.evaluate(() => {
    globalThis.startupWindowRequest =
      window.dinksterDesktop.openProjectWindow('default')
  })
  await expect
    .poll(() => app.evaluate(() => globalThis.startupRequestSeen))
    .toBe(true)
  await app.evaluate(() => globalThis.releaseStartup())
  await page.evaluate(() => globalThis.startupWindowRequest)
  await expect
    .poll(() =>
      app.evaluate(
        ({ Menu }) =>
          !!Menu.getApplicationMenu()?.getMenuItemById('desktop-projects'),
      ),
    )
    .toBe(true)
  assert.equal(
    app.windows().length,
    2,
    'Startup must not duplicate a workspace',
  )
  const startupWorkspace = app.windows().find((candidate) => candidate !== page)
  await expect(startupWorkspace).toHaveURL(/dinksterProject=default/)
  await app.evaluate(({ BrowserWindow }, url) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL() === url)
      .close()
  }, startupWorkspace.url())
  await expect.poll(() => app.windows().length).toBe(1)
  results.push({ name: 'open-workspace-during-startup' })
  await expect(page).toHaveURL(
    new RegExp(`^${homeUrl.replaceAll('.', '\\.')}[/?]`),
  )
  const bar = page.locator('.dinkster-window-toolbar-host')
  await expect(bar).toHaveAttribute('data-desktop-chrome', '')
  await expect(page.locator('button').first()).toBeVisible()
  const bridge = await page.evaluate(async () => ({
    locale: await window.dinksterDesktop.locale(),
    info: await window.dinksterDesktop.info(),
    projects: typeof window.dinksterProjects,
    library: typeof window.dinksterLibrary,
    context: await window.dinksterDesktop.windowContext(),
  }))
  assert(bridge.locale.length > 0)
  assert(bridge.info.appVersion.length > 0)
  assert.equal(bridge.projects, 'undefined')
  assert.equal(bridge.library, 'undefined')
  assert.equal(bridge.context.id, 'primary')
  const status = await fetch(`${homeUrl}/supervisor/status`).then((response) =>
    response.json(),
  )
  homePid = status.supervisor?.pid
  assert.equal(status.role, 'home')
  assert.equal(status.frontend, join(repository, 'packages/app/dist'))
  results.push({
    name: 'process-owned-startup',
    bridge,
    status,
    url: page.url(),
  })

  if (process.platform !== 'win32') {
    const wslStatus = await page.evaluate(() =>
      window.dinksterDesktop.wslStatus(),
    )
    assert.equal(wslStatus.available, false)
    assert.equal(wslStatus.ready, false)
    const preparation = await page.evaluate(() =>
      window.dinksterDesktop.prepareWsl(),
    )
    await expect
      .poll(() =>
        page.evaluate(
          (id) => window.dinksterDesktop.wslJob(id),
          preparation.id,
        ),
      )
      .toMatchObject({
        state: 'failed',
        error: expect.stringMatching(/Windows x64/),
      })
    await assert.rejects(
      page.evaluate(() =>
        window.dinksterDesktop.wslProjectRoot('native-window-check'),
      ),
      /Windows x64/,
    )
    await app.evaluate(({ dialog }) => {
      globalThis.originalOpenDialog = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
    })
    try {
      assert.equal(
        await page.evaluate(() => window.dinksterDesktop.copyWslModels()),
        undefined,
      )
    } finally {
      await app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = globalThis.originalOpenDialog
        delete globalThis.originalOpenDialog
      })
    }
    results.push({ name: 'wsl-unavailable-through-home', status: wslStatus })
  }

  const state = () =>
    app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().startsWith('http://127.0.0.1:3638/'),
      )
      return {
        bounds: window.getBounds(),
        content: window.getContentBounds(),
        focused: window.isFocused(),
        visible: window.isVisible(),
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        pid: process.pid,
        buttons:
          process.platform === 'darwin'
            ? window.getWindowButtonPosition()
            : null,
        handle:
          process.platform === 'win32'
            ? window.getNativeWindowHandle().readBigUInt64LE().toString()
            : '',
      }
    })
  const setWindow = (action) =>
    app.evaluate(({ BrowserWindow, screen }, action) => {
      const window = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().startsWith('http://127.0.0.1:3638/'),
      )
      window.show()
      window.focus()
      if (action === 'maximize') window.maximize()
      if (action === 'restore') window.unmaximize()
      if (action === 'fullscreen') window.setFullScreen(true)
      if (action === 'leave-fullscreen') window.setFullScreen(false)
      if (action === 'size') {
        const area = screen.getPrimaryDisplay().workArea
        window.setBounds({
          x: area.x + 40,
          y: area.y + 40,
          width: Math.min(1120, area.width - 140),
          height: Math.min(760, area.height - 140),
        })
      }
    }, action)
  async function capture(name) {
    const png = await app.evaluate(async ({ desktopCapturer, screen }) => {
      const display = screen.getPrimaryDisplay()
      const sources = await desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: {
          width: display.size.width * display.scaleFactor,
          height: display.size.height * display.scaleFactor,
        },
      })
      return sources[0].thumbnail.toPNG().toString('base64')
    })
    await writeFile(join(root, `${name}.png`), Buffer.from(png, 'base64'))
  }
  async function check(name, fullscreen = false) {
    await expect
      .poll(() => bar.evaluate((element) => element.dataset.theme))
      .toBe(
        await page.evaluate(
          () => document.documentElement.dataset.theme ?? 'dark',
        ),
      )
    let measured
    let window
    await expect(async () => {
      measured = await bar.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        const overlay = navigator.windowControlsOverlay
        const area = overlay?.visible
          ? overlay.getTitlebarAreaRect()
          : undefined
        return {
          top: rect.top,
          height: rect.height,
          platform: element.dataset.platform,
          paddingLeft: parseFloat(style.paddingLeft),
          paddingRight: parseFloat(style.paddingRight),
          overlay: area && {
            x: area.x,
            width: area.width,
            height: area.height,
          },
          innerWidth,
          paddingTop: getComputedStyle(document.body).paddingTop,
          topInBar: element.contains(
            document.elementFromPoint(innerWidth / 2, 1),
          ),
        }
      })
      assert.equal(measured.top, 0)
      assert.equal(measured.height, chrome.native.overlay.dark.height)
      assert.equal(measured.paddingTop, '0px')
      assert.equal(measured.topInBar, true)
      assert.equal(measured.platform, process.platform)
      window = await state()
      if (process.platform === 'darwin') {
        if (fullscreen) assert.equal(measured.paddingLeft, 12)
        else
          assert(
            measured.paddingLeft >= window.buttons.x + 52 + 12,
            'Content must clear the traffic lights',
          )
      } else if (fullscreen) assert.equal(measured.paddingRight, 12)
      else {
        assert(measured.overlay, 'Native controls must be visible')
        assert.equal(measured.overlay.x, 0)
        assert.equal(measured.overlay.height, chrome.native.overlay.dark.height)
        assert.equal(
          measured.paddingRight,
          measured.innerWidth - measured.overlay.width + 12,
        )
      }
    }).toPass({ timeout: 30_000 })
    results.push({ name, measured, window })
    await capture(name)
  }
  await setWindow('size')
  await check('process-owned-dark')
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light'
  })
  await check('process-owned-light')
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
  })
  await check('process-owned-dark-restored')
  const before = await state()
  const drag = await bar.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    for (let x = 180; x < rect.width - 180; x += 20) {
      const target = document.elementFromPoint(x, rect.height / 2)
      if (!target || target.closest('button, input, a, [role="button"]'))
        continue
      for (
        let parent = target;
        parent && element.contains(parent);
        parent = parent.parentElement
      ) {
        const region = getComputedStyle(parent).webkitAppRegion
        if (region === 'no-drag') break
        if (region === 'drag') return { x, y: rect.height / 2 }
      }
    }
    throw new Error('No native drag area in the process page toolbar')
  })
  const x = Math.round(before.content.x + drag.x)
  const y = Math.round(before.content.y + drag.y)
  if (process.platform === 'win32')
    await page.evaluate(() => {
      globalThis.nativeInputEvents = []
      for (const type of ['focus', 'blur', 'dragstart', 'dragend'])
        window.addEventListener(
          type,
          (event) => {
            globalThis.nativeInputEvents.push({
              time: Date.now(),
              type,
              target: event.target?.tagName,
              focused: document.hasFocus(),
            })
          },
          true,
        )
    })
  async function pointer(action, x, y, endX = x, endY = y) {
    await expect.poll(async () => (await state()).focused).toBe(true)
    const window = await state()
    if (process.platform === 'linux')
      execFileSync('xdotool', [
        'mousemove',
        String(x),
        String(y),
        'mousedown',
        '1',
        'sleep',
        '0.2',
        'mousemove',
        String(endX),
        String(endY),
        'sleep',
        '0.2',
        'mouseup',
        '1',
      ])
    else if (process.platform === 'win32') {
      const helper = spawn(
        nativeMouse,
        [
          window.handle,
          String(window.pid),
          action,
          String(x),
          String(y),
          String(endX),
          String(endY),
        ],
        { windowsHide: true, timeout: 30_000 },
      )
      await new Promise((resolve, reject) => {
        let output = ''
        let errors = ''
        let started = false
        helper.on('error', reject)
        helper.stdin.on('error', reject)
        helper.stderr.on('data', (data) => {
          errors += data
        })
        helper.stdout.on('data', (data) => {
          output += data
          if (started || !output.includes('native-input-ready')) return
          started = true
          // Input begins only after helper startup and verified Electron focus.
          void (async () => {
            await setWindow('focus')
            await expect.poll(async () => (await state()).focused).toBe(true)
            helper.stdin.end('run\n')
          })().catch((error) => {
            helper.kill()
            reject(error)
          })
        })
        helper.on('close', (code, signal) => {
          results.push({
            name: 'native-input',
            action,
            window,
            x,
            y,
            endX,
            endY,
            code,
            signal,
            output,
            errors,
          })
          if (code === 0 && started) resolve()
          else
            reject(
              new Error(
                `Native mouse helper exited ${code}/${signal}: ${errors}\n${output}`,
              ),
            )
        })
      })
        .catch(async (error) => {
          await capture('native-input-failure').catch(() => {})
          throw error
        })
        .finally(async () => {
          results.push({
            name: 'native-input-page-events',
            events: await page
              .evaluate(() => globalThis.nativeInputEvents.splice(0))
              .catch(() => []),
          })
        })
    } else
      execFileSync('cliclick', [
        `dd:${x},${y}`,
        `dm:${endX},${endY}`,
        `du:${endX},${endY}`,
      ])
  }
  const controlButton = bar.locator('button').first()
  results.push({
    name: 'toolbar-control-target',
    control: await controlButton.evaluate((element) => ({
      html: element.outerHTML,
      region: getComputedStyle(element).webkitAppRegion,
      disabled: element.disabled,
      ariaDisabled: element.getAttribute('aria-disabled'),
    })),
  })
  const control = await controlButton.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const y = Math.round(rect.top + rect.height / 2)
    // Test the button, not its image's native drag-and-drop gesture.
    for (let x = Math.ceil(rect.left + 2); x < rect.right - 2; x += 2)
      if (document.elementFromPoint(x, y) === element) return { x, y }
    throw new Error('The toolbar control has no exposed button surface')
  })
  const controlX = Math.round(before.content.x + control.x)
  const controlY = Math.round(before.content.y + control.y)
  await pointer('Drag', controlX, controlY, controlX + 90, controlY + 80)
  assert.deepEqual(
    (await state()).bounds,
    before.bounds,
    'A toolbar control must not drag the window',
  )
  results.push({ name: 'native-control-no-drag', window: await state() })
  await page.keyboard.press('Escape')
  if (process.platform === 'win32') {
    const focusedBeforeIdle = await state()
    await setTimeout(1000)
    results.push({
      name: 'native-focus-without-input',
      before: focusedBeforeIdle,
      after: await state(),
    })
  }
  await pointer('Drag', x, y, x + 90, y + 80)
  await expect
    .poll(async () => {
      const after = await state()
      return (
        after.bounds.x !== before.bounds.x && after.bounds.y !== before.bounds.y
      )
    })
    .toBe(true)
  const after = await state()
  assert.equal(after.bounds.width, before.bounds.width)
  assert.equal(after.bounds.height, before.bounds.height)
  for (const [axis, travel] of [
    ['x', 90],
    ['y', 80],
  ]) {
    const moved = after.bounds[axis] - before.bounds[axis]
    assert(
      moved >= travel * 0.75 && moved <= travel * 1.25,
      `Native drag must move along ${axis}`,
    )
  }
  results.push({ name: 'native-toolbar-drag', before, after })
  await setWindow('maximize')
  await expect.poll(async () => (await state()).maximized).toBe(true)
  await check('maximized')
  await setWindow('restore')
  await expect.poll(async () => (await state()).maximized).toBe(false)
  await check('restored')
  await setWindow('fullscreen')
  await expect.poll(async () => (await state()).fullScreen).toBe(true)
  await check('full-screen', true)
  await setWindow('leave-fullscreen')
  await expect.poll(async () => (await state()).fullScreen).toBe(false)
  await check('left-full-screen')

  await page.evaluate(() => window.dinksterDesktop.openProjectWindow('default'))
  await expect.poll(() => app.windows().length).toBe(2)
  const projectPage = app.windows().find((candidate) => candidate !== page)
  await expect(projectPage).toHaveURL(/dinksterProject=default/)
  await expect
    .poll(() =>
      projectPage.evaluate(
        async () =>
          (await window.dinksterDesktop.windowLayout()).windows.length,
      ),
    )
    .toBe(1)
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await window.dinksterDesktop.windowLayout()).windows.length,
      ),
    )
    .toBe(1)
  await projectPage.evaluate(() =>
    window.dinksterDesktop.openWorkflowWindow('default-project-workflow'),
  )
  await expect.poll(() => app.windows().length).toBe(3)
  const workflowPage = app
    .windows()
    .find((candidate) => candidate !== page && candidate !== projectPage)
  await expect(workflowPage).toHaveURL(/dinksterProject=default/)
  await workflowPage.close()
  await projectPage.close()
  await expect.poll(() => app.windows().length).toBe(1)
  await page
    .evaluate(() => window.dinksterDesktop.switchProject('default'))
    .catch((error) => {
      if (!error.message.includes('Execution context was destroyed'))
        throw error
    })
  await expect(page).toHaveURL(/dinksterProject=default/)
  results.push({ name: 'explicit-default-project-routing', url: page.url() })

  assert.deepEqual(
    await page.evaluate(() =>
      window.dinksterDesktop.fileCapabilities(location.origin),
    ),
    {
      nativeFolderChoice: false,
      reveal: false,
      resolvePath: false,
      importFile: false,
      importProgress: false,
    },
  )
  await assert.rejects(
    page.evaluate(() =>
      window.dinksterDesktop.chooseDirectory(location.origin),
    ),
    /authoritative execution-host and filesystem provenance/,
  )
  await assert.rejects(
    page.evaluate(() =>
      window.dinksterDesktop.revealFile(location.origin, {
        digest: `blake3:${'1'.repeat(64)}`,
        scope: 'local',
        project: 'default',
      }),
    ),
    /authoritative execution-host and filesystem provenance/,
  )
  results.push({ name: 'missing-provenance-denies-native-files' })

  await app.evaluate(({ Menu, BrowserWindow }) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
    const keep = items.find(
      (item) => item.label === 'Keep running when the window closes',
    )
    if (keep.checked) throw new Error('Keep running must start off')
    keep.click()
    if (!keep.checked)
      throw new Error('The menu click must turn Keep running on')
    BrowserWindow.getAllWindows()
      .find((item) =>
        item.webContents.getURL().startsWith('http://127.0.0.1:3638/'),
      )
      .close()
  })
  await expect.poll(async () => (await state()).visible).toBe(false)
  assert.equal(
    (
      await fetch(`${homeUrl}/supervisor/status`).then((response) =>
        response.json(),
      )
    ).supervisor.pid,
    status.supervisor.pid,
  )
  results.push({ name: 'tray-keeps-owned-process', window: await state() })
  desktopPid = (await state()).pid
  assert.deepEqual(errors, [])
  processEvents.push({ time: Date.now(), event: 'quit-requested' })
  await Promise.all([
    app.waitForEvent('close'),
    app
      .evaluate(({ Menu }) => {
        Menu.getApplicationMenu()
          .items[0].submenu.items.find((item) => item.label === 'Quit')
          .click()
      })
      .catch(() => {}),
  ])
  app = undefined
  const deadline = Date.now() + 30_000
  let stopped = false
  while (Date.now() < deadline) {
    try {
      await fetch(`${homeUrl}/supervisor/status`, {
        signal: AbortSignal.timeout(2000),
      })
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') {
        stopped = true
        break
      }
    }
    await setTimeout(50)
  }
  assert(stopped, 'Quit must stop the process Desktop started')
  results.push({ name: 'quit-stopped-owned-process' })
  console.log(
    `Verified process-owned Desktop window, native drag and tray lifecycle on ${process.platform}`,
  )
} finally {
  const alive = (pid) => {
    if (pid === undefined) return undefined
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return error.code === 'ESRCH' ? false : String(error)
    }
  }
  await writeFile(join(root, 'electron-stdout.log'), stdout)
  await writeFile(join(root, 'electron-stderr.log'), stderr)
  await writeFile(
    join(root, 'process-exit.json'),
    JSON.stringify(
      {
        time: Date.now(),
        desktopPid,
        desktopAlive: alive(desktopPid),
        homePid,
        homeAlive: alive(homePid),
        pageClosed: page?.isClosed(),
        launcherPid: electronProcess?.pid,
        launcherExitCode: electronProcess?.exitCode,
        launcherSignal: electronProcess?.signalCode,
        events: processEvents,
      },
      null,
      2,
    ),
  )
  for (const [name, path] of [
    ['desktop.log', join(env.DINKSTER_DESKTOP_DATA, 'logs', 'desktop.log')],
    ['home.log', join(env.DINKSTER_DESKTOP_DATA, 'home.log')],
  ]) {
    const text = await readFile(path, 'utf8').catch(() => undefined)
    if (text !== undefined) await writeFile(join(root, name), text)
  }
  await app?.evaluate(() => globalThis.releaseStartup?.()).catch(() => {})
  if (page && !page.isClosed())
    await page
      .screenshot({ path: join(root, 'final-page.png') })
      .catch(() => {})
  await writeFile(
    join(root, 'window-chrome.json'),
    JSON.stringify({ results, errors }, null, 2),
  )
  if (nativeFocusTrace) {
    try {
      execFileSync('logman.exe', ['stop', nativeFocusSession, '-ets'], {
        windowsHide: true,
        timeout: 30_000,
      })
      execFileSync(
        'tracerpt.exe',
        [
          join(root, 'native-focus.etl'),
          '-of',
          'XML',
          '-o',
          join(root, 'native-focus.log'),
          '-y',
        ],
        { windowsHide: true, timeout: 30_000 },
      )
      await writeFile(
        join(root, 'native-focus-processes.log'),
        execFileSync('tasklist.exe', ['/FO', 'CSV', '/NH'], {
          windowsHide: true,
          timeout: 30_000,
        }),
      )
    } catch (error) {
      await writeFile(join(root, 'native-focus-collection.log'), String(error))
    }
  }
  await app?.close()
}
