import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain, Menu, MessageChannelMain, nativeTheme, safeStorage, screen, session, shell, Tray } from 'electron'
import updater from 'electron-updater'
import { applicationIcon, showAbout, trayIcon, windowBackground } from './branding.js'
import { defaultDataDirectory, desktopStorageBytes, redactDiagnosticText } from './desktop-manager.js'
import { acquireLifecycleLease, type LifecycleLease } from './lifecycle-lease.js'
import { LifecycleQueue } from './lifecycle-queue.js'
import { HomeProcess, type HomeStatus } from './home-process.js'
import { isTrustedDesktopIpc } from './ipc-security.js'
import { assetLocations, chooseDirectory, importNativeFile, nativeFileCapabilities, requireLocalFiles, resolveDroppedPath, revealFile, revealModelLocation } from './local-files.js'
import { saveFile } from './save-file.js'
import { CredentialStore, credentialOrigin, hasAuthorizationHeader, type CredentialCipher } from './credential-store.js'
import { deepLinkFromArgv, parseDeepLink } from './deep-link.js'
import { RotatingLog } from './rotating-log.js'
import { desktopTitle, parseDesktopServices } from './services.js'
import { ShellUpdater } from './shell-updater.js'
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
const tools = app.isPackaged ? {
  manifest: join(process.resourcesPath, 'tools', toolsRelease.manifest.name),
  sha256: toolsRelease.manifest.sha256,
  release: join(process.resourcesPath, 'tools'),
} : {
  label: toolsRelease.label,
  manifest: `https://releases.dinkster.org/tools/${toolsRelease.label}/tools-manifest.json`,
  sha256: toolsRelease.manifest.sha256,
  release: `https://releases.dinkster.org/tools/${toolsRelease.label}`,
}
const home = new HomeProcess({ frontend: appDirectory, dataDirectory, tools })
let homeIdentity: HomeStatus | undefined
const wslHost = new WslHost(dataDirectory, tools)
if (app.isPackaged && process.platform === 'win32') {
  process.env['DINKSTER_MXC_EXECUTABLE'] = join(process.resourcesPath, 'sandbox', 'wxc-exec.exe')
}
const chrome = readWindowChrome(join(appDirectory, 'site'))
const windows = new Map<string, BrowserWindow>()
const firstWindow = () => windows.values().next().value
const stacking: string[] = []
const documents = new Map<string, { origin: string }>()
const frontendOrigins = new Set([new URL(home.url).origin])
const redockingWindows = new Set<string>()
const closingWorkspaces = new Set<string>()
const pendingDeepLinks = new Map<string, DesktopDeepLink[]>()
const preReadyLinks: DesktopDeepLink[] = []
const lifecycleQueue = new LifecycleQueue()
const windowQueue = new LifecycleQueue()
const layoutPersistenceQueue = new LifecycleQueue()
const shellLog = new RotatingLog(join(dataDirectory, 'logs', 'desktop.log'))
const shellUpdater = new ShellUpdater({
  target: autoUpdater, dataDirectory, currentVersion: app.getVersion(),
  updateFeed: process.env['DINKSTER_UPDATE_FEED_URL'], packaged: app.isPackaged,
  diagnostic: (message) => { void shellLog.append(message) },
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
    throw new Error('The Dinkster process changed; reopen Desktop')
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
  if (workspace) return { id: workspace.viewId ?? workspace.id, kind: 'primary' }
  const child = windowLayout.children.find((candidate) => candidate.id === id)
  if (!child) throw new Error('window is not registered')
  return child.kind === 'workflow' ? { id: child.id, kind: 'workflow', workflowId: child.workflowId }
    : { id: child.id, kind: 'panel', panelId: child.panelId, returnPlacement: child.returnPlacement }
}

function windowProject(id: string): string | undefined {
  return windowLayout.workspaces.find((workspace) => workspace.id === id)?.projectId
    ?? windowLayout.children.find((child) => child.id === id)?.projectId
}

function publicWindowLayout(id: string): DesktopWindowLayout {
  const projectId = windowProject(id)
  return { windows: [
    ...windowLayout.workspaces.filter((workspace) => workspace.projectId === projectId).map((workspace) => workspace.id),
    ...windowLayout.children.filter((child) => child.projectId === projectId &&
      (child.kind !== 'panel' || child.id === id || (child.workspaceId ?? 'primary') === windowContext(id).id)).map((child) => child.id),
  ].map(windowContext) }
}

function broadcastToWindows(channel: string, value: (id: string) => unknown): void {
  for (const [id, managed] of windows) {
    if (!managed.isDestroyed() && !managed.webContents.isDestroyed()) managed.webContents.send(channel, value(id))
  }
}

function sendWindowLayout(): void {
  broadcastToWindows('desktop:window-layout-changed', publicWindowLayout)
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
  return { appVersion: app.getVersion(), storageBytes: await desktopStorageBytes(dataDirectory), update: shellUpdater.status }
}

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
    await home.stop()
    if (layoutWriteTimer !== undefined) clearTimeout(layoutWriteTimer)
    await persistWindowLayout()
    // Let the editor stage pending edits in beforeunload before ending the session.
    await Promise.all([...windows.values()].map((managed) => new Promise<void>((resolve) => {
      if (managed.isDestroyed()) return resolve()
      managed.once('closed', () => resolve())
      managed.close()
    })))
    windows.clear()
    documents.clear()
    tray?.destroy()
    await lifecycleLease?.release()
    lifecycleLease = undefined
    lifecycleDiagnostic('shutdown-exit')
    app.exit(0)
  } catch (error) {
    quitting = false
    logFailure(error)
    await dialog.showMessageBox({ type: 'error', title: 'Dinkster could not quit',
      message: 'Dinkster could not stop every process it started.', detail: 'Desktop is still running. Inspect its support report before trying Quit again.' })
  }
}

function displayWorkAreas(): readonly { x: number; y: number; width: number; height: number; primary?: boolean }[] {
  const primaryId = screen.getPrimaryDisplay().id
  return screen.getAllDisplays().map((display) => ({ ...display.workArea, ...(display.id === primaryId ? { primary: true } : {}) }))
}

function verifyDrafts(managed: BrowserWindow, save: boolean): Promise<boolean> {
  const { port1, port2 } = new MessageChannelMain()
  return new Promise<boolean>((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timeout)
      resolve(ready)
      port1.removeAllListeners()
      port1.close()
    }
    const timeout = setTimeout(() => finish(false), 15000)
    port1.once('message', event => finish(event.data === true))
    port1.once('close', () => finish(false))
    port1.start()
    managed.webContents.postMessage('desktop:prepare-close', save, [port2])
  })
}

async function closeWorkspace(id: string, managed: BrowserWindow, close: () => void): Promise<void> {
  const document = documents.get(id)
  let save = false
  while (!quitting && !managed.isDestroyed() && document && documents.get(id) === document) {
    if (windows.size === 1) { managed.close(); return }
    managed.setEnabled(false)
    try {
      const ready = await verifyDrafts(managed, save)
      if (quitting || managed.isDestroyed() || documents.get(id) !== document) return
      if (ready) {
        await windowQueue.run(async () => {
          if (quitting || managed.isDestroyed() || documents.get(id) !== document) return
          if (windows.size === 1) { managed.close(); return }
          // Chromium batches the workspace owner and pane layout separately from IndexedDB.
          managed.webContents.session.flushStorageData()
          await layoutPersistenceQueue.run(() => writeWindowLayout(dataDirectory, removeWindow(windowLayout, id)))
          if (quitting || managed.isDestroyed() || documents.get(id) !== document) {
            await persistWindowLayout()
            return
          }
          await new Promise<void>(resolve => {
            managed.once('closed', () => resolve())
            close()
          })
        })
        return
      }
    } catch (error) {
      logFailure(error)
    } finally {
      if (!managed.isDestroyed()) managed.setEnabled(true)
    }
    if (managed.isDestroyed() || quitting) return
    const { response } = await dialog.showMessageBox(managed, {
      type: 'warning', message: 'Dinkster could not confirm that your drafts are safe.',
      detail: 'Retry recovery or save the changed workflows in this window to the library before closing.',
      buttons: ['Retry', 'Save', 'Cancel'], defaultId: 0, cancelId: 2,
    })
    if (response === 2) return
    save = response === 1
  }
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

async function createManagedWindow(id: string, initialProject?: string, background = false): Promise<BrowserWindow> {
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
  windows.set(id, managed)
  stacking.push(id)
  managed.on('focus', () => {
    const index = stacking.indexOf(id)
    if (index >= 0) stacking.splice(index, 1)
    stacking.unshift(id)
  })
  documents.set(id, { origin: new URL(home.url).origin })
  denyRendererPermissions(managed.webContents.session)
  managed.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  const bindDocument = (address: string): void => {
    const origin = new URL(address).origin
    if (!frontendOrigins.has(origin)) return
    documents.set(id, { origin })
  }
  managed.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
    if (mainFrame) documents.delete(id)
  })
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
    if (background) managed.showInactive()
    else managed.show()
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
  let approved = false
  managed.on('close', (event) => {
    if (quitting || redockingWindows.has(id)) return
    if (windows.size === 1) {
      event.preventDefault()
      if (keepRunning) managed.hide()
      else setImmediate(() => { void serializeLifecycle(shutdown) })
      return
    }
    if (approved || windowContext(id).kind !== 'primary') return
    event.preventDefault()
    if (closingWorkspaces.has(id)) return
    closingWorkspaces.add(id)
    void closeWorkspace(id, managed, () => { approved = true; managed.close() }).catch(logFailure)
      .finally(() => closingWorkspaces.delete(id))
  })
  managed.once('closed', () => {
    const index = stacking.indexOf(id)
    if (index >= 0) stacking.splice(index, 1)
    if (quitting || !windows.has(id)) return
    windows.delete(id)
    documents.delete(id)
    pendingDeepLinks.delete(id)
    windowLayout = removeWindow(windowLayout, id)
    scheduleWindowLayoutWrite()
    queueMicrotask(sendWindowLayout)
  })
  const url = new URL(home.url)
  url.search = queryFor(id)
  if (initialProject) url.searchParams.set('dinksterProject', initialProject)
  try { await managed.loadURL(url.toString()) }
  catch (error) { windows.delete(id); documents.delete(id); managed.destroy(); throw error }
  return managed
}

async function restoreWorkspace(workspace: WorkspaceWindow, background: boolean): Promise<void> {
  try { await createManagedWindow(workspace.id, undefined, background) }
  catch (error) {
    windowLayout = removeWindow(windowLayout, workspace.id)
    if (workspace.projectId) {
      windowLayout = { ...windowLayout, suspended: [...(windowLayout.suspended ?? []), workspace] }
    }
    await persistWindowLayout()
    logFailure(error)
  }
}

async function createWindows(): Promise<void> {
  homeIdentity = await home.start()
  // The preload can request new windows before the primary finishes loading.
  await windowQueue.run(async () => {
    const primary = screen.getPrimaryDisplay().workArea
    windowLayout = await readWindowLayout(dataDirectory, defaultWindowLayout({
      x: primary.x + Math.max(0, Math.floor((primary.width - 1440) / 2)),
      y: primary.y + Math.max(0, Math.floor((primary.height - 900) / 2)),
      width: Math.min(1440, primary.width), height: Math.min(900, primary.height),
    }))
    for (const workspace of windowLayout.workspaces) {
      if (windows.size === 0) { await createManagedWindow(workspace.id); continue }
      await restoreWorkspace(workspace, false)
    }
    const restored = await restoreChildWindows(windowLayout, (child) => createManagedWindow(child.id).then(() => undefined))
    windowLayout = restored.layout
    for (const failure of restored.failures) logFailure(failure.error)
    if (restored.failures.length) await persistWindowLayout()
    windowsReady = true
    sendWindowLayout()
  })
  const initial = deepLinkFromArgv(process.argv)
  if (initial) preReadyLinks.push(initial)
  for (const link of preReadyLinks.splice(0)) await routeDeepLink(link)
  if (homeIdentity.frontend !== appDirectory) {
    void dialog.showMessageBox({ type: 'info', title: 'Using the running Dinkster frontend',
      message: 'Dinkster is already running with a different frontend.',
      detail: 'Desktop is showing the running process\'s frontend, not replacing it with its bundled frontend.' })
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
  const resume = projectId && windowLayout.suspended?.some(window => window.projectId === projectId) &&
    !windowLayout.workspaces.some(window => window.projectId === projectId)
  const workspace: WorkspaceWindow = {
    id: `workspace-${randomUUID()}`,
    bounds: normalizeWindowBounds({ x: base.x + 48, y: base.y + 48, width: base.width, height: base.height }, displayWorkAreas()),
    maximized: false, ...(projectId && !resume ? { projectId } : {}),
  }
  windowLayout = addWorkspaceWindow(windowLayout, workspace)
  try { await persistWindowLayout(); await createManagedWindow(workspace.id, projectId) }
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
    if (!target) target = await openWorkspaceWindow(project, firstWindow()?.getBounds() ?? { x: 80, y: 80, width: 1280, height: 800 })
    const queue = pendingDeepLinks.get(target.id) ?? []
    queue.push(link)
    pendingDeepLinks.set(target.id, queue)
    const managed = windows.get(target.id)
    if (managed && !managed.isDestroyed()) { managed.show(); managed.focus(); managed.webContents.send('desktop:deep-link-pending') }
  }).catch(logFailure)
}

ipcMain.handle('desktop:locale', (event) => { trustedIpc(event); return app.getLocale() })
ipcMain.handle('desktop:info', (event) => { trustedIpc(event); return desktopInfo() })
// Home can cover a still-mounted editor. Bind on editor mount, not on URL changes.
ipcMain.handle('desktop:window-context', (event, projectId: unknown) => {
  trustedIpc(event)
  const id = senderWindowId(event)
  if (projectId === undefined || windowProject(id) === projectId || windowContext(id).kind !== 'primary') return windowContext(id)
  if (!validProjectId(projectId)) throw new Error('invalid project id')
  return windowQueue.run(async () => {
    trustedIpc(event)
    const previous = windowLayout
    windowLayout = setWorkspaceProject(previous, id, projectId)
    const peers = windowLayout.workspaces.slice(previous.workspaces.length)
    try { await persistWindowLayout() }
    catch (error) { windowLayout = previous; throw error }
    for (const peer of peers) await restoreWorkspace(peer, true)
    sendWindowLayout()
    return windowContext(id)
  })
})
ipcMain.handle('desktop:window-layout', (event) => { trustedIpc(event); return publicWindowLayout(senderWindowId(event)) })
ipcMain.handle('desktop:workflow-destination', (event, clientX: unknown, clientY: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  const senderId = senderWindowId(event)
  const project = windowProject(senderId)
  const current = windows.get(senderId)!.getBounds()
  if (clientX === undefined && clientY === undefined) return (await openWorkspaceWindow(project, current)).id
  if (typeof clientX !== 'number' || typeof clientY !== 'number' || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return
  const origin = windows.get(senderId)!.getContentBounds()
  const zoom = event.sender.getZoomFactor()
  const x = origin.x + clientX * zoom
  const y = origin.y + clientY * zoom
  for (const id of stacking) {
    const target = windows.get(id)
    if (!target?.isVisible() || target.isMinimized()) continue
    const bounds = target.getBounds()
    if (x < bounds.x || y < bounds.y || x >= bounds.x + bounds.width || y >= bounds.y + bounds.height) continue
    if (id === senderId || windowProject(id) !== project || windowContext(id).kind !== 'primary' ||
      documents.get(id)?.origin !== documents.get(senderId)?.origin) return
    return windowContext(id).id
  }
  return (await openWorkspaceWindow(project, { ...current, x: Math.round(x) - 48, y: Math.round(y) - 48 })).id
}))
ipcMain.handle('desktop:focus-workspace', (event, id: unknown) => {
  trustedIpc(event)
  const source = senderWindowId(event)
  const owner = windowLayout.workspaces.find(window => window.projectId === windowProject(source) && (window.viewId ?? window.id) === id)
  if (!owner || documents.get(source)?.origin !== documents.get(owner.id)?.origin) return false
  const target = windows.get(owner.id)
  if (!target || closingWorkspaces.has(owner.id) || target.isDestroyed() || target.webContents.isCrashed()) return false
  target.show()
  target.focus()
  return true
})
ipcMain.handle('desktop:open-panel-window', (event, panelId: unknown, returnPlacement: unknown) => windowQueue.run(async () => {
  trustedIpc(event)
  if (!validAssignmentId(panelId) || (returnPlacement !== 'dock' && returnPlacement !== 'rail' && returnPlacement !== 'bottom')) throw new Error('invalid panel window request')
  const senderId = senderWindowId(event)
  const project = windowProject(senderId)
  const workspaceId = windowContext(senderId).id
  const existing = windowLayout.children.find((child) => child.kind === 'panel' && child.panelId === panelId &&
    child.projectId === project && (child.workspaceId ?? 'primary') === workspaceId)
  if (existing) { windows.get(existing.id)?.show(); windows.get(existing.id)?.focus(); return }
  const current = windows.get(senderId)!.getBounds()
  await openChildWindow({ id: `panel-${randomUUID()}`, kind: 'panel', panelId, workspaceId, returnPlacement: returnPlacement as DesktopPanelPlacement,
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
  try {
    const url = new URL(home.url)
    url.search = queryFor(id)
    url.searchParams.set('dinksterProject', next)
    await windows.get(id)?.loadURL(url.toString())
  } catch (error) {
    if (windowLayout.workspaces.some((workspace) => workspace.id === id)) {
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
ipcMain.handle('desktop:check-for-updates', async (event) => { trustedIpc(event); await sendInfo(); return shellUpdater.manualStatus() })
ipcMain.handle('desktop:install-update', (event) => { trustedIpc(event); return shellUpdater.manualStatus() })
ipcMain.handle('desktop:wsl-status', (event) => { trustedIpc(event); return wslHost.status() })
ipcMain.handle('desktop:wsl-prepare', (event) => serializeLifecycle(async () => { trustedIpc(event); return wslHost.startPrepare(senderWindowId(event)) }))
// Settle queued starts and the native picker before confirming that no job exists.
ipcMain.handle('desktop:wsl-active-job', (event) => serializeLifecycle(async () => {
  trustedIpc(event)
  return wslHost.activeJob(senderWindowId(event))
}))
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
ipcMain.handle('desktop:wsl-project-root', async (event, id: unknown) => {
  trustedIpc(event)
  if (!validProjectId(id)) throw new Error('Invalid WSL project id')
  const status = await wslHost.status()
  if (!status.ready) throw new Error(status.detail)
  await wslHost.configureHome()
  return wslHost.projectRoot(id)
})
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
app.on('before-quit', (event) => {
  lifecycleDiagnostic('before-quit')
  if (quitting) return
  event.preventDefault()
  setImmediate(() => { void serializeLifecycle(shutdown) })
})
if (process.defaultApp) {
  if (process.argv.length >= 2 && process.argv[1]) app.setAsDefaultProtocolClient('dinkster', process.execPath, [resolve(process.argv[1])])
} else app.setAsDefaultProtocolClient('dinkster')
const primaryInstance = app.requestSingleInstanceLock({ services })
lifecycleDiagnostic('instance-lock', { primaryInstance, services })
if (!primaryInstance) app.quit()
app.on('second-instance', (_event, argv, _directory, additionalData) => {
  const incoming = (additionalData as { services?: unknown } | undefined)?.services
  if (incoming !== services) { dialog.showErrorBox('Hosted services do not match', `The running Desktop uses ${services} services. Close it before launching with different services.`); return }
  const link = deepLinkFromArgv(argv)
  if (link) { void routeDeepLink(link); return }
  const primary = firstWindow()
  if (primary) { primary.show(); primary.focus() }
})
app.on('open-url', (event, url) => { event.preventDefault(); const link = parseDeepLink(url); if (link) void routeDeepLink(link) })
app.on('activate', () => { const primary = firstWindow(); if (primary) { primary.show(); primary.focus() } })
if (primaryInstance) app.whenReady().then(async () => {
  lifecycleDiagnostic('startup-ready')
  lifecycleLease = await acquireLifecycleLease(dataDirectory)
  await shellLog.append(JSON.stringify({ event: 'desktop-startup', version: app.getVersion(), pid: process.pid }))
  const shellUpdate = process.platform === 'darwin' ? undefined : await shellUpdater.start()
  if (shellUpdate?.state === 'installing') return
  nativeTheme.on('updated', () => { for (const managed of windows.values()) managed.setBackgroundColor(windowBackground()) })
  credentialStore = await CredentialStore.open(join(dataDirectory, 'credentials.json'), desktopCredentialCipher())
  applyCredentialHeaders()
  lifecycleDiagnostic('windows-loading')
  await createWindows()
  lifecycleDiagnostic('windows-loaded')
  tray = new Tray(trayIcon())
  tray.setToolTip(desktopTitle(services))
  const navigation: Electron.MenuItemConstructorOptions[] = [
    { id: 'desktop-projects', label: 'Projects', click: () => {
      const primary = windowLayout.workspaces.find(workspace => {
        const url = windows.get(workspace.id)?.webContents.getURL()
        return url && !new URL(url).searchParams.has('dinksterProject')
      })
      const projects = primary && windows.get(primary.id)
      if (projects) { projects.show(); projects.focus() }
      else void windowQueue.run(() => openWorkspaceWindow(undefined, firstWindow()?.getBounds() ?? { x: 80, y: 80, width: 1280, height: 800 })).catch(logFailure)
    } },
    { label: 'Keep running when the window closes', type: 'checkbox', checked: keepRunning, click: (item) => { keepRunning = item.checked } },
    { label: 'About Dinkster Desktop', click: () => { void showAbout(services) } },
    { type: 'separator' },
    { label: 'Quit', click: () => { void serializeLifecycle(shutdown) } },
  ]
  tray.setContextMenu(Menu.buildFromTemplate(navigation))
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: desktopTitle(services), submenu: navigation }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]))
  tray.on('double-click', () => { const primary = firstWindow(); if (primary) { primary.show(); primary.focus() } })
}).catch((error: unknown) => {
  lifecycleDiagnostic('startup-failed')
  logFailure(error)
  app.quit()
})

app.on('window-all-closed', () => {
  lifecycleDiagnostic('window-all-closed')
  if (!keepRunning) void serializeLifecycle(shutdown)
})
