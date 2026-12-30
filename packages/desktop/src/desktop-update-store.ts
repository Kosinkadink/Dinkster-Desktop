import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { desktopOfferDigest, verifyDesktopOffer, type DesktopOffer, type DesktopOfferPolicy } from './desktop-offer.js'
import { verifyFile } from './io.js'
import { LifecycleQueue } from './lifecycle-queue.js'

interface ReleaseIdentity {
  readonly release: number
  readonly digest: string
}

interface QueuedUpdate extends ReleaseIdentity {
  readonly version: string
  readonly fromVersion: string
}

interface UpdateJournal {
  readonly format: 'dinkster.desktop-journal/1'
  readonly highest?: ReleaseIdentity
  readonly queued?: QueuedUpdate
  readonly attempt?: QueuedUpdate & { readonly id: string }
  readonly healthy?: QueuedUpdate
}

export interface LocalDesktopUpdate {
  readonly offer: DesktopOffer
  readonly digest: string
  readonly directory: string
  readonly archive: string
}

export type DesktopRecovery =
  | { readonly state: 'empty' }
  | { readonly state: 'ready'; readonly update: LocalDesktopUpdate; readonly requiresRetry: boolean }
  | { readonly state: 'health-required'; readonly update: LocalDesktopUpdate; readonly attempt: string }
  | { readonly state: 'recovery'; readonly detail: string }

/** One writer under Desktop's instance lock and lifecycle lease; no network. */
export class DesktopUpdateStore {
  private readonly writer = new LifecycleQueue()
  readonly directory: string

  constructor(private readonly options: {
    readonly dataDirectory: string
    readonly policy: DesktopOfferPolicy
    readonly verifyPlatform: (update: LocalDesktopUpdate) => Promise<void>
  }) {
    const { platform, arch, currentVersion } = options.policy
    this.directory = join(options.dataDirectory, 'updates', `${currentVersion.includes('-rc.') ? 'rc' : 'stable'}-${platform}-${arch}`)
  }

  private async readJournal(): Promise<UpdateJournal> {
    let value: unknown
    try { value = JSON.parse(await readFile(join(this.directory, 'journal.json'), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { format: 'dinkster.desktop-journal/1' }
      throw new Error('Desktop update journal is unreadable; repair is required')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Desktop update journal')
    const row = value as Record<string, unknown>
    if (row['format'] !== 'dinkster.desktop-journal/1' || Object.keys(row).some((key) => !['format', 'highest', 'queued', 'attempt', 'healthy'].includes(key))) throw new Error('Invalid Desktop update journal')
    for (const key of ['highest', 'queued', 'attempt', 'healthy']) {
      const entry = row[key]
      if (entry === undefined) continue
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid Desktop update identity')
      const identity = entry as Record<string, unknown>
      if (!Number.isSafeInteger(identity['release']) || Number(identity['release']) < 1
        || typeof identity['digest'] !== 'string' || !/^[a-f0-9]{64}$/.test(identity['digest'])
        || (key !== 'highest' && (typeof identity['version'] !== 'string' || typeof identity['fromVersion'] !== 'string'))
        || (key === 'attempt' && (typeof identity['id'] !== 'string' || !/^[a-f0-9-]{36}$/.test(identity['id'])))) throw new Error('Invalid Desktop update identity')
    }
    const journal = value as UpdateJournal
    if ((journal.queued || journal.attempt || journal.healthy) && !journal.highest) throw new Error('Desktop release sequence is missing')
    if ([journal.queued, journal.attempt, journal.healthy].some((identity) => identity && identity.release > journal.highest!.release)) throw new Error('Desktop release sequence regressed')
    return journal
  }

  private async writeJournal(journal: UpdateJournal): Promise<void> {
    const path = join(this.directory, 'journal.json')
    const text = JSON.stringify(journal)
    await writeFileAtomic(path, text)
    if (await readFile(path, 'utf8') !== text) throw new Error('Desktop update journal did not persist')
  }

  private async readPreferences(): Promise<{ automaticInstall: boolean; automaticChecks: boolean; automaticDownload: boolean }> {
    let value: unknown
    try { value = JSON.parse(await readFile(join(this.options.dataDirectory, 'updates', 'preferences.json'), 'utf8')) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { automaticInstall: false, automaticChecks: true, automaticDownload: true }
      throw new Error('Desktop update preferences are unreadable')
    }
    const row = value as { format?: unknown; automaticInstall?: unknown; automaticChecks?: unknown; automaticDownload?: unknown } | null
    if (!row || row.format !== 'dinkster.desktop-preferences/1' || typeof row.automaticInstall !== 'boolean') throw new Error('Invalid Desktop update preferences')
    for (const key of ['automaticChecks', 'automaticDownload'] as const) {
      if (row[key] !== undefined && typeof row[key] !== 'boolean') throw new Error('Invalid Desktop update preferences')
    }
    return { automaticInstall: row.automaticInstall, automaticChecks: row.automaticChecks !== false, automaticDownload: row.automaticDownload !== false }
  }

  setAutomaticInstall(enabled: boolean): Promise<void> {
    return this.setPreference('automaticInstall', enabled)
  }

  getPreferences() {
    return this.writer.run(() => this.readPreferences())
  }

  setPreference(key: 'automaticInstall' | 'automaticChecks' | 'automaticDownload', enabled: boolean): Promise<void> {
    return this.writer.run(async () => {
      if (typeof enabled !== 'boolean') throw new Error('Automatic Desktop installation requires a boolean preference')
      const preferences = { ...await this.readPreferences(), [key]: enabled }
      await writeFileAtomic(join(this.options.dataDirectory, 'updates', 'preferences.json'),
        JSON.stringify({ format: 'dinkster.desktop-preferences/1', ...preferences }))
      if ((await this.readPreferences())[key] !== enabled) throw new Error('Desktop update preferences did not persist')
    })
  }

  private async verifyLocal(queued: QueuedUpdate): Promise<LocalDesktopUpdate> {
    const directory = join(this.directory, queued.digest)
    if (!(await lstat(directory)).isDirectory()) throw new Error('Desktop update directory must not be a link')
    const envelope = await readFile(join(directory, 'offer.json'), 'utf8')
    const offer = verifyDesktopOffer(envelope, { ...this.options.policy, currentVersion: queued.fromVersion })
    if (desktopOfferDigest(offer) !== queued.digest || offer.release !== queued.release || offer.version !== queued.version) throw new Error('Queued Desktop identity differs')
    const update = { offer, digest: queued.digest, directory, archive: join(directory, offer.archive) }
    await this.verifyBytes(update)
    return update
  }

  private async verifyBytes(update: LocalDesktopUpdate): Promise<void> {
    const file = await lstat(update.archive)
    if (!file.isFile() || file.size !== update.offer.size) throw new Error('Desktop archive size or file type differs')
    await verifyFile(update.archive, update.offer.sha256, AbortSignal.timeout(10_000))
  }

  private async remember(offer: DesktopOffer, journal: UpdateJournal): Promise<UpdateJournal> {
    const digest = desktopOfferDigest(offer)
    if (journal.highest && (offer.release < journal.highest.release
      || (offer.release === journal.highest.release && digest !== journal.highest.digest))) throw new Error('Desktop release sequence is stale or equivocated')
    await mkdir(this.directory, { recursive: true })
    if (!(await lstat(this.directory)).isDirectory()) throw new Error('Desktop update storage must not be a link')
    const next = { ...journal, highest: { release: offer.release, digest } }
    await this.writeJournal(next)
    return next
  }

  discover(envelope: string): Promise<DesktopOffer> {
    return this.writer.run(async () => {
      const offer = verifyDesktopOffer(envelope, this.options.policy, true)
      await this.remember(offer, await this.readJournal())
      return offer
    })
  }

  stage(envelope: string, acquire: (path: string, offer: DesktopOffer) => Promise<void>): Promise<LocalDesktopUpdate> {
    return this.writer.run(async () => {
      const offer = verifyDesktopOffer(envelope, this.options.policy)
      const digest = desktopOfferDigest(offer)
      const journal = await this.remember(offer, await this.readJournal())
      if (journal.queued?.digest === digest) {
        const update = await this.verifyLocal(journal.queued)
        await this.options.verifyPlatform(update)
        return update
      }
      // Remember authenticated discovery even when acquisition later fails.
      const directory = await mkdtemp(join(this.directory, 'staging-'))
      const update = { offer, digest, directory, archive: join(directory, offer.archive) }
      try {
        await acquire(update.archive, offer)
        const file = await open(update.archive, 'r+')
        try { await file.sync() } finally { await file.close() }
        await this.verifyBytes(update)
        await this.options.verifyPlatform(update)
        await writeFileAtomic(join(directory, 'offer.json'), envelope)
        const destination = join(this.directory, digest)
        try { await rename(directory, destination) }
        catch (error) {
          if (!['EEXIST', 'ENOTEMPTY'].includes(String((error as NodeJS.ErrnoException).code))) throw error
          await this.verifyLocal({ release: offer.release, digest, version: offer.version, fromVersion: this.options.policy.currentVersion })
          await rename(directory, join(this.directory, `retained-${randomUUID()}`))
        }
        await this.writeJournal({ ...journal, queued: { release: offer.release, digest, version: offer.version, fromVersion: this.options.policy.currentVersion } })
        return { ...update, directory: destination, archive: join(destination, offer.archive) }
      } catch (error) {
        // Invalid and interrupted bytes are retained outside the eligible queue.
        try { await rename(directory, join(this.directory, `quarantine-${randomUUID()}`)) } catch { /* A completed directory remains recoverable. */ }
        throw error
      }
    })
  }

  reconcile(): Promise<DesktopRecovery> {
    return this.writer.run(async () => {
      try {
        const journal = await this.readJournal()
        if (journal.attempt?.version === this.options.policy.currentVersion) {
          return { state: 'health-required', update: await this.verifyLocal(journal.attempt), attempt: journal.attempt.id }
        }
        if (!journal.queued) return journal.attempt
          ? { state: 'recovery', detail: 'An interrupted Desktop handoff needs explicit Retry or Repair' } : { state: 'empty' }
        if (journal.queued.release !== journal.highest?.release || journal.queued.digest !== journal.highest.digest) return { state: 'recovery', detail: 'A newer authenticated Desktop release must finish staging' }
        const update = await this.verifyLocal(journal.queued)
        if (this.options.policy.currentVersion === update.offer.version) {
          if (journal.attempt?.digest !== update.digest) return { state: 'recovery', detail: 'The running Desktop has no matching handoff record' }
          return { state: 'health-required', update, attempt: journal.attempt.id }
        }
        if (this.options.policy.currentVersion !== journal.queued.fromVersion) return { state: 'recovery', detail: 'The queued update belongs to another Desktop version; use a trusted installer to repair it' }
        return { state: 'ready', update, requiresRetry: !!journal.attempt }
      } catch {
        return { state: 'recovery', detail: 'Local Desktop update verification failed; use a trusted installer to repair it' }
      }
    })
  }

  /** Called only after the native lifecycle barrier and installer readiness. */
  beginHandoff(digest: string, options: { readonly explicitRetry?: boolean; readonly automatic?: boolean } = {}): Promise<LocalDesktopUpdate> {
    return this.writer.run(async () => {
      if (options.automatic && !(await this.readPreferences()).automaticInstall) throw new Error('Automatic Desktop installation is disabled')
      const journal = await this.readJournal()
      const queued = journal.queued
      if (!queued || queued.digest !== digest || queued.digest !== journal.highest?.digest
        || queued.release !== journal.highest.release
        || this.options.policy.currentVersion !== queued.fromVersion || (journal.attempt && (!options.explicitRetry || options.automatic))) throw new Error('Desktop handoff requires a current verified queue and explicit recovery consent')
      const update = await this.verifyLocal(queued)
      await this.options.verifyPlatform(update)
      // Persist and read back before invoking any platform handoff. A returning
      // old app never repeats an automatic attempt, including after a crash.
      await this.writeJournal({ ...journal, attempt: { ...queued, id: randomUUID() } })
      return update
    })
  }

  confirmHealthy(digest: string, attempt: string, revalidate: () => Promise<void>): Promise<void> {
    return this.writer.run(async () => {
      const journal = await this.readJournal()
      const attempted = journal.attempt
      if (!attempted || attempted.digest !== digest || attempted.id !== attempt
        || this.options.policy.currentVersion !== attempted.version) throw new Error('Desktop health does not match the attempted running release')
      await this.options.verifyPlatform(await this.verifyLocal(attempted))
      // The caller must prove Home, editor and a project open before confirming.
      await revalidate()
      const { queued: _queued, attempt: _attempt, ...retained } = journal
      await this.writeJournal({ ...retained, healthy: attempted,
        ...(journal.queued && journal.queued.digest !== digest ? { queued: journal.queued } : {}) })
    })
  }
}
