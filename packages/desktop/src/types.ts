import type { WslJob, WslStatus } from './wsl.js'
import type { ShellUpdateStatus } from './shell-updater.js'

export interface DesktopInfo {
  readonly appVersion: string
  readonly storageBytes: number
  readonly automaticInstall: boolean
  readonly automaticChecks: boolean
  readonly automaticDownload: boolean
  readonly tools: {
    readonly ownership: 'owned' | 'external'
    readonly runningVersion: string
    readonly state: 'idle' | 'checking' | 'available' | 'bundled' | 'downloading' | 'ready' | 'current' | 'installing' | 'blocked' | 'failed' | 'adopted'
    readonly version?: string
    readonly detail?: string
    readonly totalBytes?: number
    readonly offerSha256?: string
    readonly checkedAt?: string
    readonly lastCheckError?: string
    readonly restartBlockedReason?: string
    readonly lastRestartError?: string
  }
  readonly update: ShellUpdateStatus
}

export interface DesktopUpdateRestartRequest {
  readonly protocol: 1
  readonly attempt: string
  readonly phase: 'prepare' | 'confirm' | 'save' | 'commit' | 'abort'
  readonly offerSha256: string
  readonly version: string
  readonly deadline: string
}

export interface DesktopUpdateHealthReport {
  readonly protocol: 1
  readonly attempt: string
  readonly projectId: string
}

export interface DesktopUpdateRestartReply {
  readonly protocol: 1
  readonly attempt: string
  readonly phase: 'prepare' | 'confirm' | 'save' | 'commit'
  readonly documentRevision: string
  readonly result: 'ready' | 'dirty' | 'blocked' | 'saved' | 'save-all' | 'later'
  readonly reason?: string
}

export type DesktopPanelPlacement = 'dock' | 'rail' | 'bottom'

export type DesktopWindowContext =
  | { readonly id: string; readonly kind: 'primary' }
  | { readonly id: string; readonly kind: 'workflow'; readonly workflowId: string }
  | {
      readonly id: string
      readonly kind: 'panel'
      readonly panelId: string
      readonly returnPlacement: DesktopPanelPlacement
    }

export interface DesktopWindowLayout {
  readonly windows: readonly DesktopWindowContext[]
}

/**
 * A validated dinkster:// request: identifiers only, never credentials. The
 * project id is 'default' or a project registry id; the backend URL, when
 * present, names the connection that owns the workflow record.
 */
export interface DesktopDeepLink {
  readonly projectId: string
  readonly workflowId: string
  readonly backendUrl?: string
}

export interface DesktopConnectionCredentials {
  /** Whether OS-keychain-backed encryption is available for storing secrets. */
  readonly custody: boolean
  /** Profile ids that have a stored credential. */
  readonly profiles: readonly string[]
}

export interface DesktopFileCapabilities {
  readonly nativeFolderChoice: boolean
  readonly reveal: boolean
  readonly resolvePath?: boolean
  readonly importFile?: boolean
  readonly importProgress?: boolean
}

export interface DesktopAssetIdentity {
  readonly digest: string
  readonly scope: string
  readonly project: string
}

export interface DesktopFileAsset {
  readonly digest: string
  readonly name: string
  readonly size: number
  readonly mediaType: string
  readonly virtualPath: string
}

export interface DesktopFileImport {
  readonly name: string
  readonly mediaType: string
  readonly kind?: string
  readonly mount?: string
  readonly folder?: string
}

export interface DesktopFileImportProgress {
  readonly phase: 'copying' | 'publishing'
  readonly received: number
  readonly total: number | null
}

export type DesktopAssetLocation =
  | { readonly storage: 'vault' }
  | { readonly storage: 'mount'; readonly virtualPath: string }

export type DesktopDroppedFileResult =
  | { readonly status: 'resolved'; readonly asset: DesktopFileAsset }
  | { readonly status: 'refused'; readonly reason: 'not-resolvable' | 'not-native-file' | 'unsupported-backend' }

export type DesktopFileImportResult =
  | { readonly status: 'imported'; readonly asset: DesktopFileAsset }
  | { readonly status: 'refused'; readonly reason: 'not-native-file' | 'unsupported-backend' }

export type DesktopSaveResult =
  | { readonly status: 'saved'; readonly name: string }
  | { readonly status: 'closed' }

export interface RemoteProjects {
  listHomes(): Promise<{ homes: { handle: string; label: string; installationLabel?: string; inspectionProject?: string; state: 'ready' | 'offline' | 'revoked' }[] }>
  checkInspection(input: { handle: string }): Promise<boolean>
  onInspectionInterrupted(listener: () => void): () => void
  inspectWorkflow(input: { handle: string }): Promise<{ nodes: { label: string; x: number; y: number }[]; links: { from: number; to: number }[] }>
  listProjects(input: { handle: string; cursor?: string }): Promise<{ items: { id: string; uid: string; name: string }[]; cursor: string | null }>
  openOriginal(input: { handle: string; id: string; uid: string }): Promise<{ status: 'unavailable' }>
  onHomesChanged(listener: () => void): () => void
}

interface RunKey {
  handle: string
  id: string
  uid: string
  clientId: string
  jobId: string
}

interface RunReceipt {
  clientId: string
  jobId: string
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'refused' | 'unknown'
}

export interface RemoteRuns {
  listDestinations(): Promise<{ items: { handle: string; homeLabel: string; installationLabel: string; id: string; uid: string; name: string; saved?: { name: string; owner: string; record: string; revision: number } }[] }>
  submit(input: RunKey & ({ graph: object; targets: readonly string[] } | { graph?: never; targets?: never })): Promise<RunReceipt>
  lookup(input: RunKey): Promise<RunReceipt & { outputs?: Record<string, Record<string, string | number | boolean | null>> }>
  onChanged(listener: () => void): () => void
}

export interface DesktopBridge {
  openAccountSignIn(): Promise<void>
  readonly remoteRuns: RemoteRuns
  readonly remoteProjects: RemoteProjects
  openHomeSetup?(): Promise<void>
  signInHomeSetup?(): Promise<void>
  wslStatus(): Promise<WslStatus>
  prepareWsl(): Promise<WslJob>
  wslProjectRoot(id: string): Promise<string>
  copyWslModels(): Promise<WslJob | undefined>
  activeWslJob(): Promise<WslJob | undefined>
  wslJob(id: string): Promise<WslJob>
  cancelWslJob(id: string): Promise<WslJob>
  saveFile(bytes: Uint8Array, suggestedName: string): Promise<DesktopSaveResult>
  locale(): Promise<string>
  info(): Promise<DesktopInfo>
  checkForUpdates(): Promise<void>
  downloadUpdate(offerSha256: string): Promise<void>
  installUpdate(): Promise<void>
  setAutomaticChecks(enabled: boolean): Promise<void>
  setAutomaticDownload(enabled: boolean): Promise<void>
  setAutomaticInstall(enabled: boolean): Promise<void>
  checkForToolsUpdates(): Promise<void>
  downloadAndRestartToolsUpdate(offerSha256: string): Promise<void>
  fileCapabilities(backendUrl: string): Promise<DesktopFileCapabilities>
  chooseDirectory(backendUrl: string): Promise<string | undefined>
  revealFile(backendUrl: string, asset: DesktopAssetIdentity, location?: DesktopAssetLocation): Promise<{ mode: 'selected' | 'folder' }>
  revealModelLocation(backendUrl: string, location: string): Promise<void>
  resolveDroppedFile(backendUrl: string, file: File): Promise<DesktopDroppedFileResult>
  importFile(backendUrl: string, file: File, destination: DesktopFileImport, transfer?: { id: string; onProgress(progress: DesktopFileImportProgress): void }): Promise<DesktopFileImportResult>
  cancelFileImport(id: string): Promise<void>
  windowContext(): Promise<DesktopWindowContext>
  windowLayout(): Promise<DesktopWindowLayout>
  openWorkflowWindow(workflowId: string, x?: number, y?: number): Promise<void>
  openPanelWindow(panelId: string, returnPlacement: DesktopPanelPlacement): Promise<void>
  redockWindow(): Promise<void>
  switchProject(projectId: string): Promise<void>
  openProjectWindow(projectId: string): Promise<void>
  openConnectedOriginal(selection: { origin: string; homeId: string; projectId: string; uid: string }): Promise<void>
  setConnectionCredential(profileId: string, url: string | undefined, secret: string | null): Promise<void>
  /**
   * Clear a deleted profile's credential and permanently refuse later sets
   * for its id, so an in-flight save from another window cannot recreate an
   * unmanageable credential. Removal only; token clearing uses
   * setConnectionCredential with a null secret.
   */
  retireConnectionProfile(profileId: string): Promise<void>
  connectionCredentials(): Promise<DesktopConnectionCredentials>
  takeDeepLinks(): Promise<readonly DesktopDeepLink[]>
  onInfo(listener: (info: DesktopInfo) => void): () => void
  reportUpdateHealth(report: DesktopUpdateHealthReport): Promise<void>
  onUpdateRestart(listener: (request: DesktopUpdateRestartRequest) => void): () => void
  replyUpdateRestart(reply: DesktopUpdateRestartReply): Promise<void>
  onWindowLayout(listener: (layout: DesktopWindowLayout) => void): () => void
  onDeepLinkPending(listener: () => void): () => void
}
