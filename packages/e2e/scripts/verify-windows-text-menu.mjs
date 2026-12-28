import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { _electron as electron, expect as baseExpect } from '@playwright/test'
import { cpuEnvironment } from './cpu-environment.mjs'

const expect = baseExpect.configure({ timeout: 30_000 })
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
assert(
  process.env.DINKSTER_TEXT_MENU_ROOT,
  'Set DINKSTER_TEXT_MENU_ROOT to an isolated test root',
)
const root = resolve(process.env.DINKSTER_TEXT_MENU_ROOT)
const run = join(root, process.env.DINKSTER_TEXT_MENU_RUN ?? 'run-01')
await mkdir(run)
const scratch = join(run, 'state')
const source = process.env.DINKSTER_TEXT_MENU_SOURCE
  ? resolve(process.env.DINKSTER_TEXT_MENU_SOURCE)
  : undefined
let sourceHead
if (source) {
  sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: source,
    encoding: 'utf8',
  }).trim()
  assert.equal(sourceHead, process.env.DINKSTER_TEXT_MENU_SOURCE_HEAD)
  assert.equal(
    execFileSync('git', ['status', '--porcelain'], {
      cwd: source,
      encoding: 'utf8',
    }).trim(),
    '',
  )
}
const editor = join(source ?? repository, 'packages/app/dist')
const sourceFiles = {}
for (const entry of (
  await readdir(editor, { recursive: true, withFileTypes: true })
).filter((entry) => entry.isFile())) {
  const path = join(entry.parentPath, entry.name)
  sourceFiles[path.slice(editor.length + 1).replaceAll('\\', '/')] = createHash(
    'sha256',
  )
    .update(await readFile(path))
    .digest('hex')
}
assert(Object.keys(sourceFiles).length > 0)
const catalog = {
  schemaVersion: 1,
  epoch: 1,
  dinkster: { version: 'text-menu-fixture', schemaWire: source ? 2 : 1 },
  packs: {},
  nodes: {
    'fixture.text': {
      schemaVersion: source ? 2 : 1,
      nodeType: 'fixture.text',
      version: 1,
      displayName: 'Text menu fixture',
      category: 'Fixture',
      idempotent: true,
      [source ? 'body' : 'interface']: [
        {
          [source ? 'kind' : 'role']: 'input',
          id: 'text',
          required: true,
          type: { kind: 'concrete', types: ['STRING'] },
          default: 'Text menu sample',
          widget: { type: 'STRING', multiline: true },
        },
      ],
    },
  },
}
const requests = []
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}
const server = createServer(async (request, response) => {
  const path = decodeURIComponent(
    new URL(request.url, 'http://localhost').pathname,
  )
  requests.push({ method: request.method, path })
  if (path === '/api/nodes')
    return response
      .setHeader('Content-Type', 'application/json')
      .end(JSON.stringify(catalog))
  if (path === '/api/account')
    return response.setHeader('Content-Type', 'application/json').end(
      JSON.stringify({
        available: false,
        canStartSignIn: false,
        signedIn: false,
        profile: null,
        signIn: { state: 'idle' },
      }),
    )
  if (path.startsWith('/api') || path.startsWith('/ws'))
    return response.writeHead(503).end()
  const file = resolve(editor, `.${path}`)
  for (const candidate of file.startsWith(editor + '/') ||
  file.startsWith(editor + '\\')
    ? [file, join(editor, 'index.html')]
    : [join(editor, 'index.html')]) {
    try {
      const bytes = await readFile(candidate)
      return response
        .setHeader(
          'Content-Type',
          types[extname(candidate)] ?? 'application/octet-stream',
        )
        .end(bytes)
    } catch {}
  }
  response.writeHead(404).end()
})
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
  XDG_DATA_HOME: join(scratch, 'xdg'),
  XDG_CONFIG_HOME: join(scratch, 'config'),
  LOCALAPPDATA: join(scratch, 'local'),
  APPDATA: join(scratch, 'roaming'),
  DINKSTER_HOME: join(scratch, 'home'),
  DINKSTER_DESKTOP_DATA: join(scratch, 'desktop'),
  ...cpuEnvironment,
})
await mkdir(env.DINKSTER_HOME, { recursive: true })
const require = createRequire(join(repository, 'packages/desktop/package.json'))
const results = []
let app
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}`
  // Use the production text menu installer with real frontend widgets. There is
  // no environment manager, remote binding, engine, or native pointer helper.
  await writeFile(
    join(run, 'package.json'),
    JSON.stringify({ type: 'module', main: 'menu-entry.mjs' }),
  )
  await writeFile(
    join(run, 'menu-entry.mjs'),
    `import { app, BrowserWindow, Menu } from 'electron'
import { installTextContextMenu } from ${JSON.stringify(pathToFileURL(join(repository, 'packages/desktop/dist/text-context-menu.js')).href)}
globalThis.menuEvents = []
// Capture the actual production Menu instead of opening an OS modal popup.
Menu.prototype.popup = function (options) {
  globalThis.lastTextMenu = this
  globalThis.menuWindow = options.window
  globalThis.menuEvents.push(this.items.map(item => ({ role: item.role, label: item.label, enabled: item.enabled, type: item.type })))
}
void app.whenReady().then(async () => {
const window = new BrowserWindow({ width: 1280, height: 850, webPreferences: { contextIsolation: true, nodeIntegration: false } })
installTextContextMenu(window)
await window.loadURL(${JSON.stringify(url)})
})
`,
  )
  app = await electron.launch({
    executablePath: require('electron'),
    args: [
      '--no-sandbox',
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      `--user-data-dir=${join(scratch, 'chromium')}`,
      run,
    ],
    env,
    timeout: 60_000,
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(30_000)
  const menus = () => app.evaluate(() => globalThis.menuEvents)
  const rightClick = async (locator) => {
    const count = (await menus()).length
    await locator.click({ button: 'right' })
    await expect.poll(async () => (await menus()).length).toBe(count + 1)
    return (await menus()).at(-1)
  }
  const choose = (role) =>
    app.evaluate((_, role) => {
      const item = globalThis.lastTextMenu.items.find(
        (item) => item.role === role,
      )
      if (!item?.enabled)
        throw new Error('Menu action is missing or disabled: ' + role)
      // Electron's MenuItem click dispatches its role to this window.
      item.click(
        undefined,
        globalThis.menuWindow,
        globalThis.menuWindow.webContents,
      )
    }, role)
  const clearClipboard = () =>
    app.evaluate(({ clipboard }) => clipboard.writeText('text-menu-sentinel'))
  const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
  await page.getByTestId('topbar-search').click()
  const search = page.getByTestId('universal-search-input')
  await expect(search).toHaveAttribute('spellcheck', 'false')
  await search.fill('Text menu sample')
  await search.press('ControlOrMeta+a')
  await clearClipboard()
  const selected = await rightClick(search)
  assert.deepEqual(
    selected.map((item) => item.role),
    ['cut', 'copy', 'paste', 'selectall'],
  )
  await choose('copy')
  await expect.poll(clipboard).toBe('Text menu sample')
  await rightClick(search)
  await choose('cut')
  await expect(search).toHaveValue('')
  await expect.poll(clipboard).toBe('Text menu sample')
  const empty = await rightClick(search)
  assert.equal(empty.find((item) => item.role === 'copy').enabled, false)
  assert.equal(empty.find((item) => item.role === 'cut').enabled, false)
  await choose('paste')
  await expect(search).toHaveValue('Text menu sample')
  await search.press('ArrowRight')
  await rightClick(search)
  await choose('selectall')
  await expect
    .poll(() =>
      search.evaluate(
        (element) => element.selectionEnd - element.selectionStart,
      ),
    )
    .toBe('Text menu sample'.length)
  results.push({ name: 'search-copy-cut-paste-select-all', selected, empty })
  await search.fill('')
  await search.press('Escape')
  await expect(search).toBeHidden()
  const canvas = page.getByTestId('graph-canvas')
  const beforeCanvas = (await menus()).length
  await canvas.click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  assert.equal(
    (await menus()).length,
    beforeCanvas,
    'Canvas app menu must not also open a native text menu',
  )
  await page.screenshot({ path: join(run, 'canvas-app-menu.png') })
  await page.keyboard.press('Escape')
  await page.getByTestId('bottom-panel-toggle').click()
  const log = page
    .locator(source ? '.dinkster-log-message' : '.activity-log-message')
    .filter({ hasText: /^connecting$/ })
    .first()
  const logText = await log.innerText()
  await log.dblclick({ position: { x: 15, y: 10 } })
  await expect
    .poll(() => page.evaluate(() => getSelection()?.toString()))
    .toBe(logText)
  await clearClipboard()
  const logMenu = await rightClick(log)
  assert.deepEqual(
    logMenu.map((item) => item.role),
    ['copy'],
  )
  await choose('copy')
  await expect.poll(clipboard).toBe(logText)
  results.push({ name: 'selected-log-copy-only', logMenu, logText })
  await page.getByTestId('bottom-panel-toggle').click()
  await canvas.dblclick({ position: { x: 300, y: 200 } })
  await page.getByTestId('palette-search').fill('Text menu fixture')
  await page
    .getByTestId('node-palette')
    .getByRole('option')
    .filter({ hasText: 'Text menu fixture' })
    .click()
  await canvas.click({ position: { x: 400, y: 300 } })
  await canvas.click({ position: { x: 400, y: 345 } })
  const text = page.getByTestId('widget-editor').locator('textarea, input')
  await expect(text).toBeVisible()
  await text.fill('Node text sample')
  await text.press('ControlOrMeta+a')
  await clearClipboard()
  const nodeMenu = await rightClick(text)
  await choose('copy')
  await expect.poll(clipboard).toBe('Node text sample')
  results.push({
    name: 'node-text-copy',
    nodeMenu,
    spellcheck: await text.evaluate((element) => element.spellcheck),
  })
  console.log(JSON.stringify(results))
} catch (error) {
  results.push({ error: String(error), stack: error.stack })
  throw error
} finally {
  try {
    await writeFile(
      join(run, 'results.json'),
      JSON.stringify(
        {
          desktopHead: execFileSync('git', ['rev-parse', 'HEAD'], {
            cwd: repository,
            encoding: 'utf8',
          }).trim(),
          frontend: source
            ? { source, sourceHead, files: sourceFiles }
            : {
                pin: JSON.parse(
                  await readFile(
                    join(repository, 'scripts/frontend-release.json'),
                    'utf8',
                  ),
                ),
                files: sourceFiles,
              },
          fixture:
            'HTTP schema catalog and real frontend widgets with production Electron text menu installer',
          nativePopupInspection: false,
          results,
          requests,
        },
        null,
        2,
      ),
    )
  } finally {
    try {
      await app?.close()
    } finally {
      await new Promise((done) => server.close(done))
    }
  }
}
