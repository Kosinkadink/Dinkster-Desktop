// Exercise the real process-owned page without taking over the OS pointer.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
const errors = []
const processEvents = []
let app
let page
let child
let homePid
let stdout = ''
let stderr = ''
try {
  // Hold load completion so real renderer IPC overlaps window restoration.
  const metadata = JSON.parse(
    await readFile(join(repository, 'packages/desktop/package.json'), 'utf8'),
  )
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ ...metadata, main: 'startup-entry.mjs' }),
  )
  await writeFile(
    join(root, 'startup-entry.mjs'),
    `import { app, BrowserWindow, ipcMain } from 'electron'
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
  child = app.process()
  child.stdout.on('data', (data) => {
    stdout = (stdout + data).slice(-262144)
  })
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-262144)
  })
  for (const event of ['exit', 'close'])
    child.on(event, (code, signal) =>
      processEvents.push({ event, code, signal }),
    )
  page = await app.firstWindow({ timeout: 180_000 })
  page.setDefaultTimeout(30_000)
  page.on('pageerror', (error) => errors.push(error.message))
  await expect
    .poll(() => app.evaluate(() => typeof globalThis.releaseStartup))
    .toBe('function')
  const startupNavigation = app.context().waitForEvent('request', {
    predicate: (request) =>
      request.isNavigationRequest() &&
      new URL(request.url()).searchParams.get('dinksterProject') === 'default',
    timeout: 30_000,
  })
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
  const requestedProject = new URL((await startupNavigation).url())
  assert.equal(
    requestedProject.searchParams.get('dinksterWindowKind'),
    'primary',
  )
  assert.notEqual(
    requestedProject.searchParams.get('dinksterWindow'),
    'primary',
  )
  // This fresh Home has no installation. The frontend returns to Projects when
  // it cannot mount the editor; a project URL is only a transient state.
  await expect(startupWorkspace.getByRole('alert')).toContainText(
    'Could not open Default.',
  )
  await expect(startupWorkspace).not.toHaveURL(/dinksterProject=/)
  await app.evaluate(
    ({ BrowserWindow }, url) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === url)
        .close(),
    startupWorkspace.url(),
  )
  await expect.poll(() => app.windows().length).toBe(1)
  results.push({ name: 'open-workspace-during-startup' })

  const primaryId = await app.evaluate(
    ({ BrowserWindow }, url) =>
      BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === url,
      ).id,
    page.url(),
  )
  const state = () =>
    app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id)
      return {
        bounds: window.getBounds(),
        visible: window.isVisible(),
        minimized: window.isMinimized(),
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        buttons:
          process.platform === 'darwin'
            ? window.getWindowButtonPosition()
            : null,
      }
    }, primaryId)
  const setWindow = (action) =>
    app.evaluate(
      ({ BrowserWindow, screen }, { id, action }) => {
        const window = BrowserWindow.fromId(id)
        if (action === 'size') {
          const area = screen.getPrimaryDisplay().workArea
          window.setBounds({
            x: area.x + 40,
            y: area.y + 40,
            width: Math.min(1120, area.width - 140),
            height: Math.min(760, area.height - 140),
          })
        }
        if (action === 'minimize') window.minimize()
        if (action === 'restore-minimized') window.restore()
        if (action === 'maximize') window.maximize()
        if (action === 'restore') window.unmaximize()
        if (action === 'fullscreen') window.setFullScreen(true)
        if (action === 'leave-fullscreen') window.setFullScreen(false)
      },
      { id: primaryId, action },
    )
  const bridge = await page.evaluate(async () => ({
    locale: await window.dinksterDesktop.locale(),
    info: await window.dinksterDesktop.info(),
    context: await window.dinksterDesktop.windowContext(),
  }))
  assert(bridge.locale.length > 0)
  assert(bridge.info.appVersion.length > 0)
  assert.equal(bridge.context.id, 'primary')
  const status = await fetch(`${homeUrl}/supervisor/status`).then((response) =>
    response.json(),
  )
  homePid = status.supervisor?.pid
  assert.equal(status.role, 'home')
  assert.equal(status.frontend, join(repository, 'packages/app/dist'))
  assert.equal(new URL(page.url()).pathname, '/')
  await expect(
    page.getByRole('heading', { name: 'Projects', exact: true }),
  ).toBeVisible()
  results.push({ name: 'process-owned-startup', bridge, status })
  const bar = page.locator('.dinkster-window-toolbar-host')
  await expect(bar).toHaveAttribute('data-desktop-chrome', '')
  async function check(name, fullscreen = false) {
    let measured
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
          theme: element.dataset.theme,
          pageTheme: document.documentElement.dataset.theme ?? 'dark',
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
      assert.equal(measured.theme, measured.pageTheme)
      assert.equal(measured.top, 0)
      assert.equal(measured.height, chrome.native.overlay.dark.height)
      assert.equal(measured.paddingTop, '0px')
      assert.equal(measured.topInBar, true)
      assert.equal(measured.platform, process.platform)
      if (process.platform === 'darwin') {
        if (fullscreen) assert.equal(measured.paddingLeft, 12)
        else
          assert(
            measured.paddingLeft >= (await state()).buttons.x + 52 + 12,
            'Content must clear traffic lights',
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
    results.push({ name, measured, window: await state() })
    // Page capture does not require OS screen-recording permission on macOS.
    await page.screenshot({ path: join(root, `${name}.png`) })
  }
  await setWindow('size')
  await check('process-owned-dark')
  // Native caption buttons are not DOM elements. Check their reservation above,
  // and exercise actual frontend toolbar buttons rather than OS coordinates.
  const control = page.getByRole('button', {
    name: 'Dinkster menu',
    exact: true,
  })
  await expect(control).toBeVisible()
  const regions = await control.evaluate((element) => {
    const values = []
    for (let parent = element; parent; parent = parent.parentElement)
      values.push(getComputedStyle(parent).webkitAppRegion)
    return values
  })
  assert.notEqual(
    regions.find((region) => region === 'drag' || region === 'no-drag'),
    'drag',
    'The menu must be clickable, whether outside drag regions or inside no-drag',
  )
  const before = await state()
  if (process.platform === 'darwin') {
    // macOS owns the application menu; Home has no DOM logo-menu button.
    await app.evaluate(({ Menu }) => {
      const projects =
        Menu.getApplicationMenu().getMenuItemById('desktop-projects')
      if (!projects?.enabled)
        throw new Error('The native Projects menu must be enabled')
      projects.click()
    })
    await expect(page).toHaveURL(`${homeUrl}/`)
    await expect(
      page.getByRole('heading', { name: 'Projects', exact: true }),
    ).toBeVisible()
  } else {
    await control.click()
    await expect(page.getByRole('menu')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toBeHidden()
  }
  assert.deepEqual(
    (await state()).bounds,
    before.bounds,
    'Toolbar menu must not move the window',
  )
  results.push({
    name:
      process.platform === 'darwin'
        ? 'native-projects-menu-and-no-drag'
        : 'toolbar-dom-menu-and-no-drag',
    regions,
  })
  for (const [action, property, value] of [
    ['minimize', 'minimized', true],
    ['restore-minimized', 'minimized', false],
    ['maximize', 'maximized', true],
    ['restore', 'maximized', false],
    ['fullscreen', 'fullScreen', true],
    ['leave-fullscreen', 'fullScreen', false],
  ]) {
    await setWindow(action)
    await expect.poll(async () => (await state())[property]).toBe(value)
    if (action !== 'minimize') await check(action, action === 'fullscreen')
    else results.push({ name: action, window: await state() })
  }
  await page.evaluate(() =>
    window.dinksterDesktop.openWorkflowWindow('chrome-workflow'),
  )
  await expect.poll(() => app.windows().length).toBe(2)
  const workflowPage = app.windows().find((candidate) => candidate !== page)
  await expect(workflowPage).toHaveURL(/dinksterWorkflow=chrome-workflow/)
  assert.equal(
    (await workflowPage.evaluate(() => window.dinksterDesktop.windowContext()))
      .kind,
    'workflow',
  )
  await workflowPage.close()
  await expect.poll(() => app.windows().length).toBe(1)
  results.push({ name: 'workflow-window-routing' })
  await app.evaluate(({ Menu, BrowserWindow }, id) => {
    const items = Menu.getApplicationMenu().items[0].submenu.items
    const keep = items.find(
      (item) => item.label === 'Keep running when the window closes',
    )
    if (keep.checked) throw new Error('Keep running must start off')
    keep.click()
    if (!keep.checked) throw new Error('Keep running must turn on')
    BrowserWindow.fromId(id).close()
  }, primaryId)
  await expect.poll(async () => (await state()).visible).toBe(false)
  assert.equal(
    (
      await fetch(`${homeUrl}/supervisor/status`).then((response) =>
        response.json(),
      )
    ).supervisor.pid,
    homePid,
  )
  results.push({ name: 'tray-keeps-owned-process', window: await state() })
  assert.deepEqual(errors, [])
  await Promise.all([
    app.waitForEvent('close', { timeout: 30_000 }),
    app
      .evaluate(({ Menu }) =>
        Menu.getApplicationMenu()
          .items[0].submenu.items.find((item) => item.label === 'Quit')
          .click(),
      )
      .catch(() => {}),
  ])
  app = undefined
  await expect
    .poll(async () => {
      try {
        await fetch(`${homeUrl}/supervisor/status`, {
          signal: AbortSignal.timeout(2000),
        })
        return false
      } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') return true
        throw error
      }
    })
    .toBe(true)
  await expect.poll(() => child.exitCode).toBe(0)
  results.push({ name: 'quit-stopped-owned-process' })
  console.log(
    `Verified Desktop DOM chrome, BrowserWindow and tray lifecycle on ${process.platform}`,
  )
} catch (error) {
  results.push({ error: String(error), stack: error.stack })
  throw error
} finally {
  // Always release the barrier before closing, including failed startup checks.
  await app?.evaluate(() => globalThis.releaseStartup?.()).catch(() => {})
  if (page && !page.isClosed())
    await page
      .screenshot({ path: join(root, 'final-page.png') })
      .catch(() => {})
  try {
    await app?.close()
  } finally {
    await writeFile(join(root, 'electron-stdout.log'), stdout)
    await writeFile(join(root, 'electron-stderr.log'), stderr)
    await writeFile(
      join(root, 'window-chrome.json'),
      JSON.stringify({ results, errors }, null, 2),
    )
    await writeFile(
      join(root, 'process-exit.json'),
      JSON.stringify(
        {
          homePid,
          launcherPid: child?.pid,
          exitCode: child?.exitCode,
          signal: child?.signalCode,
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
  }
}
