import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { gte, valid } from 'semver'
import { writeFileAtomic } from './atomic-file.js'
import { DESKTOP_OFFER_KEYS, verifySignedEnvelope } from './desktop-offer.js'
import { acquireEnvironmentTools } from './environment-tools.js'
import { download } from './io.js'
import { verifyMacTools } from './mac-update.js'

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

/** Stage into a fresh cache: the normal interpreter cache evicts other payloads. */
export async function stageLauncher(dataDirectory: string, desktop: string, currentLabel: string, macApp?: string) {
  const root = join(dataDirectory, 'updates', 'launcher')
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(join(root, 'candidate-'))
  let retained = false
  try {
    const path = join(directory, 'stable.json')
    await download('https://releases.dinkster.org/channels/stable.json', path, AbortSignal.timeout(60_000), maximumChannelBytes)
    const envelope = await readFile(path, 'utf8')
    const offer = stableLauncherOffer(envelope, desktop, currentLabel)
    if (!offer) return undefined
    const result = await acquireEnvironmentTools({ ...offer, cacheRoot: directory })
    if (process.platform === 'darwin') {
      if (!macApp) throw new Error('Launcher updates require an installed Mac app')
      await verifyMacTools(join(result.directory, 'payload'), macApp, desktop)
    }
    await writeFileAtomic(join(result.directory, 'stable.json'), envelope)
    retained = true
    return { directory: result.directory, offer }
  } finally {
    if (!retained) await rm(directory, { recursive: true, force: true })
  }
}
