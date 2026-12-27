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

const bridge: DesktopBridge = {
  remoteRuns: {
    listDestinations: () => ipcRenderer.invoke('desktop:remote-destinations'),
    submit: (input) => ipcRenderer.invoke('desktop:remote-submit', input),
    lookup: (input) => ipcRenderer.invoke('desktop:remote-lookup', input),
    onChanged: (listener) => bridge.remoteProjects.onHomesChanged(listener),
  },
  remoteProjects: {
    listHomes: () => ipcRenderer.invoke('desktop:remote-homes'),
    inspectWorkflow: (input) => ipcRenderer.invoke('desktop:remote-inspection', input),
    checkInspection: (input) => ipcRenderer.invoke('desktop:check-inspection', input),
    onInspectionInterrupted: (listener) => {
      const interrupt = () => listener()
      ipcRenderer.on('desktop:inspection-interrupted', interrupt)
      return () => { ipcRenderer.removeListener('desktop:inspection-interrupted', interrupt) }
    },
    listProjects: (input) => ipcRenderer.invoke('desktop:remote-projects', input),
    openOriginal: (input) => ipcRenderer.invoke('desktop:remote-original', input),
    onHomesChanged: (listener) => {
      let previous: string | undefined
      let stopped = false
      let timer: ReturnType<typeof setTimeout>
      const check = async (): Promise<void> => {
        const current = await bridge.remoteProjects.listHomes().then(value => JSON.stringify(value), () => '')
        if (stopped) return
        const changed = previous !== undefined && previous !== current
        previous = current
        timer = setTimeout(check, 15000)
        if (changed) listener()
      }
      // Retain the baseline so a second change before the next poll is not lost.
      const invalidate = () => listener()
      ipcRenderer.on('desktop:remote-homes-changed', invalidate)
      void check()
      return () => {
        stopped = true
        clearTimeout(timer)
        ipcRenderer.removeListener('desktop:remote-homes-changed', invalidate)
      }
    },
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
  installUpdate: () => ipcRenderer.invoke('desktop:install-update') as Promise<void>,
  setAutomaticInstall: (enabled) => ipcRenderer.invoke('desktop:set-automatic-install', enabled),
  checkForToolsUpdates: () => ipcRenderer.invoke('desktop:check-tools'),
  installToolsUpdate: () => ipcRenderer.invoke('desktop:install-tools'),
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

contextBridge.exposeInMainWorld('dinksterDesktop', bridge)
