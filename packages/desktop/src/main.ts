import { dirname, isAbsolute, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { app, autoUpdater as macUpdater, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerMonitor, safeStorage, screen, session, shell, Tray } from 'electron'
import updater from 'electron-updater'
import { applicationIcon, showAbout, trayIcon, windowBackground } from './branding.js'
import { defaultDataDirectory, desktopStorageBytes, redactDiagnosticText } from './desktop-manager.js'
import { acquireLifecycleLease, type LifecycleLease } from './lifecycle-lease.js'
import { LifecycleQueue } from './lifecycle-queue.js'
import { HomeProcess, type HomeStatus } from './home-process.js'
import { LauncherSelection } from './launcher-tools.js'
import { isTrustedDesktopIpc } from './ipc-security.js'
import { checkConnectedOriginal, connectedOriginal, remoteProjectsRequest } from './remote-projects.js'
import { assetLocations, chooseDirectory, importNativeFile, nativeFileCapabilities, requireLocalFiles, resolveDroppedPath, revealFile, revealModelLocation } from './local-files.js'
import { saveFile } from './save-file.js'
import { CredentialStore, credentialOrigin, hasAuthorizationHeader, type CredentialCipher } from './credential-store.js'
import { canRegisterDeepLinks, deepLinkFromArgv, parseDeepLink } from './deep-link.js'
import { RotatingLog } from './rotating-log.js'
import { desktopTitle, machineStartUrl, parseDesktopServices, pendingSignInUrl } from './services.js'
import { ShellUpdater } from './shell-updater.js'
import type { LocalDesktopUpdate } from './desktop-update-store.js'
import { UpdateRestartBarrier, type UpdateWindowParticipant } from './update-restart.js'
import { prepareWindowsUpdate, prepareMacUpdate } from './native-update.js'
import { activateAppImageSwap, prepareAppImageSwap, restoreAppImageSwap, verifyAppImage } from './appimage-update.js'
import { WslHost } from './wsl.js'
import toolsRelease from './environment-tools-release.json' with { type: 'json' }
import { denyRendererPermissions, secureWebPreferences } from './security.js'
import { installTextContextMenu } from './text-context-menu.js'
import { installWindowChrome, readWindowChrome, windowChromeOptions } from './window-chrome.js'
import {
  addChildWindow, addWorkspaceWindow, defaultWindowLayout, normalizeWindowBounds,
  readWindowLayout, removeWindow, restoreChildWindows, setWorkspaceProject,
  updateWindowPlacement, validProjectId, writeWindowLayout,
  type ChildWindow, type WindowLayout, type WorkspaceWindow,
} from './window-layout.js'
import type { DesktopDeepLink, DesktopInfo, DesktopPanelPlacement, DesktopWindowContext, DesktopWindowLayout } from './types.js'

const { autoUpdater } = updater
app.on('browser-window-created', (_event, window) => installTextContextMenu(window))
const services = parseDesktopServices(process.argv)
process.env['DINKSTER_SERVICES'] = services
const dataDirectory = process.env['DINKSTER_DESKTOP_DATA'] ?? defaultDataDirectory()
const appDirectory = app.isPackaged ? join(process.resourcesPath, 'app') : join(app.getAppPath(), '..', 'app', 'dist')
const toolsReleaseUrl = `https://releases.dinkster.org/tools/${toolsRelease.label}`
const tools = app.isPackaged ? {
  manifest: join(process.resourcesPath, 'tools', toolsRelease.manifest.name),
  // Mac signing changes the embedded interpreter and seals its new pin with the app.
  sha256: process.platform === 'darwin'
    ? JSON.parse(readFileSync(join(process.resourcesPath, 'mac-tools-release.json'), 'utf8')).manifest.sha256
    : toolsRelease.manifest.sha256,
  release: join(process.resourcesPath, 'tools'),
} : {
  label: toolsRelease.label,
  manifest: `${toolsReleaseUrl}/tools-manifest.json`,
  sha256: toolsRelease.manifest.sha256,
  release: toolsReleaseUrl,
}
const launcher = new LauncherSelection(dataDirectory, app.getVersion(), toolsRelease.label)
const home = new HomeProcess({ frontend: appDirectory, dataDirectory, tools, desktopVersion: app.getVersion(),
  ...(app.isPackaged ? { selectLauncher: () => launcher.startup(logFailure) } : {}) })
let homeIdentity: HomeStatus | undefined
const setupRoot = process.env['DINKSTER_HOME_RUN_ROOT']
const setupUrl = `${home.url}/?homeSetup=1`
let operator: BrowserWindow | undefined
const wslHost = new WslHost(dataDirectory, { ...tools, label: toolsRelease.label, release: toolsReleaseUrl })
if (app.isPackaged && process.platform === 'win32') {
  process.env['DINKSTER_MXC_EXECUTABLE'] = join(process.resourcesPath, 'sandbox', 'wxc-exec.exe')
}
const chrome = readWindowChrome(join(appDirectory, 'site'))
const windows = new Map<string, BrowserWindow>()
const documents = new Map<string, { origin: string }>()
let restartBarrier: UpdateRestartBarrier | undefined
const frontendOrigins = new Set([new URL(home.url).origin])
const redockingWindows = new Set<string>()
const pendingDeepLinks = new Map<string, DesktopDeepLink[]>()
const preReadyLinks: DesktopDeepLink[] = []
const lifecycleQueue = new LifecycleQueue()
const windowQueue = new LifecycleQueue()
const layoutPersistenceQueue = new LifecycleQueue()
const shellLog = new RotatingLog(join(dataDirectory, 'logs', 'desktop.log'))
const installedMacApp = process.platform === 'darwin' && app.isPackaged ? resolve(dirname(app.getPath('exe')), '..', '..') : undefined
let installedCommit: string | undefined
try {
  const identity = JSON.parse(readFileSync(join(app.getAppPath(), 'dist', 'build-identity.json'), 'utf8')) as { commit?: unknown }
  if (typeof identity.commit === 'string' && /^[a-f0-9]{40}$/.test(identity.commit)) installedCommit = identity.commit
} catch { /* An unstamped build cannot confirm an installed update. */ }
const shellUpdater = new ShellUpdater({
  target: autoUpdater, dataDirectory, currentVersion: app.getVersion(),
  updateFeed: process.env['DINKSTER_UPDATE_FEED_URL'], packaged: app.isPackaged,
  installedExecutable: app.getPath('exe'),
  ...(installedCommit ? { installedCommit } : {}),
  ...(installedMacApp ? { installedMacApp } : {}),
  diagnostic: (message) => { void shellLog.append(message) },
  onStatus: notifyUpdates,
})
let windowLayout: WindowLayout = defaultWindowLayout()
let layoutWriteTimer: ReturnType<typeof setTimeout> | undefined
let lifecycleLease: LifecycleLease | undefined
let credentialStore: CredentialStore | undefined
let tray: Tray | undefined
let quitting = false
let windowsReady = false
let keepRunning = false

function serializeLifecycle<T>(action: () => Promise<T>): Promise<T> {
  return lifecycleQueue.run(action)
}

function senderWindowId(event: Electron.IpcMainInvokeEvent): string {
  const entry = [...windows].find(([, managed]) => managed.webContents === event.sender)
  if (!entry) throw new Error('window is not registered')
  return entry[0]
}

function trustedIpc(event: Electron.IpcMainInvokeEvent): void {
  const id = senderWindowId(event)
  const managed = windows.get(id)!
  if (quitting || !isTrustedDesktopIpc(managed.webContents, managed.webContents.mainFrame,
    documents.get(id)?.origin, event.sender, event.senderFrame)) {
    throw new Error('desktop capability denied for an untrusted renderer')
  }
}

async function currentHome(): Promise<HomeStatus> {
  const status = await home.status()
  if (!status || !homeIdentity || status.supervisor.pid !== homeIdentity.supervisor.pid || status.instance !== homeIdentity.instance) {
    throw new Error('The Dinkster process changed; reopen Dinkster')
  }
  return status
}

async function managedFolderChoice(event: Electron.IpcMainInvokeEvent, backendUrl: unknown): Promise<() => Promise<void>> {
  trustedIpc(event)
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  const page = new URL(href)
  const target = typeof backendUrl === 'string' ? new URL(backendUrl) : undefined
  const projects = page.searchParams.getAll('dinksterProject')
  if (!target || target.origin !== new URL(home.url).origin || target.origin !== page.origin
    || target.pathname !== '/' || target.username || target.password || target.search || target.hash
    || projects.length > 1 || (projects.length === 1 && !validProjectId(projects[0]))) {
    throw new Error('Folder choice requires the owned local Dinkster page')
  }
  // Choosing a setup folder does not grant access to an executing project's files.
  const owner = await home.ownedStatus()
  const revalidate = async (): Promise<void> => {
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The requesting folder document changed')
    const status = await home.ownedStatus()
    if (status.instance !== owner.instance || status.supervisor.pid !== owner.supervisor.pid) throw new Error('The folder chooser process changed')
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The requesting folder document changed')
  }
  await revalidate()
  return revalidate
}

async function managedFiles(event: Electron.IpcMainInvokeEvent, backendUrl: unknown): Promise<{
  url: string; project: string; execution: string; distribution?: string; revalidate(): Promise<void>
}> {
  trustedIpc(event)
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  const project = new URL(href).searchParams.get('dinksterProject')
  if (!validProjectId(project) || new URL(href).searchParams.getAll('dinksterProject').length !== 1) throw new Error('Invalid folder-project context')
  requireLocalFiles(backendUrl, href, true)
  const url = new URL(backendUrl as string).origin
  const currentBinding = async (): Promise<{ binding: string; execution: string }> => {
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The requesting project document changed')
    const status = await home.ownedStatus(project)
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The requesting project document changed')
    const execution = status.execution
    const engine = execution?.engine
    const installation = execution?.installation
    if (status.state !== 'ready' || typeof status.homeId !== 'string' || !status.homeId
      || execution?.host?.kind !== 'native' || execution.host.distribution !== null
      || execution.project?.id !== project || !Number.isSafeInteger(execution.project.revision) || execution.project.revision < 1
      || typeof installation?.id !== 'string' || !installation.id || typeof installation.root !== 'string' || !isAbsolute(installation.root)
      || installation.root !== status.open?.root || engine?.name !== status.open.engine
      || typeof engine?.name !== 'string' || !engine.name || !Number.isSafeInteger(engine.generation) || engine.generation < 1
      || typeof engine.instance !== 'string' || !engine.instance || typeof engine.url !== 'string'
      || typeof execution.filesystem?.binding !== 'string' || !/^blake3:[a-f0-9]{64}$/.test(execution.filesystem.binding)) {
      throw new Error('Native file access requires authoritative execution-host and filesystem provenance')
    }
    const target = new URL(engine.url)
    if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || target.href !== `${target.origin}/`
      || (url !== new URL(home.url).origin && url !== new URL(status.installationFrontend ?? '').origin)) {
      throw new Error('The document is not served by the verified native execution context')
    }
    const snapshot = JSON.stringify(execution)
    return { execution: snapshot, binding: JSON.stringify([status.homeId, snapshot, status.installationFrontend ?? null]) }
  }
  const initial = await currentBinding()
  return { url, project, execution: initial.execution, async revalidate() {
    if ((await currentBinding()).binding !== initial.binding) throw new Error('The native execution context changed')
  } }
}

function lifecycleDiagnostic(event: string, details: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ event, at: new Date().toISOString(), pid: process.pid, quitting, ...details })
  console.error(line)
  void shellLog.append(line)
}

app.on('browser-window-created', (_event, panel) => {
  const id = panel.id
  lifecycleDiagnostic('window-created', { id })
  panel.on('close', () => lifecycleDiagnostic('window-close', { id }))
  panel.on('closed', () => lifecycleDiagnostic('window-closed', { id }))
  panel.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    lifecycleDiagnostic('navigation-started', { id, inPlace, mainFrame })
  })
  panel.webContents.on('did-finish-load', () => lifecycleDiagnostic('navigation-finished', { id }))
  panel.webContents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    lifecycleDiagnostic('navigation-failed', { id, code, description, mainFrame })
  })
  panel.webContents.on('render-process-gone', (_event, details) => {
    lifecycleDiagnostic('renderer-gone', { id, reason: details.reason, exitCode: details.exitCode })
  })
})
app.on('will-quit', () => lifecycleDiagnostic('will-quit'))
app.on('quit', (_event, exitCode) => lifecycleDiagnostic('quit', { exitCode }))

function windowContext(id: string): DesktopWindowContext {
  const workspace = windowLayout.workspaces.find((candidate) => candidate.id === id)
  if (workspace) return { id: workspace.id, kind: 'primary' }
  const child = windowLayout.children.find((candidate) => candidate.id === id)
  if (!child) throw new Error('window is not registered')
  return child.kind === 'workflow' ? { id: child.id, kind: 'workflow', workflowId: child.workflowId }
    : { id: child.id, kind: 'panel', panelId: child.panelId, returnPlacement: child.returnPlacement }
}

function windowProject(id: string): string | undefined {
  return windowLayout.workspaces.find((workspace) => workspace.id === id)?.projectId
    ?? windowLayout.children.find((child) => child.id === id)?.projectId
}

function publicWindowLayout(projectId: string | undefined): DesktopWindowLayout {
  return { windows: [
    ...windowLayout.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => workspace.id),
    ...windowLayout.children.filter((child) => child.projectId === projectId).map((child) => child.id),
  ].map(windowContext) }
}

function broadcastToWindows(channel: string, value: (id: string) => unknown): void {
  for (const [id, managed] of windows) {
    if (!managed.isDestroyed() && !managed.webContents.isDestroyed()) managed.webContents.send(channel, value(id))
  }
}

function sendWindowLayout(): void {
  broadcastToWindows('desktop:window-layout-changed', (id) => publicWindowLayout(windowProject(id)))
}

function persistWindowLayout(): Promise<void> {
  return layoutPersistenceQueue.run(() => writeWindowLayout(dataDirectory, windowLayout))
}

function scheduleWindowLayoutWrite(): void {
  if (layoutWriteTimer !== undefined) clearTimeout(layoutWriteTimer)
  layoutWriteTimer = setTimeout(() => {
    layoutWriteTimer = undefined
    void persistWindowLayout().catch(logFailure)
  }, 250)
}

function logFailure(error: unknown): void {
  void shellLog.append(redactDiagnosticText(error instanceof Error ? error.stack ?? error.message : String(error)))
}

async function desktopInfo(): Promise<DesktopInfo> {
  const storageBytes = await desktopStorageBytes(dataDirectory)
  const restartBlockedReason = !app.isPackaged ? 'Manager updates require an installed Desktop build'
    : launcher.attempt || shellUpdater.status.state === 'health-required' ? 'Open a project to confirm the current Desktop and owned Home before updating the manager' : undefined
  return { appVersion: app.getVersion(), storageBytes, automaticInstall: shellUpdater.automaticInstall,
    automaticChecks: shellUpdater.automaticChecks, automaticDownload: shellUpdater.automaticDownload,
    tools: { ...launcher.status(home.owned, bundledManagerManifest()),
      ...(home.owned && restartBlockedReason ? { restartBlockedReason } : {}) }, update: home.owned && launcher.attempt
    ? { state: 'health-required', detail: 'Open a project to confirm Home health', healthAttempt: launcher.attempt }
    : shellUpdater.status }
}

function notifyUpdates(): void { void sendInfo().catch(logFailure) }

async function sendInfo(): Promise<void> {
  const info = await desktopInfo()
  broadcastToWindows('desktop:info-changed', () => info)
}

async function shutdown(): Promise<void> {
  lifecycleDiagnostic('shutdown-requested')
  if (quitting) return
  quitting = true
  await windowQueue.run(async () => {})
  try {
    await wslHost.close()
    lifecycleDiagnostic('shutdown-stopping-home')
    await home.stop()
    lifecycleDiagnostic('shutdown-home-stopped')
    if (layoutWriteTimer !== undefined) clearTimeout(layoutWriteTimer)
    if (!setupRoot) await persistWindowLayout()
    for (const managed of windows.values()) managed.destroy()
    windows.clear()
    documents.clear()
    tray?.destroy()
    await lifecycleLease?.release()
    lifecycleLease = undefined
    lifecycleDiagnostic('shutdown-exit')
    app.exit(0)
  } catch (error) {
    quitting = false
    lifecycleDiagnostic('shutdown-failed', { error: error instanceof Error ? error.name : 'unknown' })
    logFailure(error)
    await dialog.showMessageBox({ type: 'error', title: 'Dinkster could not quit',
      message: 'Dinkster could not stop every process it started.', detail: 'Dinkster is still running. Inspect its support report before trying Quit again.' })
  }
}

function displayWorkAreas(): readonly { x: number; y: number; width: number; height: number; primary?: boolean }[] {
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((display) => ({ ...display.workArea, ...(display.id === primaryId ? { primary: true } : {}) }))
}

function placementFor(id: string): WorkspaceWindow | ChildWindow {
  const found = windowLayout.workspaces.find((candidate) => candidate.id === id) ?? windowLayout.children.find((candidate) => candidate.id === id)
  if (!found) throw new Error('window placement is not registered')
  return found
}

function queryFor(id: string): string {
  const context = windowContext(id)
  const params = new URLSearchParams({ dinksterWindow: context.id, dinksterWindowKind: context.kind })
  if (context.kind === 'workflow') params.set('dinksterWorkflow', context.workflowId)
  if (context.kind === 'panel') params.set('dinksterPanel', context.panelId)
  const project = windowProject(id)
  if (project) params.set('dinksterProject', project)
  return params.toString()
}

async function createManagedWindow(id: string): Promise<BrowserWindow> {
  const placement = placementFor(id)
  const bounds = normalizeWindowBounds(placement.bounds, displayWorkAreas())
  windowLayout = updateWindowPlacement(windowLayout, id, { bounds })
  const managed = new BrowserWindow({
    ...windowChromeOptions(chrome), ...bounds, minWidth: Math.min(900, bounds.width), minHeight: Math.min(640, bounds.height),
    show: false, title: desktopTitle(services), icon: applicationIcon(), backgroundColor: windowBackground(),
    webPreferences: secureWebPreferences(join(app.getAppPath(), 'dist', 'preload.cjs')),
  })
  installWindowChrome(managed, chrome, undefined, services)
  managed.on('page-title-updated', (event) => event.preventDefault())
  restartBarrier?.invalidate('A Desktop window opened during restart')
  windows.set(id, managed)
  documents.set(id, { origin: new URL(home.url).origin })
  denyRendererPermissions(managed.webContents.session)
  managed.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const bindDocument = (address: string): void => {
    restartBarrier?.invalidate('A Desktop document changed during restart')
    const origin = new URL(address).origin
    if (!frontendOrigins.has(origin)) return
    documents.set(id, { origin })
    if (windowLayout.workspaces.some((workspace) => workspace.id === id)) {
      const project = new URL(address).searchParams.get('dinksterProject') ?? undefined
      if (project === undefined || validProjectId(project)) {
        windowLayout = setWorkspaceProject(windowLayout, id, project)
        scheduleWindowLayoutWrite()
        sendWindowLayout()
      }
    }
  }
  managed.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
    if (mainFrame) restartBarrier?.invalidate('A Desktop window navigated during restart')
    if (mainFrame) documents.delete(id)
  })
  managed.webContents.on('render-process-gone', () => restartBarrier?.invalidate('A Desktop renderer stopped during restart'))
  managed.on('closed', () => restartBarrier?.invalidate('A Desktop window disappeared during restart'))
  managed.webContents.on('did-navigate', (_event, address) => bindDocument(address))
  managed.webContents.on('did-navigate-in-page', (_event, address, mainFrame) => { if (mainFrame) bindDocument(address) })
  managed.webContents.on('will-navigate', (event, address) => {
    if (new URL(address).origin === new URL(home.url).origin) return
    event.preventDefault()
    void currentHome().then(async (status) => {
      const selected = status.installationFrontend && new URL(status.installationFrontend)
      const target = new URL(address)
      if (!selected || selected.protocol !== 'http:' || selected.hostname !== '127.0.0.1'
        || target.username || target.password || target.origin !== selected.origin || managed.isDestroyed()) return
      frontendOrigins.add(selected.origin)
      await managed.loadURL(address)
    }).catch(logFailure)
  })
  managed.webContents.on('will-redirect', (event, address) => {
    if (new URL(address).origin !== documents.get(id)?.origin) event.preventDefault()
  })
  managed.once('ready-to-show', () => {
    if (placement.maximized) managed.maximize()
    managed.show()
  })
  const recordPlacement = (): void => {
    if (managed.isDestroyed() || managed.isMaximized()) return
    windowLayout = updateWindowPlacement(windowLayout, id, { bounds: managed.getBounds() })
    scheduleWindowLayoutWrite()
  }
  managed.on('move', recordPlacement)
  managed.on('resize', recordPlacement)
  managed.on('maximize', () => { windowLayout = updateWindowPlacement(windowLayout, id, { maximized: true }); scheduleWindowLayoutWrite() })
  managed.on('unmaximize', () => { windowLayout = updateWindowPlacement(windowLayout, id, { maximized: false, bounds: managed.getBounds() }); scheduleWindowLayoutWrite() })
  managed.once('closed', () => wslHost.cancelOwner(id))
  managed.on('close', (event) => {
    if (quitting) return
    if (restartBarrier) {
      event.preventDefault()
      restartBarrier.invalidate('A Desktop window was closed during restart')
      return
    }
    if (id === 'primary') {
      event.preventDefault()
      if (keepRunning) managed.hide()
      else setImmediate(() => { void serializeLifecycle(shutdown) })
      return
    }
    if (redockingWindows.delete(id)) return
    windows.delete(id)
    documents.delete(id)
    pendingDeepLinks.delete(id)
    windowLayout = removeWindow(windowLayout, id)
    scheduleWindowLayoutWrite()
    queueMicrotask(sendWindowLayout)
  })
  const url = new URL(home.url)
  url.search = queryFor(id)
  try { await managed.loadURL(url.toString()) }
  catch (error) { windows.delete(id); documents.delete(id); managed.destroy(); throw error }
  return managed
}

async function createHomeSetup(root: string): Promise<void> {
  if (!home.owned) throw new Error('Quit the running Home before opening Home setup.')
  await home.openHomeSetup(root)
  const owner = await home.ownedStatus()
  const isolated = session.fromPartition(`home-setup-${randomUUID()}`, { cache: false })
  denyRendererPermissions(isolated)
  const check = async (event?: Electron.IpcMainInvokeEvent) => {
    const status = await home.ownedStatus()
    if (quitting || status.state !== 'ready' || status.open?.root !== root || status.open.engine !== 'main'
      || status.instance !== owner.instance || !Number.isSafeInteger(status.selectionEpoch) || status.selectionEpoch !== owner.selectionEpoch
      || (event && (!operator || operator.isDestroyed() || event.sender !== operator.webContents
        || event.senderFrame !== operator.webContents.mainFrame || event.senderFrame.url !== setupUrl))) {
      throw new Error('Home setup is no longer available')
    }
  }
  const request = async (operation: 'status' | 'sign-in') => {
    // Chromium supplies same-origin fetch metadata. Keep the response out of the page's JS world.
    if (panel.webContents.getURL() !== setupUrl) throw new Error('Unexpected Home setup page')
    return await panel.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `
      fetch('/api/account/home-setup', {
        method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operation: '${operation}' }),
      }).then(response => {
        if (response.status !== 200) throw new Error('Dedicated Home setup unavailable')
        return response.json()
      })` }]) as { dedicated?: boolean; signedIn?: boolean; pending?: boolean; authorizationUrl?: unknown }
  }
  await check()
  const panel = new BrowserWindow({
    title: `${desktopTitle(services)} - Home setup`, show: false, backgroundColor: windowBackground(),
    webPreferences: { ...secureWebPreferences(join(app.getAppPath(), 'dist', 'preload.cjs')),
      session: isolated, additionalArguments: ['--dinkster-home-setup'] },
  })
  operator = panel
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panel.webContents.on('will-navigate', event => event.preventDefault())
  panel.webContents.on('will-redirect', event => event.preventDefault())
  panel.once('closed', () => { operator = undefined })
  ipcMain.handle('desktop:open-home-setup', async event => {
    await check(event)
    panel.show()
    panel.focus()
  })
  ipcMain.handle('desktop:sign-in-home-setup', async event => {
    await check(event)
    const initial = await request('status')
    if (initial.dedicated !== true || initial.signedIn !== false || initial.pending !== false) throw new Error('Home sign-in unavailable')
    await check(event)
    const url = machineStartUrl((await request('sign-in')).authorizationUrl)
    const pending = await request('status')
    if (!url || pending.dedicated !== true || pending.signedIn !== false || pending.pending !== true) throw new Error('No pending Home sign-in')
    await check(event)
    await shell.openExternal(url)
  })
  await panel.loadURL(setupUrl)
  await check()
  if ((await request('status')).dedicated !== true) throw new Error('Home setup requires a dedicated installation')
  await check()
  panel.show()
}

async function createWindows(): Promise<void> {
  homeIdentity = await home.start()
  if (setupRoot) return createHomeSetup(setupRoot)
  // The preload can request new windows before the primary finishes loading.
  await windowQueue.run(async () => {
    const primary = screen.getPrimaryDisplay().workArea
    windowLayout = await readWindowLayout(dataDirectory, defaultWindowLayout({
      x: primary.x + Math.max(0, Math.floor((primary.width - 1440) / 2)),
      y: primary.y + Math.max(0, Math.floor((primary.height - 900) / 2)),
      width: Math.min(1440, primary.width), height: Math.min(900, primary.height),
    }))
    await createManagedWindow('primary')
    let restoreFailed = false
    for (const workspace of windowLayout.workspaces) {
      if (workspace.id === 'primary') continue
      try { await createManagedWindow(workspace.id) }
      catch (error) { windowLayout = removeWindow(windowLayout, workspace.id); restoreFailed = true; logFailure(error) }
    }
    const restored = await restoreChildWindows(windowLayout, (child) => createManagedWindow(child.id).then(() => undefined))
    windowLayout = restored.layout
    for (const failure of restored.failures) { restoreFailed = true; logFailure(failure.error) }
    if (restoreFailed) await persistWindowLayout()
    windowsReady = true
    sendWindowLayout()
  })
  const initial = deepLinkFromArgv(process.argv)
  if (initial) preReadyLinks.push(initial)
  for (const link of preReadyLinks.splice(0)) await routeDeepLink(link)
  if (homeIdentity.frontend !== appDirectory) {
    void dialog.showMessageBox({ type: 'info', title: 'Using the running Dinkster frontend',
      message: 'Dinkster is already running with a different frontend.',
      detail: 'Dinkster is showing the running process\'s frontend, not replacing it with its bundled frontend.' })
  }
}

function validAssignmentId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

async function openChildWindow(child: ChildWindow): Promise<void> {
  windowLayout = addChildWindow(windowLayout, child)
  try { await persistWindowLayout(); await createManagedWindow(child.id) }
  catch (error) { windowLayout = removeWindow(windowLayout, child.id); await persistWindowLayout().catch(() => {}); throw error }
  sendWindowLayout()
}

async function openWorkspaceWindow(projectId: string | undefined, base: { x: number; y: number; width: number; height: number }): Promise<WorkspaceWindow> {
  const workspace: WorkspaceWindow = {
    id: `workspace-${randomUUID()}`,
    bounds: normalizeWindowBounds({ x: base.x + 48, y: base.y + 48, width: base.width, height: base.height }, displayWorkAreas()),
    maximized: false, ...(projectId ? { projectId } : {}),
  }
  windowLayout = addWorkspaceWindow(windowLayout, workspace)
  try { await persistWindowLayout(); await createManagedWindow(workspace.id) }
  catch (error) { windowLayout = removeWindow(windowLayout, workspace.id); await persistWindowLayout().catch(() => {}); throw error }
  sendWindowLayout()
  return workspace
}

function desktopCredentialCipher(): CredentialCipher {
  return { available: () => safeStorage.isEncryptionAvailable(), encrypt: (plain) => safeStorage.encryptString(plain), decrypt: (blob) => safeStorage.decryptString(blob) }
}

function requestOrigin(url: string): string | undefined {
  let parsed: URL
  try { parsed = new URL(url) } catch { return undefined }
  const protocol = parsed.protocol === 'ws:' ? 'http:' : parsed.protocol === 'wss:' ? 'https:' : parsed.protocol
  return protocol === 'http:' || protocol === 'https:' ? `${protocol}//${parsed.host}` : undefined
}

let accountRevision = 0
let startingSignIn = false

ipcMain.handle('desktop:account-sign-in', async (event, ...args: unknown[]) => {
  trustedIpc(event)
  const id = senderWindowId(event)
  const document = documents.get(id)
  if (!document || document.origin !== home.url || args.length || startingSignIn) throw new Error('Sign-in requires Desktop Home')
  const current = async () => {
    const status = await home.ownedStatus()
    trustedIpc(event)
    if (documents.get(id) !== document || status.state !== 'ready' || !status.open?.root || !status.homeId) throw new Error('Sign-in context changed')
    return JSON.stringify([status.instance, status.homeId, status.open.root, status.open.engine])
  }
  const endpoint = `${home.url}/api/account`
  const options = { credentials: 'include', redirect: 'error', cache: 'no-store' } as const
  const account = async () => {
    const status = await event.sender.session.fetch(endpoint, { ...options, signal: AbortSignal.timeout(5000) })
    if (!status.ok) throw new Error()
    return await status.json() as { signedIn?: boolean; signIn?: { state?: string } }
  }
  startingSignIn = true
  try {
    const installation = await current()
    // A second POST during a pending attempt returns its consumed one-use URL.
    const before = await account()
    if (before.signedIn !== false || (before.signIn?.state !== 'idle' && before.signIn?.state !== 'failed')
      || installation !== await current()) throw new Error()
    const response = await event.sender.session.fetch(`${endpoint}/sign-in`, {
      ...options, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(30000),
    })
    if (response.status !== 202) throw new Error()
    const revision = accountRevision
    const url = pendingSignInUrl(services, await response.json())
    if (!url) throw new Error()
    const pending = await account()
    if (pending.signedIn !== false || pending.signIn?.state !== 'pending' || installation !== await current()
      || revision !== accountRevision) throw new Error()
    await shell.openExternal(url)
  } catch {
    throw new Error('Could not open the pending account sign-in')
  } finally {
    startingSignIn = false
  }
})

function applyCredentialHeaders(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
    const origin = requestOrigin(details.url)
    const secret = origin !== undefined ? credentialStore?.secretFor(origin) : undefined
    if (secret !== undefined && !hasAuthorizationHeader(details.requestHeaders)) details.requestHeaders['Authorization'] = `Bearer ${secret}`
    callback({ requestHeaders: details.requestHeaders })
  })
}

function routeDeepLink(link: DesktopDeepLink): Promise<void> {
  if (!windowsReady) { preReadyLinks.push(link); return Promise.resolve() }
  return windowQueue.run(async () => {
    const project = link.projectId
    let target = windowLayout.workspaces.find((workspace) => workspace.projectId === project && windows.has(workspace.id))
    if (!target) target = await openWorkspaceWindow(project, windows.get('primary')?.getBounds() ?? { x: 80, y: 80, width: 1280, height: 800 })
    const queue = pendingDeepLinks.get(target.id) ?? []
    queue.push(link)
    pendingDeepLinks.set(target.id, queue)
    const managed = windows.get(target.id)
    if (managed && !managed.isDestroyed()) { managed.show(); managed.focus(); managed.webContents.send('desktop:deep-link-pending') }
  }).catch(logFailure)
}

for (const [channel, operation] of [
  ['desktop:remote-destinations', 'listDestinations'],
  ['desktop:remote-submit', 'submit'],
  ['desktop:remote-lookup', 'lookup'],
  ['desktop:remote-homes', 'listHomes'],
  ['desktop:remote-projects', 'listProjects'],
  ['desktop:remote-inspection', 'inspectWorkflow'],
  ['desktop:check-inspection', 'checkInspection'],
  ['desktop:remote-original', 'openOriginal'],
] as const) {
  ipcMain.handle(channel, async (event, input: unknown) => {
    trustedIpc(event)
    const id = senderWindowId(event)
    const document = documents.get(id)
    const revision = accountRevision
    const current = async () => {
      const status = await currentHome()
      trustedIpc(event)
      if (!document || documents.get(id) !== document || accountRevision !== revision || !status.homeId
        || (document.origin !== home.url && (!status.installationFrontend || new URL(status.installationFrontend).origin !== document.origin))) {
        throw new Error('The requesting account or document changed')
      }
      return status.homeId
    }
    return remoteProjectsRequest(operation, input, current, (body) => event.sender.session.fetch(`${home.url}/api/account/remote-projects`, {
      method: 'POST', credentials: 'include', redirect: 'error', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body, signal: AbortSignal.timeout(60000),
    }))
  })
}

ipcMain.handle('desktop:locale', (event) => { trustedIpc(event); return app.getLocale() })
ipcMain.handle('desktop:info', (event) => { trustedIpc(event); return desktopInfo() })
ipcMain.handle('desktop:report-update-health', (event, report: unknown) => {
  trustedIpc(event)
  const value = report as { protocol?: unknown; attempt?: unknown; projectId?: unknown } | null
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  const owner = homeIdentity
  if (!value || value.protocol !== 1 || typeof value.attempt !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.attempt)
    || !validProjectId(value.projectId)) throw new Error('Invalid Desktop health report')
  const project = value.projectId
  const revalidate = async (): Promise<void> => {
    trustedIpc(event)
    const projects = new URL(href).searchParams.getAll('dinksterProject')
    if (documents.get(id) !== document || event.senderFrame!.url !== href
      || projects.length !== 1 || projects[0] !== project || windowProject(id) !== project) throw new Error('Desktop health requires the current opened project document')
    const status = await home.ownedProjectHealth(project)
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href || windowProject(id) !== project
      || !owner || homeIdentity !== owner || status.instance !== owner.instance
      || status.supervisor.pid !== owner.supervisor.pid || status.homeId !== owner.homeId) throw new Error('Desktop health requires the owned live Home project authority')
  }
  const attempt = value.attempt
  return serializeLifecycle(async () => {
    await revalidate()
    if (launcher.attempt === attempt) {
      await launcher.confirm(attempt)
      await sendInfo()
      return
    }
    await shellUpdater.reportHealth(attempt, revalidate)
  })
})
ipcMain.handle('desktop:window-context', (event) => { trustedIpc(event); return windowContext(senderWindowId(event)) })
ipcMain.handle('desktop:window-layout', (event) => { trustedIpc(event); return publicWindowLayout(windowProject(senderWindowId(event))) })
ipcMain.handle('desktop:open-workflow-window', (event, workflowId: unknown, x: unknown, y: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  if (!validAssignmentId(workflowId)) throw new Error('invalid workflow id')
  const senderId = senderWindowId(event)
  const project = windowProject(senderId)
  const existing = windowLayout.children.find((child) => child.kind === 'workflow' && child.workflowId === workflowId && child.projectId === project)
  if (existing) { windows.get(existing.id)?.show(); windows.get(existing.id)?.focus(); return }
  const current = windows.get(senderId)!.getBounds()
  const left = typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : current.x + 48
  const top = typeof y === 'number' && Number.isFinite(y) ? Math.round(y) : current.y + 48
  await openChildWindow({ id: `workflow-${randomUUID()}`, kind: 'workflow', workflowId,
    bounds: normalizeWindowBounds({ x: left, y: top, width: current.width, height: current.height }, displayWorkAreas()),
    maximized: false, ...(project ? { projectId: project } : {}) })
}))
ipcMain.handle('desktop:open-panel-window', (event, panelId: unknown, returnPlacement: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  if (!validAssignmentId(panelId) || (returnPlacement !== 'dock' && returnPlacement !== 'rail' && returnPlacement !== 'bottom')) throw new Error('invalid panel window request')
  const senderId = senderWindowId(event)
  const project = windowProject(senderId)
  const existing = windowLayout.children.find((child) => child.kind === 'panel' && child.panelId === panelId && child.projectId === project)
  if (existing) { windows.get(existing.id)?.show(); windows.get(existing.id)?.focus(); return }
  const current = windows.get(senderId)!.getBounds()
  await openChildWindow({ id: `panel-${randomUUID()}`, kind: 'panel', panelId, returnPlacement: returnPlacement as DesktopPanelPlacement,
    bounds: normalizeWindowBounds({ x: current.x + 64, y: current.y + 64, width: Math.min(900, current.width), height: Math.min(700, current.height) }, displayWorkAreas()),
    maximized: false, ...(project ? { projectId: project } : {}) })
}))
ipcMain.handle('desktop:redock-window', (event) => windowQueue.run(async () => {
  trustedIpc(event)
  const id = senderWindowId(event)
  if (windowLayout.workspaces.some((workspace) => workspace.id === id)) return
  const managed = windows.get(id)
  redockingWindows.add(id)
  windows.delete(id)
  documents.delete(id)
  windowLayout = removeWindow(windowLayout, id)
  try { await persistWindowLayout() }
  catch (error) { scheduleWindowLayoutWrite(); throw error }
  finally { if (managed && !managed.isDestroyed()) managed.close(); redockingWindows.delete(id); sendWindowLayout() }
}))
ipcMain.handle('desktop:switch-project', (event, projectId: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  const id = senderWindowId(event)
  if (!windowLayout.workspaces.some((workspace) => workspace.id === id)) throw new Error('projects are switched from a workspace window')
  if (!validProjectId(projectId)) throw new Error('invalid project id')
  const next = projectId
  if (windowProject(id) === next) return
  const previousProject = windowProject(id)
  windowLayout = setWorkspaceProject(windowLayout, id, next)
  try {
    await persistWindowLayout()
    const url = new URL(home.url)
    url.search = queryFor(id)
    await windows.get(id)?.loadURL(url.toString())
  } catch (error) {
    if (windowLayout.workspaces.some((workspace) => workspace.id === id)) {
      windowLayout = setWorkspaceProject(windowLayout, id, previousProject)
      await persistWindowLayout().catch(() => {})
      const url = new URL(home.url)
      url.search = queryFor(id)
      await windows.get(id)?.loadURL(url.toString()).catch(() => {})
    }
    throw error
  }
  sendWindowLayout()
}))
ipcMain.handle('desktop:open-project-window', (event, projectId: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  if (!validProjectId(projectId)) throw new Error('invalid project id')
  await openWorkspaceWindow(projectId, windows.get(senderWindowId(event))!.getBounds())
}))
let openingOriginal = false
ipcMain.handle('desktop:open-connected-original', async (event, selection: unknown) => {
  trustedIpc(event)
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  if (openingOriginal || document?.origin !== home.url || new URL(href).pathname !== '/'
    || !windowLayout.workspaces.some(window => window.id === id)) throw new Error('Select a project from Desktop Home')
  const url = connectedOriginal(selection, home.url)
  const checkCaller = () => {
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('Desktop page changed')
  }
  openingOriginal = true
  try {
    const { response } = await dialog.showMessageBox(windows.get(id)!, {
      type: 'question', title: 'Dinkster', message: 'Open original in browser?',
      detail: `Project: ${url.searchParams.get('dinksterProject')}\nHome: ${url.origin}\n\nContinue only if you trust this Home. Saving changes the original project.`,
      buttons: ['Cancel', 'Open in browser'], defaultId: 0, cancelId: 0,
    })
    if (response !== 1) return
    checkCaller()
    await checkConnectedOriginal(url)
    await currentHome()
    checkCaller()
    await shell.openExternal(url.href)
  } catch {
    throw new Error('Could not open the connected project')
  } finally {
    openingOriginal = false
  }
})
ipcMain.handle('desktop:take-deep-links', (event) => {
  trustedIpc(event)
  const id = senderWindowId(event)
  const links = pendingDeepLinks.get(id) ?? []
  pendingDeepLinks.delete(id)
  return links
})
ipcMain.handle('desktop:connection-credentials', (event) => {
  trustedIpc(event)
  return { custody: credentialStore !== undefined && safeStorage.isEncryptionAvailable(), profiles: credentialStore?.list().map((entry) => entry.profileId) ?? [] }
})
const CONNECTION_PROFILE_ID = /^cp-[a-z0-9-]{1,64}$/
ipcMain.handle('desktop:set-connection-credential', async (event, profileId: unknown, url: unknown, secret: unknown) => {
  trustedIpc(event)
  if (typeof profileId !== 'string' || !CONNECTION_PROFILE_ID.test(profileId)) throw new Error('invalid connection profile id')
  if (!credentialStore) throw new Error('the credential store is not ready')
  if (secret === null) { await credentialStore.remove(profileId); applyCredentialHeaders(); return }
  if (typeof secret !== 'string' || secret.length === 0 || secret.length > 4096) throw new Error('invalid credential')
  const origin = credentialOrigin(url)
  if (origin === undefined) throw new Error('credentials require an http(s) server address')
  await credentialStore.set(profileId, origin, secret)
  applyCredentialHeaders()
})
ipcMain.handle('desktop:retire-connection-profile', async (event, profileId: unknown) => {
  trustedIpc(event)
  if (typeof profileId !== 'string' || !CONNECTION_PROFILE_ID.test(profileId)) throw new Error('invalid connection profile id')
  if (!credentialStore) throw new Error('the credential store is not ready')
  await credentialStore.retire(profileId)
  applyCredentialHeaders()
})
async function prepareInstaller(update: LocalDesktopUpdate): Promise<string | undefined> {
  if (process.platform === 'linux') {
    const installed = process.env['APPIMAGE']
    if (!installed) throw new Error('In-app Linux updates require an installed writable AppImage')
    return prepareAppImageSwap(update, installed)
  }
  if (process.platform === 'win32') {
    if (!(autoUpdater instanceof updater.NsisUpdater)) throw new Error('Windows updates require the installed NSIS updater')
    await prepareWindowsUpdate(update, autoUpdater)
  } else if (process.platform !== 'darwin') throw new Error('This platform cannot install Desktop updates')
  return undefined
}

async function handoff(update?: LocalDesktopUpdate, swap?: string): Promise<void> {
  // Squirrel can start applying bytes as soon as it reports native readiness.
  if (update && process.platform === 'darwin') await prepareMacUpdate(update, macUpdater)
  const image = swap ? await activateAppImageSwap(swap) : process.platform === 'linux' && process.env['APPIMAGE']
  if (image && !swap) {
    if (!isAbsolute(image)) throw new Error('An absolute AppImage path is required for restart')
    await verifyAppImage(image)
  } else if (!update) app.relaunch()
  quitting = true
  await lifecycleLease?.release()
  lifecycleLease = undefined
  if (image) {
    // Electron's Linux relaunch helper sets NoNewPrivs, preventing a fresh FUSE
    // mount. Start the AppImage directly with the current process protections.
    app.releaseSingleInstanceLock()
    try {
      const child = spawn(image, process.argv.slice(1).filter(arg => !arg.startsWith('dinkster://')),
        { detached: true, stdio: 'ignore' })
      await once(child, 'spawn')
      child.unref()
    } catch (error) {
      if (!app.requestSingleInstanceLock({ services, setupRoot })) return app.exit(1)
      lifecycleLease = await acquireLifecycleLease(dataDirectory)
      if (swap) await restoreAppImageSwap(swap)
      throw error
    }
  }
  if (update && process.platform === 'darwin') macUpdater.quitAndInstall()
  else if (update && process.platform === 'win32') autoUpdater.quitAndInstall(false, true)
  else app.exit(0)
}

async function restartOwned(event: Electron.IpcMainInvokeEvent, digest: string, version: string,
  recordHandoff: () => Promise<void>, update?: LocalDesktopUpdate): Promise<void> {
  trustedIpc(event)
  const participants: UpdateWindowParticipant[] = [...windows].map(([id, window]) => {
    if (window.isDestroyed()) throw new Error('A Desktop window closed before restart')
    const document = documents.get(id)
    const href = window.webContents.mainFrame.url
    if (!document || !frontendOrigins.has(new URL(href).origin)) throw new Error('Every Desktop window must finish loading before restart')
    return { id, document, href,
      current: () => windows.get(id) === window && !window.isDestroyed()
        && documents.get(id) === document && window.webContents.mainFrame.url === href,
      send: (request: import('./types.js').DesktopUpdateRestartRequest) => window.webContents.send('desktop:update-restart', request) }
  })
  const barrier = new UpdateRestartBarrier(participants, senderWindowId(event), { digest, version })
  restartBarrier = barrier
  let homeStopped = false
  try {
    await home.update(barrier.attempt, digest, async (commitAndStop) => {
      wslHost.assertUpdateIdle()
      await barrier.prepare()
      await persistWindowLayout()
      barrier.assertCurrent()
      wslHost.assertUpdateIdle()
      const swap = update ? await prepareInstaller(update) : undefined
      barrier.assertCurrent()
      await commitAndStop()
      homeStopped = true
      wslHost.assertUpdateIdle()
      await wslHost.close()
      barrier.assertCurrent()
      await recordHandoff()
      barrier.assertCurrent()
      await handoff(update, swap)
    })
  } catch (error) {
    quitting = false
    barrier.abort()
    lifecycleLease ??= await acquireLifecycleLease(dataDirectory)
    if (homeStopped) {
      if (!update) await launcher.cancelHandoff()
      homeIdentity = await home.start()
    }
    throw error
  } finally { restartBarrier = undefined }
}

ipcMain.handle('desktop:set-automatic-install', async (event, enabled: unknown) => {
  trustedIpc(event)
  if (typeof enabled !== 'boolean') throw new Error('Invalid automatic installation setting')
  await shellUpdater.setAutomaticInstall(enabled)
})
ipcMain.handle('desktop:set-automatic-checks', async (event, enabled: unknown) => {
  trustedIpc(event)
  if (typeof enabled !== 'boolean') throw new Error('Invalid automatic check setting')
  await shellUpdater.setAutomaticChecks(enabled)
})
ipcMain.handle('desktop:set-automatic-download', async (event, enabled: unknown) => {
  trustedIpc(event)
  if (typeof enabled !== 'boolean') throw new Error('Invalid automatic download setting')
  await shellUpdater.setAutomaticDownload(enabled)
})

function bundledManagerManifest(): string | undefined { return shellUpdater.toolsManifestSha256 }

async function toolsAuthority(event: Electron.IpcMainInvokeEvent): Promise<() => Promise<void>> {
  trustedIpc(event)
  if (!app.isPackaged || !home.owned) throw new Error('Only installed Desktop can update its own Home')
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  const owner = await home.ownedStatus()
  const revalidate = async () => {
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The manager review document changed')
    const current = await home.ownedStatus()
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href
      || current.instance !== owner.instance || current.supervisor.pid !== owner.supervisor.pid) throw new Error('The manager review owner changed')
  }
  await revalidate()
  return revalidate
}

ipcMain.handle('desktop:check-tools', async (event) => {
  const revalidate = await toolsAuthority(event)
  await launcher.check(async () => { const envelope = await home.stableTools(); await revalidate(); return envelope }, notifyUpdates)
})
ipcMain.handle('desktop:download-and-restart-tools', (event, offerSha256: unknown) => serializeLifecycle(() => windowQueue.run(async () => {
  const revalidate = await toolsAuthority(event)
  if (typeof offerSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(offerSha256)) throw new Error('Invalid reviewed manager offer')
  // Resolve a concurrent Desktop discovery before authorizing a second payload.
  await shellUpdater.check()
  await revalidate()
  if (!home.owned || shellUpdater.status.state === 'health-required') throw new Error('Confirm the owned Desktop before updating tools')
  await launcher.downloadAndRestart(offerSha256, () => home.stableTools(),
    (digest, version, approve) => restartOwned(event, digest, version, approve), notifyUpdates, revalidate, bundledManagerManifest, installedMacApp)
})))
ipcMain.handle('desktop:check-for-updates', async (event) => { trustedIpc(event); await shellUpdater.check() })
ipcMain.handle('desktop:download-update', async (event, offerSha256: unknown) => {
  trustedIpc(event)
  if (typeof offerSha256 !== 'string') throw new Error('Invalid reviewed Desktop offer')
  const id = senderWindowId(event)
  const document = documents.get(id)
  const href = event.senderFrame!.url
  await shellUpdater.download(offerSha256, false, async () => {
    trustedIpc(event)
    if (documents.get(id) !== document || event.senderFrame!.url !== href) throw new Error('The Desktop review document changed')
  })
})
ipcMain.handle('desktop:install-update', (event) => serializeLifecycle(() => windowQueue.run(async () => {
  trustedIpc(event)
  if (launcher.attempt) throw new Error('Confirm Home health before updating Desktop')
  await shellUpdater.install((update, record) => restartOwned(event, update.digest, update.offer.version, record, update))
})))
ipcMain.handle('desktop:update-restart-reply', (event, reply: unknown) => {
  trustedIpc(event)
  if (!restartBarrier) throw new Error('No Desktop restart is pending')
  const id = senderWindowId(event)
  restartBarrier.reply(id, documents.get(id), event.senderFrame!.url, reply)
})
ipcMain.handle('desktop:wsl-status', (event) => { trustedIpc(event); return wslHost.status() })
ipcMain.handle('desktop:wsl-prepare', (event) => serializeLifecycle(async () => { trustedIpc(event); return wslHost.startPrepare(senderWindowId(event)) }))
// Settle queued starts and the native picker before confirming that no job exists.
ipcMain.handle('desktop:wsl-active-job', (event) => {
  if (restartBarrier) { trustedIpc(event); return wslHost.activeJob(senderWindowId(event)) }
  return serializeLifecycle(async () => {
  trustedIpc(event)
  return wslHost.activeJob(senderWindowId(event))
  })
})
ipcMain.handle('desktop:wsl-job', (event, id: unknown) => {
  trustedIpc(event)
  if (typeof id !== 'string') throw new Error('Invalid WSL job id')
  return wslHost.job(senderWindowId(event), id)
})
ipcMain.handle('desktop:wsl-cancel-job', (event, id: unknown) => {
  trustedIpc(event)
  if (typeof id !== 'string') throw new Error('Invalid WSL job id')
  return wslHost.cancelJob(senderWindowId(event), id)
})
ipcMain.handle('desktop:wsl-project-root', (event, id: unknown) => serializeLifecycle(async () => {
  trustedIpc(event)
  if (!validProjectId(id)) throw new Error('Invalid WSL project id')
  await wslHost.configureHome(home.launcherTools)
  trustedIpc(event)
  return wslHost.projectRoot(id)
}))
ipcMain.handle('desktop:wsl-copy-models', (event) => serializeLifecycle(async () => {
  trustedIpc(event)
  const result = await dialog.showOpenDialog(windows.get(senderWindowId(event))!, { title: 'Copy a Windows model folder to the private WSL disk', properties: ['openDirectory'] })
  trustedIpc(event)
  const path = result.filePaths[0]
  return result.canceled || !path ? undefined : wslHost.startCopy(senderWindowId(event), path)
}))
ipcMain.handle('desktop:file-capabilities', async (event, backendUrl: unknown) => {
  let folder: (() => Promise<void>) | undefined
  try { folder = await managedFolderChoice(event, backendUrl) }
  catch { /* Other native capabilities still require project execution provenance. */ }
  let context: Awaited<ReturnType<typeof managedFiles>>
  try { context = await managedFiles(event, backendUrl) }
  catch {
    if (folder) await folder()
    return { nativeFolderChoice: !!folder, reveal: false, resolvePath: false, importFile: false, importProgress: false }
  }
  const { url, project, revalidate, distribution } = context
  const { resolvePath, importFile, importProgress } = await nativeFileCapabilities(url)
  let exact = false
  try { await assetLocations(url, { digest: `blake3:${'0'.repeat(64)}`, scope: 'local', project }, project, distribution); exact = true }
  catch { /* Folder choice does not depend on exact-file lookup support. */ }
  await revalidate()
  return { nativeFolderChoice: true, reveal: exact, resolvePath, importFile, importProgress }
})
ipcMain.handle('desktop:choose-directory', async (event, backendUrl: unknown) => {
  const revalidate = await managedFolderChoice(event, backendUrl).catch(async () => (await managedFiles(event, backendUrl)).revalidate)
  const parent = BrowserWindow.fromWebContents(event.sender)
  if (!parent) throw new Error('The requesting window is no longer available')
  const result = await chooseDirectory(app.isPackaged, () => dialog.showOpenDialog(parent, { title: 'Choose a folder', properties: ['openDirectory'] }))
  await revalidate()
  const path = result.filePaths[0]
  return result.canceled || !path ? undefined : path
})
ipcMain.handle('desktop:reveal-model-location', async (event, backendUrl: unknown, location: unknown) => {
  const context = await managedFiles(event, backendUrl)
  await revealModelLocation(context.url, location, context.project, shell, context.revalidate, context.distribution)
})
ipcMain.handle('desktop:resolve-dropped-file', async (event, backendUrl: unknown, path: unknown) => {
  const context = await managedFiles(event, backendUrl)
  return resolveDroppedPath(context.url, path, context.project, context.revalidate, context.execution, context.distribution)
})
const fileImports = new Map<string, { controller: AbortController; frame: Electron.WebFrameMain }>()
ipcMain.handle('desktop:import-file', async (event, backendUrl: unknown, path: unknown, destination: unknown, id: unknown) => {
  if (id === undefined) {
    const context = await managedFiles(event, backendUrl)
    return importNativeFile(context.url, path, destination, context.project, context.revalidate, context.distribution)
  }
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid file import id')
  const sender = event.sender
  const frame = event.senderFrame
  if (!frame || sender.mainFrame !== frame) throw new Error('File import requires the main document')
  const key = `${sender.id}:${id}`
  if (fileImports.has(key)) throw new Error('File import id is already in use')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const navigating = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame && !inPlace) cancel()
  }
  // Register before authority discovery so an immediate Stop cannot be lost.
  fileImports.set(key, { controller, frame })
  sender.once('destroyed', cancel)
  sender.on('did-start-navigation', navigating)
  try {
    const context = await managedFiles(event, backendUrl)
    return await importNativeFile(context.url, path, destination, context.project, context.revalidate, context.distribution, {
      signal: controller.signal,
      onProgress: (progress) => {
        if (sender.isDestroyed() || sender.mainFrame !== frame) cancel()
        controller.signal.throwIfAborted()
        sender.send('desktop:import-file-progress', id, progress)
      },
    })
  } finally {
    controller.abort()
    fileImports.delete(key)
    sender.removeListener('destroyed', cancel)
    sender.removeListener('did-start-navigation', navigating)
  }
})
ipcMain.handle('desktop:cancel-file-import', (event, id: unknown) => {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Invalid file import id')
  const transfer = fileImports.get(`${event.sender.id}:${id}`)
  if (!transfer) return
  if (event.senderFrame !== transfer.frame || event.sender.mainFrame !== transfer.frame) throw new Error('File import belongs to another document')
  transfer.controller.abort()
})
ipcMain.handle('desktop:reveal-file', async (event, backendUrl: unknown, asset: unknown, location: unknown) => {
  const context = await managedFiles(event, backendUrl)
  return revealFile(context.url, asset, location, context.project, shell, context.revalidate, context.distribution)
})
ipcMain.handle('desktop:save-file', async (event, bytes: unknown, suggestedName: unknown) => {
  trustedIpc(event)
  const id = senderWindowId(event)
  const document = documents.get(id)
  const parent = windows.get(id)!
  const revalidate = (): void => {
    trustedIpc(event)
    if (parent.isDestroyed() || documents.get(id) !== document) throw new Error('The saving window changed')
  }
  return saveFile(bytes, suggestedName, parent, revalidate)
})
autoUpdater.on('error', () => { void shellLog.append('Desktop updater reported an error; startup update status contains the result.') })
let startupInterrupted = false
app.on('before-quit', (event) => {
  lifecycleDiagnostic('before-quit')
  if (quitting) return
  startupInterrupted = true
  restartBarrier?.invalidate('Quit requested during restart')
  event.preventDefault()
  setImmediate(() => { void serializeLifecycle(shutdown) })
})
if (canRegisterDeepLinks(process.argv, process.env)) {
  if (process.defaultApp) {
    if (process.argv[1]) app.setAsDefaultProtocolClient('dinkster', process.execPath, [resolve(process.argv[1])])
  } else app.setAsDefaultProtocolClient('dinkster')
}
const primaryInstance = app.requestSingleInstanceLock({ services, setupRoot })
lifecycleDiagnostic('instance-lock', { primaryInstance, services })
if (!primaryInstance) app.quit()
app.on('second-instance', (_event, argv, _directory, additionalData) => {
  startupInterrupted = true
  if ((additionalData as { setupRoot?: unknown } | undefined)?.setupRoot !== setupRoot) {
    dialog.showErrorBox('Profile in use', 'Quit Dinkster before switching between Home setup and the editor.')
    return
  }
  if (setupRoot) { operator?.show(); operator?.focus(); return }
  const incoming = (additionalData as { services?: unknown } | undefined)?.services
  if (incoming !== services) { dialog.showErrorBox('Hosted services do not match', `Dinkster is already running with ${services} services. Close it before launching with different services.`); return }
  const link = deepLinkFromArgv(argv)
  if (link) { void routeDeepLink(link); return }
  const primary = windows.get('primary')
  if (primary) { primary.show(); primary.focus() }
})
app.on('open-url', (event, url) => { event.preventDefault(); const link = parseDeepLink(url); if (link) void routeDeepLink(link) })
app.on('activate', () => { const primary = operator ?? windows.get('primary'); if (primary) { primary.show(); primary.focus() } })
if (primaryInstance) app.whenReady().then(async () => {
  lifecycleDiagnostic('startup-ready')
  lifecycleLease = await acquireLifecycleLease(dataDirectory)
  await shellLog.append(JSON.stringify({ event: 'desktop-startup', version: app.getVersion(), pid: process.pid }))
  nativeTheme.on('updated', () => { for (const managed of windows.values()) managed.setBackgroundColor(windowBackground()) })
  credentialStore = await CredentialStore.open(join(dataDirectory, 'credentials.json'), desktopCredentialCipher())
  applyCredentialHeaders()
  const interruptInspection = () => {
    for (const managed of windows.values()) {
      if (!managed.isDestroyed()) managed.webContents.send('desktop:inspection-interrupted')
    }
  }
  powerMonitor.on('suspend', interruptInspection)
  powerMonitor.on('resume', interruptInspection)
  session.defaultSession.cookies.on('changed', (_event, cookie) => {
    if (cookie.name !== 'dinkster_account' || cookie.domain !== '127.0.0.1') return
    accountRevision++
    for (const managed of windows.values()) {
      if (!managed.isDestroyed()) managed.webContents.send('desktop:remote-homes-changed')
    }
  })
  lifecycleDiagnostic('windows-loading')
  if (setupRoot) return createWindows()
  await shellUpdater.start()
  // Before the first window there is no owned Home to stop. A live listener
  // belongs to someone else; let the normal startup path adopt it instead.
  if (shellUpdater.automaticInstall && shellUpdater.status.state === 'ready'
    && !deepLinkFromArgv(process.argv) && !await launcher.pendingRestart()) {
    const installed = await serializeLifecycle(() => shellUpdater.installOnStartup(async (update, record) => {
      const requireIdle = async () => {
        wslHost.assertUpdateIdle()
        if (await home.status() || preReadyLinks.length || startupInterrupted || quitting || windows.size) {
          throw new Error('Desktop startup is busy; restart the update later')
        }
      }
      await requireIdle()
      const swap = await prepareInstaller(update)
      await requireIdle()
      await record()
      await requireIdle()
      await handoff(update, swap)
    }))
    if (installed || startupInterrupted && quitting) return
    quitting = false
    lifecycleLease ??= await acquireLifecycleLease(dataDirectory)
  }
  await createWindows()
  lifecycleDiagnostic('windows-loaded')
  // The primary instance holds the host lease; windows never run their own timers.
  let checkingUpdates = false
  const checkUpdates = async () => {
    if (checkingUpdates || !shellUpdater.automaticChecks || quitting) return
    checkingUpdates = true
    try {
      await Promise.all([
        shellUpdater.checkAutomatically().catch(logFailure),
        app.isPackaged && home.owned ? launcher.check(() => home.stableTools(), notifyUpdates).catch(logFailure) : undefined,
      ])
    } finally { checkingUpdates = false }
  }
  void checkUpdates().catch(logFailure)
  const updateTimer = setInterval(() => { void checkUpdates().catch(logFailure) }, 30 * 60_000)
  updateTimer.unref()
  app.once('will-quit', () => clearInterval(updateTimer))
  tray = new Tray(trayIcon())
  tray.setToolTip(desktopTitle(services))
  const navigation: Electron.MenuItemConstructorOptions[] = [
    { id: 'desktop-projects', label: 'Projects', click: () => {
      const primary = windows.get('primary')
      if (primary) { void primary.loadURL(home.url).catch(logFailure); primary.show(); primary.focus() }
    } },
    { label: 'Keep running when the window closes', type: 'checkbox', checked: keepRunning, click: (item) => { keepRunning = item.checked } },
    { label: 'About Dinkster', click: () => { void showAbout(services) } },
    { type: 'separator' },
    { label: 'Quit', click: () => { void serializeLifecycle(shutdown) } },
  ]
  tray.setContextMenu(Menu.buildFromTemplate(navigation))
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: desktopTitle(services), submenu: navigation }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]))
  tray.on('double-click', () => { const primary = windows.get('primary'); if (primary) { primary.show(); primary.focus() } })
}).catch((error: unknown) => {
  lifecycleDiagnostic('startup-failed')
  if (setupRoot) dialog.showErrorBox('Home setup unavailable', 'Quit any running Dinkster using this profile, then check the dedicated installation and try again.')
  logFailure(error)
  app.quit()
})

app.on('window-all-closed', () => {
  lifecycleDiagnostic('window-all-closed')
  if (!keepRunning) void serializeLifecycle(shutdown)
})
