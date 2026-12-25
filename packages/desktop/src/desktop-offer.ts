import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { gt, satisfies, valid } from 'semver'

export interface DesktopOffer {
  readonly format: 'dinkster.desktop/1'
  readonly repository: 'Kosinkadink/Dinkster-Desktop'
  readonly commit: string
  readonly release: number
  readonly channel: 'stable' | 'rc'
  readonly version: string
  readonly platform: 'windows' | 'linux' | 'macos'
  readonly arch: 'x64' | 'arm64'
  readonly archive: string
  readonly size: number
  readonly sha256: string
  readonly notes: string
  readonly publisher: { readonly kind: 'authenticode' | 'apple-team' | 'signed-offer'; readonly identity: string }
  readonly compatibility: {
    readonly minimumDesktop: string
    readonly maximumDesktopExclusive: string | null
    readonly homeProtocol: 1
    readonly desktopState: 1
    readonly frontend: { readonly version: string; readonly sha256: string }
    readonly tools: { readonly manifestSha256: string }
  }
}

export interface DesktopOfferPolicy {
  readonly keys: Readonly<Record<string, string>>
  readonly currentVersion: string
  readonly platform: DesktopOffer['platform']
  readonly arch: DesktopOffer['arch']
}

// The approved public root also verifies Desktop offers. The signed format,
// repository and channel checks below keep channel documents out of this scope.
// Test keys are supplied only by isolated callers, never an environment override.
export const DESKTOP_OFFER_KEYS: Readonly<Record<string, string>> = Object.freeze({
  'sha256:4b5b2c78b32db1ebedc4702a92d6e4e252c17531f0e102ab82dd910be6dec7b9': '9baae6ed763cd3a23a7a27d48221256da2b89d89164250d4f968ddb07f046fd4',
})
const hashPattern = /^[a-f0-9]{64}$/
const versionPattern = /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/

/** Same canonical ASCII envelope convention as dinkster_security.signatures. */
export function canonicalDesktopJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string') return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
  if (Array.isArray(value)) return `[${value.map(canonicalDesktopJson).join(',')}]`
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) => `${canonicalDesktopJson(key)}:${canonicalDesktopJson((value as Record<string, unknown>)[key])}`).join(',')}}`
  }
  throw new Error('Desktop signed JSON requires strings, booleans and safe integers')
}

function object(value: unknown, fields: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== fields.sort().join(',')) throw new Error('Invalid Desktop offer fields')
  return value as Record<string, unknown>
}

function version(value: unknown): value is string {
  return typeof value === 'string' && versionPattern.test(value) && valid(value) !== null
}

function validateOffer(value: unknown): DesktopOffer {
  const row = object(value, ['format', 'repository', 'commit', 'release', 'channel', 'version', 'platform', 'arch', 'archive', 'size', 'sha256', 'notes', 'publisher', 'compatibility'])
  if (row['format'] !== 'dinkster.desktop/1' || row['repository'] !== 'Kosinkadink/Dinkster-Desktop'
    || typeof row['commit'] !== 'string' || !/^[a-f0-9]{40}$/.test(row['commit'])
    || !Number.isSafeInteger(row['release']) || Number(row['release']) < 1
    || !version(row['version']) || !['stable', 'rc'].includes(String(row['channel']))
    || (row['channel'] === 'rc') !== row['version'].includes('-rc.')
    || !Number.isSafeInteger(row['size']) || Number(row['size']) < 1
    || typeof row['sha256'] !== 'string' || !hashPattern.test(row['sha256'])
    || typeof row['notes'] !== 'string' || row['notes'].length > 65536) throw new Error('Invalid Desktop release identity')
  const names: Record<string, string> = {
    'windows/x64': `Dinkster-${row['version']}-Setup.exe`,
    'linux/x64': `Dinkster-${row['version']}-linux-x86_64.AppImage`,
    'macos/arm64': `Dinkster-${row['version']}-macos-arm64.zip`,
  }
  if (!names[`${row['platform']}/${row['arch']}`] || row['archive'] !== names[`${row['platform']}/${row['arch']}`]) throw new Error('Invalid Desktop platform or archive')
  const publisher = object(row['publisher'], ['kind', 'identity'])
  const kind = { windows: 'authenticode', linux: 'signed-offer', macos: 'apple-team' }[String(row['platform'])]
  if (publisher['kind'] !== kind || typeof publisher['identity'] !== 'string'
    || !publisher['identity'] || publisher['identity'].length > 1024
    || (kind === 'apple-team' && !/^[A-Z0-9]{10}$/.test(publisher['identity']))
    || (kind === 'signed-offer' && !/^sha256:[a-f0-9]{64}$/.test(publisher['identity']))) throw new Error('Invalid Desktop publisher')
  const compatibility = object(row['compatibility'], ['minimumDesktop', 'maximumDesktopExclusive', 'homeProtocol', 'desktopState', 'frontend', 'tools'])
  if (!version(compatibility['minimumDesktop'])
    || !(compatibility['maximumDesktopExclusive'] === null || version(compatibility['maximumDesktopExclusive']))
    || (compatibility['maximumDesktopExclusive'] !== null && !gt(compatibility['maximumDesktopExclusive'], compatibility['minimumDesktop']))
    || compatibility['homeProtocol'] !== 1 || compatibility['desktopState'] !== 1) throw new Error('Unsupported Desktop compatibility')
  const frontend = object(compatibility['frontend'], ['version', 'sha256'])
  const tools = object(compatibility['tools'], ['manifestSha256'])
  if (typeof frontend['version'] !== 'string' || !/^[a-zA-Z0-9.+_-]+$/.test(frontend['version'])
    || typeof frontend['sha256'] !== 'string' || !hashPattern.test(frontend['sha256'])
    || typeof tools['manifestSha256'] !== 'string' || !hashPattern.test(tools['manifestSha256'])) throw new Error('Invalid Desktop component compatibility')
  return value as DesktopOffer
}

export function desktopKeyId(publicHex: string): string {
  if (!/^[a-f0-9]{64}$/.test(publicHex)) throw new Error('Desktop keys require raw Ed25519 public bytes')
  return `sha256:${createHash('sha256').update(Buffer.from(publicHex, 'hex')).digest('hex')}`
}

export function signDesktopOffer(payload: DesktopOffer, privateKey: KeyObject): string {
  validateOffer(payload)
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Desktop offers require an Ed25519 private key')
  const publicHex = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
  const keyId = desktopKeyId(publicHex)
  if (payload.platform === 'linux' && payload.publisher.identity !== keyId) throw new Error('Linux publisher must identify the Desktop signing key')
  return canonicalDesktopJson({ signed: payload, signatures: [{ keyId, signature: sign(null, Buffer.from(canonicalDesktopJson(payload)), privateKey).toString('base64') }] })
}

/** Verify received fields, never a reconstructed payload with schema defaults. */
export function verifySignedEnvelope(data: string, keys: DesktopOfferPolicy['keys']) {
  const envelope = object(JSON.parse(data), ['signed', 'signatures'])
  if (canonicalDesktopJson(envelope) !== data) throw new Error('Desktop envelope must use canonical ASCII JSON')
  if (!Array.isArray(envelope['signatures']) || !envelope['signatures'].length) throw new Error('Desktop offer requires signatures')
  const message = Buffer.from(canonicalDesktopJson(envelope['signed']))
  const authenticated = new Set<string>()
  const seen = new Set<string>()
  for (const value of envelope['signatures']) {
    const row = object(value, ['keyId', 'signature'])
    const keyId = row['keyId']
    const encoded = row['signature']
    if (typeof keyId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(keyId) || seen.has(keyId)
      || typeof encoded !== 'string') throw new Error('Invalid or repeated Desktop signing key')
    seen.add(keyId)
    const signature = Buffer.from(encoded, 'base64')
    if (signature.length !== 64 || signature.toString('base64') !== encoded) throw new Error('Desktop signature requires canonical Ed25519 base64')
    const publicHex = keys[keyId]
    if (publicHex === undefined) continue
    if (desktopKeyId(publicHex) !== keyId) throw new Error('Desktop pinned key identity differs')
    const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicHex, 'hex')]), type: 'spki', format: 'der' })
    if (verify(null, message, publicKey, signature)) authenticated.add(keyId)
  }
  if (!authenticated.size) throw new Error('No independently trusted Desktop signature')
  return { signed: envelope['signed'], authenticated }
}

export function verifyDesktopOffer(data: string, policy: DesktopOfferPolicy, allowCurrent = false): DesktopOffer {
  if (Buffer.byteLength(data) > 128 * 1024) throw new Error('Desktop offer exceeds its size limit')
  const { signed, authenticated } = verifySignedEnvelope(data, policy.keys)
  const offer = validateOffer(signed)
  if (offer.platform !== policy.platform || offer.arch !== policy.arch
    || offer.channel !== (policy.currentVersion.includes('-rc.') ? 'rc' : 'stable')) throw new Error('Desktop offer channel or platform differs')
  const current = allowCurrent && offer.version === policy.currentVersion
  if (!valid(policy.currentVersion) || (!current && !gt(offer.version, policy.currentVersion))) throw new Error('Desktop offer is not newer')
  const range = `>=${offer.compatibility.minimumDesktop}${offer.compatibility.maximumDesktopExclusive === null ? '' : ` <${offer.compatibility.maximumDesktopExclusive}`}`
  if (!current && !satisfies(policy.currentVersion, range, { includePrerelease: true })) throw new Error('Desktop data requires an intermediate compatible update')
  if (offer.platform === 'linux' && !authenticated.has(offer.publisher.identity)) throw new Error('Linux publisher is not an authenticated Desktop key')
  return offer
}

export function desktopOfferDigest(offer: DesktopOffer): string {
  return createHash('sha256').update(canonicalDesktopJson(offer)).digest('hex')
}
