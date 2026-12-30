import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { configureUpdateFeed, type UpdateFeedTarget } from './update-feed.js'
import { verifyMacApp } from './mac-update.js'
import { DESKTOP_OFFER_KEYS, desktopOfferDigest, type DesktopOfferPolicy } from './desktop-offer.js'
import { DesktopUpdateStore, type LocalDesktopUpdate } from './desktop-update-store.js'
import { download } from './io.js'
import { verifyPlatformUpdate } from './platform-update.js'

export interface ShellUpdaterTarget extends UpdateFeedTarget {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableWebInstaller: boolean
  disableDifferentialDownload: boolean
}

export interface ShellUpdateStatus {
  readonly state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'current' | 'installing' | 'blocked' | 'failed' | 'health-required'
  readonly detail: string
  readonly version?: string
  readonly releaseNotes?: string
  readonly downloadedBytes?: number
  readonly totalBytes?: number
  readonly healthAttempt?: string
  readonly offerSha256?: string
  readonly toolsManifestSha256?: string
  readonly checkedAt?: string
  readonly lastCheckError?: string
}

export interface ShellUpdaterOptions {
  readonly target: ShellUpdaterTarget
  readonly dataDirectory: string
  readonly currentVersion: string
  readonly updateFeed: string | undefined
  readonly packaged: boolean
  readonly installedMacApp?: string
  readonly installedExecutable: string
  readonly installedCommit?: string
  readonly offerPolicy?: DesktopOfferPolicy
  readonly diagnostic?: (message: string) => void
  readonly onStatus?: (status: ShellUpdateStatus) => void
}

type ShellInstallAction = (update: LocalDesktopUpdate, recordHandoff: () => Promise<void>) => Promise<void>

export class ShellUpdater {
  private statusValue: ShellUpdateStatus = { state: 'idle', detail: 'Updates have not been checked' }
  private startPromise: Promise<ShellUpdateStatus> | undefined
  private checkPromise: Promise<ShellUpdateStatus> | undefined
  private installing = false
  private awaitingHealth = false
  private automaticInstallValue = false
  private automaticChecksValue = true
  private automaticDownloadValue = true
  private toolsManifestValue: string | undefined
  private startupDigest: string | undefined
  private startupAttempted = false
  private readonly policy: DesktopOfferPolicy
  private readonly store: DesktopUpdateStore

  constructor(private readonly options: ShellUpdaterOptions) {
    options.target.autoDownload = false
    options.target.autoInstallOnAppQuit = false
    options.target.disableWebInstaller = true
    options.target.disableDifferentialDownload = true
    this.policy = options.offerPolicy ?? {
      keys: DESKTOP_OFFER_KEYS, currentVersion: options.currentVersion,
      platform: ({ win32: 'windows', darwin: 'macos', linux: 'linux' } as const)[process.platform as 'win32' | 'darwin' | 'linux'],
      arch: process.arch as 'x64' | 'arm64',
    }
    this.store = new DesktopUpdateStore({ dataDirectory: options.dataDirectory, policy: this.policy,
      verifyPlatform: (update) => verifyPlatformUpdate(update, { executable: options.installedExecutable, version: options.currentVersion,
        ...(options.installedMacApp ? { macApp: options.installedMacApp } : {}) }) })
  }

  get status(): ShellUpdateStatus {
    return this.statusValue
  }

  get automaticInstall(): boolean {
    return this.automaticInstallValue
  }

  get automaticChecks(): boolean { return this.automaticChecksValue }
  get automaticDownload(): boolean { return this.automaticDownloadValue }
  get toolsManifestSha256(): string | undefined { return this.toolsManifestValue }

  async setAutomaticChecks(enabled: boolean): Promise<void> {
    await this.start()
    await this.store.setPreference('automaticChecks', enabled)
    this.automaticChecksValue = enabled
    this.options.onStatus?.(this.status)
  }

  async setAutomaticDownload(enabled: boolean): Promise<void> {
    await this.start()
    await this.store.setPreference('automaticDownload', enabled)
    this.automaticDownloadValue = enabled
    this.options.onStatus?.(this.status)
  }

  async setAutomaticInstall(enabled: boolean): Promise<void> {
    await this.start()
    await this.store.setAutomaticInstall(enabled)
    this.automaticInstallValue = enabled
    this.options.onStatus?.(this.status)
  }

  start(): Promise<ShellUpdateStatus> {
    this.startPromise ??= this.startOnce()
    return this.startPromise
  }

  /** Reconcile local state only. Discovery never delays opening Home. */
  private async startOnce(): Promise<ShellUpdateStatus> {
    try {
      const preferences = await this.store.getPreferences()
      this.automaticInstallValue = preferences.automaticInstall
      this.automaticChecksValue = preferences.automaticChecks
      this.automaticDownloadValue = preferences.automaticDownload
    } catch {
      this.automaticChecksValue = this.automaticDownloadValue = false
      return this.setStatus('failed', 'Desktop update preferences could not be read. Automatic updates are disabled.')
    }
    if (!this.options.packaged) return this.setStatus('current', 'Update checks are available in installed builds')
    try {
      const marker = JSON.parse(await readFile(join(this.options.dataDirectory, 'updates', 'shell-attempts.json'), 'utf8')) as unknown
      if (!marker || typeof marker !== 'object') throw new Error('Invalid update state')
      // The old marker identifies a version, not a verified local installer.
      // Preserve it for repair; never use it to authorize another handoff.
      return this.setStatus('failed', 'A previous update needs review. Dinkster opened without installing it.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        // Reconciliation checks signatures and bytes without platform trust
        // calls that may contact authorities. Handoff rechecks native trust.
        const recovery = await this.store.reconcile()
        if (recovery.state === 'recovery') return this.setStatus('failed', recovery.detail)
        if (recovery.state === 'ready') {
          if (this.automaticInstallValue && !recovery.requiresRetry) this.startupDigest = recovery.update.digest
          return this.ready(recovery.update)
        }
        if (recovery.state === 'health-required') {
          this.awaitingHealth = true
          if (recovery.update.offer.commit !== this.options.installedCommit) return this.setStatus('failed', 'The running Desktop build differs from its staged handoff; use a trusted installer to repair it')
          return this.setStatus('health-required', 'Open a project to confirm Home, editor and workspace health',
            { version: recovery.update.offer.version, healthAttempt: recovery.attempt })
        }
        return this.status
      }
      return this.setStatus('failed', 'Update recovery state could not be read. Dinkster opened without installing an update.')
    }
  }

  check(): Promise<ShellUpdateStatus> {
    if (this.installing) return Promise.resolve(this.status)
    if (this.checkPromise) return this.checkPromise
    this.checkPromise = this.checkOnce().finally(() => { this.checkPromise = undefined })
    return this.checkPromise
  }

  async checkAutomatically(): Promise<void> {
    await this.start()
    if (!this.automaticChecks) return
    const result = await this.check()
    if (this.automaticChecks && this.automaticDownload && result.state === 'available' && result.offerSha256 && !result.lastCheckError) {
      await this.download(result.offerSha256, true)
    }
  }

  async download(offerSha256: string, automatic = false, revalidate?: () => Promise<void>): Promise<ShellUpdateStatus> {
    if (!/^[a-f0-9]{64}$/.test(offerSha256)) throw new Error('Review a Desktop offer before downloading')
    await this.start()
    if (this.checkPromise) {
      await this.checkPromise
      return this.download(offerSha256, automatic, revalidate)
    }
    if (this.installing || automatic && (!this.automaticChecks || !this.automaticDownload)) return this.status
    this.checkPromise = this.checkOnce(offerSha256, automatic, revalidate).finally(() => { this.checkPromise = undefined })
    return this.checkPromise
  }

  private async checkOnce(approvedDigest?: string, automatic = false, revalidate?: () => Promise<void>): Promise<ShellUpdateStatus> {
    await this.start()
    if (!this.options.packaged) return this.status
    if (this.awaitingHealth) return this.status
    const retained = this.status
    this.setStatus('checking', 'Checking for a Dinkster update')
    if (this.options.installedMacApp) {
      try { await verifyMacApp(this.options.installedMacApp, this.options.currentVersion) }
      catch {
        return this.setStatus('failed', 'Mac updates require a verified Developer ID app with a stapled notarization ticket. Use a trusted installer to repair this app.')
      }
    }
    if (!Object.keys(this.policy.keys).length) return this.setStatus('failed', 'No Desktop release signing authority is provisioned for this build. Use a trusted installer.')
    let discovery: string | undefined
    try {
      const feed = await configureUpdateFeed(this.options.target, this.options.updateFeed, this.options.currentVersion, this.options.diagnostic)
      await mkdir(join(this.options.dataDirectory, 'updates'), { recursive: true })
      discovery = await mkdtemp(join(this.options.dataDirectory, 'updates', 'discovery-'))
      const offerFile = join(discovery, 'offer.json')
      const channel = this.policy.currentVersion.includes('-rc.') ? 'rc' : 'stable'
      await download(`${feed}/desktop-${channel}-${this.policy.platform}-${this.policy.arch}.json`, offerFile, AbortSignal.timeout(60_000), 128 * 1024)
      const envelope = await readFile(offerFile, 'utf8')
      const offered = await this.store.discover(envelope)
      this.toolsManifestValue = offered.compatibility.tools.manifestSha256
      if (offered.version === this.options.currentVersion) return this.setStatus('current', 'Dinkster is up to date', { checkedAt: new Date().toISOString() })
      const digest = desktopOfferDigest(offered)
      const metadata = { version: offered.version, releaseNotes: offered.notes, totalBytes: offered.size,
        offerSha256: digest, toolsManifestSha256: offered.compatibility.tools.manifestSha256, checkedAt: new Date().toISOString() }
      this.setStatus('available', `Dinkster ${offered.version} is available`, metadata)
      const recovery = await this.store.reconcile()
      if (recovery.state === 'ready' && recovery.update.digest === digest) return this.ready(recovery.update)
      if (!approvedDigest || automatic && (!this.automaticChecks || !this.automaticDownload)) return this.status
      if (approvedDigest !== digest) return this.setStatus('available', 'The Desktop offer changed. Review it before downloading.', metadata)
      const update = await this.store.stage(envelope, async (path, offer) => {
        await revalidate?.()
        if (automatic && (!this.automaticChecks || !this.automaticDownload)) throw new Error('Automatic Desktop download is disabled')
        const detail = `Downloading Dinkster ${offer.version}`
        let reportedAt = Date.now()
        this.setStatus('downloading', detail, { ...metadata, downloadedBytes: 0 })
        await download(`${feed}/${offer.archive}`, path, AbortSignal.timeout(10 * 60_000), offer.size,
          (received) => {
            if (received !== offer.size && Date.now() - reportedAt < 250) return
            reportedAt = Date.now()
            this.setStatus('downloading', detail, { ...metadata, downloadedBytes: received })
          })
      })
      return this.ready(update)
    } catch {
      if (retained.state === 'ready' || retained.state === 'blocked') {
        const recovery = await this.store.reconcile()
        if (recovery.state === 'ready') return this.ready(recovery.update, 'The verified local update is still ready. Unable to discover a newer release; retry later.')
      }
      const detail = 'Unable to verify the Desktop update. Dinkster will keep running; retry or use a trusted installer.'
      if (retained.checkedAt && this.status.state !== 'downloading') {
        const { state, detail: previousDetail, ...metadata } = retained
        return this.setStatus(state, previousDetail, { ...metadata, lastCheckError: detail })
      }
      return this.setStatus('failed', detail)
    } finally { if (discovery) await rm(discovery, { recursive: true, force: true }) }
  }

  async install(action?: ShellInstallAction): Promise<ShellUpdateStatus> {
    await this.installOnce(action)
    return this.status
  }

  /** Only bytes eligible when this startup began may be installed automatically. */
  async installOnStartup(action: ShellInstallAction): Promise<boolean> {
    await this.start()
    if (!this.automaticInstallValue || !this.startupDigest || this.startupAttempted || this.installing || this.checkPromise) return false
    this.startupAttempted = true
    return this.installOnce(action, this.startupDigest)
  }

  private async installOnce(action?: ShellInstallAction, startupDigest?: string): Promise<boolean> {
    await this.start()
    if (this.awaitingHealth || this.installing) return false
    if (startupDigest && (!this.automaticInstallValue || this.checkPromise)) return false
    this.installing = true
    try {
      if (!startupDigest) await this.checkPromise
      if (!this.options.packaged || !action) throw new Error('Desktop restart requires every window and owned process to agree. Dinkster will keep running.')
      const recovery = await this.store.reconcile()
      if (recovery.state !== 'ready') throw new Error('No complete verified Desktop update is ready; check for updates or repair the installation')
      if (startupDigest && (recovery.requiresRetry || recovery.update.digest !== startupDigest)) throw new Error('The queued Desktop update changed after startup; installation is deferred')
      this.setStatus('installing', 'Preparing every Desktop window and owned process for restart',
        { version: recovery.update.offer.version, releaseNotes: recovery.update.offer.notes })
      let recorded = false
      await action(recovery.update, async () => {
        await this.store.beginHandoff(recovery.update.digest, { explicitRetry: !startupDigest, automatic: !!startupDigest })
        recorded = true
      })
      if (!recorded) throw new Error('Desktop restart did not record a durable handoff')
      return true
    } catch (error) {
      this.setStatus('blocked', error instanceof Error ? error.message : 'Desktop restart was blocked; Dinkster will keep running')
      return false
    } finally { this.installing = false }
  }

  async reportHealth(attempt: string, revalidate: () => Promise<void>): Promise<void> {
    await this.start()
    await this.checkPromise
    if (this.installing || this.status.state !== 'health-required'
      || this.status.healthAttempt !== attempt) throw new Error('Desktop health attempt is not pending')
    const recovery = await this.store.reconcile()
    if (recovery.state !== 'health-required' || recovery.attempt !== attempt
      || recovery.update.offer.commit !== this.options.installedCommit) throw new Error('Desktop health does not match the running build')
    await this.store.confirmHealthy(recovery.update.digest, attempt, revalidate)
    this.awaitingHealth = false
    const next = await this.store.reconcile()
    if (next.state === 'ready') this.ready(next.update)
    else if (next.state === 'recovery') this.setStatus('failed', next.detail)
    else this.setStatus('current', 'Desktop, Home, editor and project health confirmed')
  }

  private ready({ offer }: LocalDesktopUpdate, detail = `Dinkster ${offer.version} is verified locally. Restart coordination is required before installation.`): ShellUpdateStatus {
    this.toolsManifestValue = offer.compatibility.tools.manifestSha256
    return this.setStatus('ready', detail, { version: offer.version, releaseNotes: offer.notes, downloadedBytes: offer.size, totalBytes: offer.size,
      offerSha256: desktopOfferDigest(offer), toolsManifestSha256: offer.compatibility.tools.manifestSha256 })
  }

  private setStatus(state: ShellUpdateStatus['state'], detail: string, metadata: Omit<ShellUpdateStatus, 'state' | 'detail'> = {}): ShellUpdateStatus {
    this.statusValue = { ...(this.status.checkedAt ? { checkedAt: this.status.checkedAt } : {}), state, detail, ...metadata }
    this.options.onStatus?.(this.statusValue)
    return this.status
  }
}
