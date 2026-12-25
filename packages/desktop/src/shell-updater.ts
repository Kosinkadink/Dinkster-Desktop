import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { gt, valid } from 'semver'
import { writeFileAtomic } from './atomic-file.js'
import { configureUpdateFeed, type UpdateFeedTarget } from './update-feed.js'
import { verifyMacApp } from './mac-update.js'

export interface ShellUpdaterTarget extends UpdateFeedTarget {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableWebInstaller: boolean
  disableDifferentialDownload: boolean
  checkForUpdates(): Promise<{ readonly isUpdateAvailable: boolean; readonly updateInfo?: { readonly version: string } } | null>
  downloadUpdate(): Promise<readonly string[]>
}

export interface ShellUpdateStatus {
  readonly state: 'idle' | 'checking' | 'available' | 'ready' | 'current' | 'installing' | 'failed'
  readonly detail: string
}

export interface ShellUpdaterOptions {
  readonly target: ShellUpdaterTarget
  readonly dataDirectory: string
  readonly currentVersion: string
  readonly updateFeed: string | undefined
  readonly packaged: boolean
  readonly installedMacApp?: string
  readonly diagnostic?: (message: string) => void
  readonly onStatus?: (status: ShellUpdateStatus) => void
}

export class ShellUpdater {
  private statusValue: ShellUpdateStatus = { state: 'idle', detail: 'Updates have not been checked' }
  private startPromise: Promise<ShellUpdateStatus> | undefined
  private checkPromise: Promise<ShellUpdateStatus> | undefined

  constructor(private readonly options: ShellUpdaterOptions) {
    options.target.autoDownload = false
    options.target.autoInstallOnAppQuit = false
    options.target.disableWebInstaller = true
    options.target.disableDifferentialDownload = true
  }

  get status(): ShellUpdateStatus {
    return this.statusValue
  }

  start(): Promise<ShellUpdateStatus> {
    this.startPromise ??= this.startOnce()
    return this.startPromise
  }

  /** Reconcile local state only. Discovery never delays opening Home. */
  private async startOnce(): Promise<ShellUpdateStatus> {
    if (!this.options.packaged) return this.setStatus('current', 'Update checks are available in installed builds')
    try {
      const marker = JSON.parse(await readFile(join(this.options.dataDirectory, 'updates', 'shell-attempts.json'), 'utf8')) as unknown
      if (!marker || typeof marker !== 'object') throw new Error('Invalid update state')
      // The old marker identifies a version, not a verified local installer.
      // Preserve it for repair; never use it to authorize another handoff.
      return this.setStatus('failed', 'A previous update needs review. Dinkster opened without installing it.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.status
      return this.setStatus('failed', 'Update recovery state could not be read. Dinkster opened without installing an update.')
    }
  }

  check(): Promise<ShellUpdateStatus> {
    if (this.checkPromise) return this.checkPromise
    this.checkPromise = this.checkOnce().finally(() => { this.checkPromise = undefined })
    return this.checkPromise
  }

  private async checkOnce(): Promise<ShellUpdateStatus> {
    await this.start()
    if (!this.options.packaged) return this.status
    this.setStatus('checking', 'Checking for a Dinkster update')
    if (this.options.installedMacApp) {
      try { await verifyMacApp(this.options.installedMacApp, this.options.currentVersion) }
      catch {
        return this.setStatus('failed', 'Mac updates require a verified Developer ID app with a stapled notarization ticket. Use a trusted installer to repair this app.')
      }
    }
    try {
      await configureUpdateFeed(this.options.target, this.options.updateFeed, this.options.currentVersion, this.options.diagnostic)
      const result = await this.options.target.checkForUpdates()
      const version = result?.updateInfo?.version
      if (!result?.isUpdateAvailable) return this.setStatus('current', 'Dinkster is up to date')
      if (!version || !valid(version) || !gt(version, this.options.currentVersion)
        || !/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(version)
        || /-rc\.\d+$/.test(version) !== /-rc\.\d+$/.test(this.options.currentVersion)) {
        return this.setStatus('failed', 'The update does not belong to this app channel or is not newer')
      }
      this.setStatus('available', `Downloading Dinkster ${version}`)
      const installers = await this.options.target.downloadUpdate()
      if (installers.length !== 1) throw new Error('Expected one complete installer')
      const installer = installers[0]!
      const directory = join(this.options.dataDirectory, 'updates', 'downloads', version)
      await mkdir(directory, { recursive: true })
      await copyFile(installer, join(directory, basename(installer)))
      await writeFileAtomic(join(directory, 'download.json'), `${JSON.stringify({ version, installer: basename(installer) })}\n`)
      // Feed checksums and an updater event are not independent release trust.
      // Only a signed offer and offline platform validation may create a queue.
      return this.setStatus('available', `Dinkster ${version} was downloaded. Release verification is required before installation.`)
    } catch {
      return this.setStatus('failed', 'Unable to check or download a Dinkster update. Retry when connected.')
    }
  }

  install(): ShellUpdateStatus {
    return this.setStatus('failed', 'No independently verified update is queued. Dinkster will keep running.')
  }

  private setStatus(state: ShellUpdateStatus['state'], detail: string): ShellUpdateStatus {
    this.statusValue = { state, detail }
    this.options.onStatus?.(this.statusValue)
    return this.status
  }
}
