import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { gte, valid } from 'semver'
import { writeFileAtomic } from './atomic-file.js'
import { DESKTOP_OFFER_KEYS, verifySignedEnvelope } from './desktop-offer.js'
import { acquireEnvironmentTools, validateToolsManifest } from './environment-tools.js'
import { download, sha256, verifyFile } from './io.js'
import { prepareMacTools, verifyMacApp } from './mac-update.js'
import type { DesktopInfo } from './types.js'

const maximumChannelBytes = 8 * 1024 * 1024

function stableVersion(label: string): string {
  const match = /^\d{4}-\d{2}-\d{2}-(\d+\.\d+\.\d+)(?:\.post(\d+))?-[a-f0-9]{8}$/.exec(label)
  if (!match || !valid(match[1])) throw new Error('Invalid Stable launcher version')
  return match[2] === undefined ? match[1]! : `${match[1]}.post${match[2]}`
}

export function stableLauncherOffer(data: string, desktop: string, currentLabel: string, keys = DESKTOP_OFFER_KEYS) {
  if (Buffer.byteLength(data) > maximumChannelBytes) throw new Error('Stable channel exceeds its size limit')
  const { signed } = verifySignedEnvelope(data, keys)
  const channel = signed as Record<string, unknown> | null
  if (channel?.format !== 'dinkster.channel/1' || channel.channel !== 'stable' || 'signature' in channel
    || typeof channel.minimumDesktopVersion !== 'string' || !valid(channel.minimumDesktopVersion)
    || !gte(desktop, channel.minimumDesktopVersion)) throw new Error('Incompatible Stable launcher channel')
  const tools = channel.tools as Record<string, unknown> | null
  if (!tools || typeof tools.label !== 'string' || typeof tools.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(tools.sha256) || !tools.label.endsWith(`-${tools.sha256.slice(0, 8)}`)
    || typeof tools.release !== 'string' || !tools.release.startsWith('https://')
    || !tools.release.endsWith(`/tools/${tools.label}`) || tools.manifest !== `${tools.release}/tools-manifest.json`) {
    throw new Error('Invalid signed launcher reference')
  }
  const url = new URL(tools.release)
  if (url.username || url.password || url.search || url.hash) throw new Error('Invalid launcher release location')
  const version = stableVersion(tools.label)
  const [base, post] = version.split('.post')
  const [running, runningPost] = stableVersion(currentLabel).split('.post')
  if (base === running ? BigInt(post ?? '-1') <= BigInt(runningPost ?? '-1') : gte(running!, base!)) return undefined
  return { label: tools.label, sha256: tools.sha256, release: tools.release, manifest: tools.manifest as string, version }
}

async function payloadDigest(directory: string): Promise<string> {
  const root = join(directory, 'payload')
  if (!(await lstat(root)).isDirectory()) throw new Error('Invalid launcher payload')
  const files = (await readdir(root, { recursive: true })).sort()
  const digest = createHash('sha256')
  for (let start = 0; start < files.length; start += 16) {
    const rows = await Promise.all(files.slice(start, start + 16).map(async name => {
      const path = join(root, name)
      const info = await lstat(path)
      if (info.isDirectory()) return [name, null]
      if (!info.isFile()) throw new Error('Invalid launcher file')
      return [name, await sha256(path)]
    }))
    digest.update(JSON.stringify(rows))
  }
  return digest.digest('hex')
}

interface Slot {
  readonly cache: string
  readonly allocation: string
  readonly manifest: string
  readonly payload: string
}

/** Stage into a fresh cache: the normal interpreter cache evicts other payloads. */
async function stageLauncher(root: string, desktop: string, currentLabel: string, downloading: (version: string) => void, macApp?: string) {
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'candidate-'))
  let retained = false
  try {
    const path = join(directory, 'stable.json')
    await download('https://releases.dinkster.org/channels/stable.json', path, AbortSignal.timeout(60_000), maximumChannelBytes)
    const envelope = await readFile(path, 'utf8')
    const offer = stableLauncherOffer(envelope, desktop, currentLabel)
    if (!offer) return undefined
    downloading(offer.version)
    if (process.platform === 'darwin') {
      if (!macApp) throw new Error('Launcher updates require an installed Mac app')
      await verifyMacApp(macApp, desktop)
    }
    const result = await acquireEnvironmentTools({ ...offer, cacheRoot: directory })
    if (process.platform === 'darwin') await prepareMacTools(join(result.directory, 'payload'))
    const slot: Slot = { cache: basename(directory), allocation: basename(result.directory),
      manifest: offer.sha256, payload: await payloadDigest(result.directory) }
    retained = true
    return { slot, offer }
  } finally {
    if (!retained) await rm(directory, { recursive: true, force: true })
  }
}

interface Selection {
  readonly active?: Slot
  readonly previous?: Slot
  readonly pending?: Slot
  readonly attempt?: string
}

/** Only a confirmed project open advances the last known good launcher. */
export class LauncherSelection {
  private readonly root: string
  private readonly journal: string
  private selected: Selection = {}
  private running: string
  private staged: Awaited<ReturnType<typeof stageLauncher>>
  private state: DesktopInfo['tools']['state'] = 'idle'
  private version: string | undefined
  constructor(dataDirectory: string, private readonly desktop: string, private readonly bundled: string) {
    this.root = join(dataDirectory, 'updates', 'launcher')
    this.journal = join(this.root, 'selection.json')
    this.running = bundled
  }

  status(owned: boolean): DesktopInfo['tools'] {
    if (!owned) return { state: 'adopted', runningVersion: '' }
    return { runningVersion: stableVersion(this.running), state: this.state, ...(this.version ? { version: this.version } : {}) }
  }

  async pendingRestart(): Promise<boolean> {
    try { return !!JSON.parse(await readFile(this.journal, 'utf8')).pending }
    catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT' }
  }

  async check(notify: () => void, macApp?: string): Promise<void> {
    if (this.attempt || ['checking', 'downloading', 'installing'].includes(this.state)) return
    if (this.staged) {
      this.state = 'ready'
      notify()
      return
    }
    this.state = 'checking'
    this.version = undefined
    notify()
    try {
      const retained = [this.selected.active, this.selected.previous, this.selected.pending].map(slot => slot?.cache)
      await mkdir(this.root, { recursive: true })
      for (const name of await readdir(this.root)) {
        if (/^candidate-[A-Za-z0-9]{6}$/.test(name) && !retained.includes(name)) {
          await rm(join(this.root, name), { recursive: true, force: true })
        }
      }
      this.staged = await stageLauncher(this.root, this.desktop, this.running, (version) => {
        this.state = 'downloading'
        this.version = version
        notify()
      }, macApp)
      this.state = this.staged ? 'ready' : 'current'
    } catch (error) {
      this.state = 'failed'
      throw error
    } finally { notify() }
  }

  private async save(next: Selection): Promise<void> {
    await writeFileAtomic(this.journal, JSON.stringify(next))
    this.selected = next
  }

  private async verify(slot: Slot, current: string) {
    if (!/^candidate-[A-Za-z0-9]{6}$/.test(slot.cache) || !/^\d{4}-\d{2}-\d{2}-[A-Za-z0-9._+-]+$/.test(slot.allocation)) throw new Error('Invalid launcher slot')
    const cache = join(this.root, slot.cache)
    const directory = join(cache, slot.allocation)
    if (!(await lstat(cache)).isDirectory() || !(await lstat(directory)).isDirectory()) throw new Error('Invalid launcher directory')
    const offer = stableLauncherOffer(await readFile(join(cache, 'stable.json'), 'utf8'), this.desktop, current)
    if (!offer || offer.sha256 !== slot.manifest) throw new Error('Launcher offer no longer matches this Desktop')
    const path = join(directory, 'tools-manifest.json')
    await verifyFile(path, offer.sha256)
    const rows = validateToolsManifest(JSON.parse(await readFile(path, 'utf8')), offer.sha256, offer.label)
    const platform = process.platform === 'darwin' ? 'macos-arm64' : process.platform === 'win32' ? 'windows-x86_64' : 'linux-x86_64'
    const artifact = rows.find(row => row.name === `dinkster-tools-${platform}.zip`)
    if (!artifact) throw new Error('Missing launcher archive')
    await verifyFile(join(directory, artifact.name), artifact.sha256)
    if (await payloadDigest(directory) !== slot.payload) throw new Error('Launcher payload changed after staging')
    return { label: offer.label, python: join(directory, 'payload', process.platform === 'win32' ? 'python/python.exe' : 'python/bin/python3') }
  }

  async install(restart: (digest: string, version: string, approve: () => Promise<void>) => Promise<void>, notify: () => void): Promise<void> {
    if (!this.staged || this.state !== 'ready' || this.selected.pending) throw new Error('No verified launcher update is ready')
    const { slot, offer } = this.staged
    this.state = 'installing'
    notify()
    try {
      await this.verify(slot, this.running)
    } catch (error) {
      this.staged = undefined
      this.state = 'failed'
      notify()
      throw error
    }
    try {
      await restart(offer.sha256, offer.version, () => this.save({ ...this.selected, pending: slot }))
    } catch (error) {
      this.state = 'blocked'
      throw error
    } finally { notify() }
  }

  get attempt(): string | undefined { return this.selected.attempt }

  async cancelHandoff(): Promise<void> {
    const { pending, ...confirmed } = this.selected
    if (pending && !this.attempt) await this.save(confirmed)
  }

  async confirm(attempt: string): Promise<void> {
    const { pending, active } = this.selected
    if (!pending || attempt !== this.attempt) throw new Error('Stale launcher health report')
    await this.save({ active: pending, ...(active ? { previous: active } : {}) })
  }

  async startup(diagnostic: (error: unknown) => void) {
    this.running = this.bundled
    try {
      const state = JSON.parse(await readFile(this.journal, 'utf8')) as Selection
      if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Invalid launcher selection')
      this.selected = state
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') diagnostic(error)
      return undefined
    }
    const { pending, attempt, active, previous } = this.selected
    if (pending && !attempt) {
      try {
        const candidate = await this.verify(pending, this.bundled)
        await this.save({ ...this.selected, attempt: randomUUID() })
        this.running = candidate.label
        return candidate
      } catch (error) { diagnostic(error) }
    }
    if (attempt) diagnostic(new Error('Launcher did not confirm a project open; restoring previous tools'))
    for (const slot of [active, previous]) {
      if (!slot) continue
      try {
        const candidate = await this.verify(slot, this.bundled)
        if (pending || attempt || slot !== active) await this.save({ active: slot, ...(slot === active && previous ? { previous } : {}) })
        this.running = candidate.label
        return candidate
      } catch (error) { diagnostic(error) }
    }
    await this.save({})
    return undefined
  }
}
