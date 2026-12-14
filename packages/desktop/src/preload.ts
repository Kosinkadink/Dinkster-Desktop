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
  DesktopRemoteWorker,
  DesktopRemoteWorkerFileChoice,
  DesktopSystemCheck,
  DesktopWindowContext,
  DesktopWindowLayout,
} from './types.js'

const bridge: DesktopBridge = {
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
  systemCheck: () => ipcRenderer.invoke('desktop:system-check') as Promise<DesktopSystemCheck>,
  clearCache: () => ipcRenderer.invoke('desktop:clear-cache') as Promise<void>,
  exportSupportReport: () => ipcRenderer.invoke('desktop:export-support-report') as Promise<string | undefined>,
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
  remoteWorkers: () => ipcRenderer.invoke('desktop:remote-workers') as Promise<readonly DesktopRemoteWorker[]>,
  saveRemoteWorker: (worker) => ipcRenderer.invoke('desktop:save-remote-worker', worker) as Promise<void>,
  removeRemoteWorker: (name) => ipcRenderer.invoke('desktop:remove-remote-worker', name) as Promise<void>,
  chooseRemoteWorkerFile: (kind) => ipcRenderer.invoke('desktop:choose-remote-worker-file', kind) as Promise<DesktopRemoteWorkerFileChoice | undefined>,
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
