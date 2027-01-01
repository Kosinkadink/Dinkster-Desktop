import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  DesktopBridge,
  DesktopConnectionCredentials,
  DesktopDeepLink,
  DesktopDroppedFileResult,
  DesktopFileCapabilities,
  DesktopFileImportProgress,
  DesktopFileImportResult,
  DesktopInfo,
  DesktopUpdateRestartRequest,
  DesktopWindowContext,
  DesktopWindowLayout,
} from './types.js'

function remoteList(channel: string) {
  // Compare polls with the editor's last read, not a separate successful poll.
  let observed: string | undefined
  let generation = 0
  const list = async () => {
    const request = ++generation
    try {
      const result = await ipcRenderer.invoke(channel)
      if (request === generation) observed = JSON.stringify(result)
      return result
    } catch (error) {
      if (request === generation) observed = ''
      throw error
    }
  }
  const watch = (listener: () => void) => {
    let stopped = false
    const check = async (): Promise<void> => {
      const request = generation
      const current = await ipcRenderer.invoke(channel).then(value => JSON.stringify(value), () => '')
      if (stopped) return
      timer = setTimeout(check, 15000)
      if (request === generation && observed !== current) listener()
    }
    let timer = setTimeout(check, 15000)
    const invalidate = () => listener()
    ipcRenderer.on('desktop:remote-homes-changed', invalidate)
    return () => {
      stopped = true
      clearTimeout(timer)
      ipcRenderer.removeListener('desktop:remote-homes-changed', invalidate)
    }
  }
  return { list, watch }
}

const destinations = remoteList('desktop:remote-destinations')
const homes = remoteList('desktop:remote-homes')

const bridge: DesktopBridge = {
  openAccountSignIn: (...args: unknown[]) => ipcRenderer.invoke('desktop:account-sign-in', ...args),
  remoteRuns: {
    listDestinations: destinations.list,
    submit: (input) => ipcRenderer.invoke('desktop:remote-submit', input),
    lookup: (input) => ipcRenderer.invoke('desktop:remote-lookup', input),
    onChanged: destinations.watch,
  },
  remoteProjects: {
    listHomes: homes.list,
    inspectWorkflow: (input) => ipcRenderer.invoke('desktop:remote-inspection', input),
    checkInspection: (input) => ipcRenderer.invoke('desktop:check-inspection', input),
    onInspectionInterrupted: (listener) => {
      const interrupt = () => listener()
      ipcRenderer.on('desktop:inspection-interrupted', interrupt)
      return () => { ipcRenderer.removeListener('desktop:inspection-interrupted', interrupt) }
    },
    listProjects: (input) => ipcRenderer.invoke('desktop:remote-projects', input),
    openOriginal: (input) => ipcRenderer.invoke('desktop:remote-original', input),
    onHomesChanged: homes.watch,
  },
  wslStatus: () => ipcRenderer.invoke('desktop:wsl-status'),
  prepareWsl: () => ipcRenderer.invoke('desktop:wsl-prepare'),
  wslProjectRoot: (id) => ipcRenderer.invoke('desktop:wsl-project-root', id),
  copyWslModels: () => ipcRenderer.invoke('desktop:wsl-copy-models'),
  activeWslJob: () => ipcRenderer.invoke('desktop:wsl-active-job'),
  wslJob: (id) => ipcRenderer.invoke('desktop:wsl-job', id),
  cancelWslJob: (id) => ipcRenderer.invoke('desktop:wsl-cancel-job', id),
  saveFile: (bytes, suggestedName) => ipcRenderer.invoke('desktop:save-file', bytes, suggestedName),
  locale: () => ipcRenderer.invoke('desktop:locale') as Promise<string>,
  info: () => ipcRenderer.invoke('desktop:info') as Promise<DesktopInfo>,
  checkForUpdates: () => ipcRenderer.invoke('desktop:check-for-updates') as Promise<void>,
  downloadUpdate: (offerSha256) => ipcRenderer.invoke('desktop:download-update', offerSha256) as Promise<void>,
  installUpdate: () => ipcRenderer.invoke('desktop:install-update') as Promise<void>,
  setAutomaticChecks: (enabled) => ipcRenderer.invoke('desktop:set-automatic-checks', enabled),
  setAutomaticDownload: (enabled) => ipcRenderer.invoke('desktop:set-automatic-download', enabled),
  setAutomaticInstall: (enabled) => ipcRenderer.invoke('desktop:set-automatic-install', enabled),
  checkForToolsUpdates: () => ipcRenderer.invoke('desktop:check-tools'),
  downloadAndRestartToolsUpdate: (offerSha256) => ipcRenderer.invoke('desktop:download-and-restart-tools', offerSha256),
  reportUpdateHealth: (report) => ipcRenderer.invoke('desktop:report-update-health', report) as Promise<void>,
  replyUpdateRestart: (reply) => ipcRenderer.invoke('desktop:update-restart-reply', reply) as Promise<void>,
  onUpdateRestart: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, request: DesktopUpdateRestartRequest) => listener(request)
    ipcRenderer.on('desktop:update-restart', receive)
    return () => ipcRenderer.removeListener('desktop:update-restart', receive)
  },
  fileCapabilities: (backendUrl) => ipcRenderer.invoke('desktop:file-capabilities', backendUrl) as Promise<DesktopFileCapabilities>,
  chooseDirectory: (backendUrl) => ipcRenderer.invoke('desktop:choose-directory', backendUrl) as Promise<string | undefined>,
  revealFile: (backendUrl, asset, location) => ipcRenderer.invoke('desktop:reveal-file', backendUrl, asset, location) as Promise<{ mode: 'selected' | 'folder' }>,
  revealModelLocation: (backendUrl, location) => ipcRenderer.invoke('desktop:reveal-model-location', backendUrl, location) as Promise<void>,
  resolveDroppedFile: async (backendUrl, file) => {
    let path: string
    try { path = webUtils.getPathForFile(file) }
    catch { throw new Error('Native file resolution requires a File') }
    if (!path) return { status: 'refused', reason: 'not-native-file' }
    return ipcRenderer.invoke('desktop:resolve-dropped-file', backendUrl, path) as Promise<DesktopDroppedFileResult>
  },
  importFile: async (backendUrl, file, destination, transfer) => {
    let path: string
    try { path = webUtils.getPathForFile(file) }
    catch { throw new Error('Native file import requires a File') }
    if (!path) return { status: 'refused', reason: 'not-native-file' }
    if (!transfer) return ipcRenderer.invoke('desktop:import-file', backendUrl, path, destination) as Promise<DesktopFileImportResult>
    const receive = (_event: Electron.IpcRendererEvent, id: string, progress: DesktopFileImportProgress) => {
      if (id === transfer.id) transfer.onProgress(progress)
    }
    ipcRenderer.on('desktop:import-file-progress', receive)
    try {
      return await ipcRenderer.invoke('desktop:import-file', backendUrl, path, destination, transfer.id) as DesktopFileImportResult
    } finally {
      ipcRenderer.removeListener('desktop:import-file-progress', receive)
    }
  },
  cancelFileImport: (id) => ipcRenderer.invoke('desktop:cancel-file-import', id) as Promise<void>,
  windowContext: () => ipcRenderer.invoke('desktop:window-context') as Promise<DesktopWindowContext>,
  windowLayout: () => ipcRenderer.invoke('desktop:window-layout') as Promise<DesktopWindowLayout>,
  openWorkflowWindow: (workflowId, x, y) => ipcRenderer.invoke('desktop:open-workflow-window', workflowId, x, y) as Promise<void>,
  openPanelWindow: (panelId, returnPlacement) => ipcRenderer.invoke('desktop:open-panel-window', panelId, returnPlacement) as Promise<void>,
  redockWindow: () => ipcRenderer.invoke('desktop:redock-window') as Promise<void>,
  switchProject: (projectId) => ipcRenderer.invoke('desktop:switch-project', projectId) as Promise<void>,
  openProjectWindow: (projectId) => ipcRenderer.invoke('desktop:open-project-window', projectId) as Promise<void>,
  openConnectedOriginal: async (selection) => {
    if (!navigator.userActivation.isActive) throw new Error('Select a connected project first')
    await ipcRenderer.invoke('desktop:open-connected-original', selection)
  },
  setConnectionCredential: (profileId, url, secret) => ipcRenderer.invoke('desktop:set-connection-credential', profileId, url, secret) as Promise<void>,
  retireConnectionProfile: (profileId) => ipcRenderer.invoke('desktop:retire-connection-profile', profileId) as Promise<void>,
  connectionCredentials: () => ipcRenderer.invoke('desktop:connection-credentials') as Promise<DesktopConnectionCredentials>,
  takeDeepLinks: () => ipcRenderer.invoke('desktop:take-deep-links') as Promise<readonly DesktopDeepLink[]>,
  onInfo: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, info: DesktopInfo) => listener(info)
    ipcRenderer.on('desktop:info-changed', receive)
    return () => ipcRenderer.removeListener('desktop:info-changed', receive)
  },
  onWindowLayout: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, layout: DesktopWindowLayout) => listener(layout)
    ipcRenderer.on('desktop:window-layout-changed', receive)
    return () => ipcRenderer.removeListener('desktop:window-layout-changed', receive)
  },
  onDeepLinkPending: (listener) => {
    const receive = () => listener()
    ipcRenderer.on('desktop:deep-link-pending', receive)
    return () => ipcRenderer.removeListener('desktop:deep-link-pending', receive)
  },
}

const setup = process.argv.includes('--dinkster-home-setup')
contextBridge.exposeInMainWorld('dinksterDesktop', setup ? {
  openHomeSetup: () => ipcRenderer.invoke('desktop:open-home-setup'),
  signInHomeSetup: () => ipcRenderer.invoke('desktop:sign-in-home-setup'),
} satisfies Pick<DesktopBridge, 'openHomeSetup' | 'signInHomeSetup'> : bridge)
