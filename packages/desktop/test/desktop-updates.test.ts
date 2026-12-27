import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { activateAppImageSwap, prepareAppImageSwap, restoreAppImageSwap, verifyAppImage } from '../src/appimage-update.js'
import { canonicalDesktopJson, DESKTOP_OFFER_KEYS, desktopKeyId, signDesktopOffer, verifyDesktopOffer, type DesktopOffer, type DesktopOfferPolicy } from '../src/desktop-offer.js'
import { DesktopUpdateStore } from '../src/desktop-update-store.js'
import { stableLauncherOffer } from '../src/launcher-tools.js'
import { openLocalUpdateFeed } from '../src/local-update-feed.js'
import { ShellUpdater } from '../src/shell-updater.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const publicHex = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex')
const keyId = desktopKeyId(publicHex)
const keys = { [keyId]: publicHex }
it('only offers newer compatible Stable launcher tools under the independent channel signature', () => {
  const current = '2026-12-24-0.0.19-5afabb7d'
  function channel(version: string, name = 'stable') {
    const label = `2026-12-24-${version}-aaaaaaaa`
    const release = `https://releases.dinkster.org/tools/${label}`
    const signed = { format: 'dinkster.channel/1', channel: name, minimumDesktopVersion: '0.2.9',
      tools: { label, release, manifest: `${release}/tools-manifest.json`, sha256: 'a'.repeat(64) } }
    const signature = sign(null, Buffer.from(canonicalDesktopJson(signed)), privateKey).toString('base64')
    return canonicalDesktopJson({ signed, signatures: [{ keyId, signature }] })
  }
  const data = channel('0.0.20')
  expect(stableLauncherOffer(data, '0.2.9', current, keys)?.version).toBe('0.0.20')
  expect(stableLauncherOffer(channel('0.0.19.post1'), '0.2.9', current, keys)?.version).toBe('0.0.19.post1')
  expect(stableLauncherOffer(channel('0.0.19'), '0.2.9', current, keys)).toBeUndefined()
  expect(stableLauncherOffer(channel('0.0.9'), '0.2.9', current, keys)).toBeUndefined()
  expect(() => stableLauncherOffer(data, '0.2.9', current)).toThrow(/signature/)
  expect(() => stableLauncherOffer(data.replaceAll('0.0.20', '0.0.21'), '0.2.9', current, keys)).toThrow(/signature/)
  expect(() => stableLauncherOffer(data, '0.2.8', current, keys)).toThrow(/Incompatible/)
  expect(() => stableLauncherOffer(channel('0.0.20', 'nightly'), '0.2.9', current, keys)).toThrow(/Incompatible/)
})

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dinkster-desktop-updates-'))
  directories.push(root)
  return root
}

function appImage(label: string): Buffer {
  const bytes = Buffer.alloc(128)
  Buffer.from('7f454c4602010100414902', 'hex').copy(bytes)
  bytes.writeUInt16LE(62, 18)
  bytes.write(label, 64)
  return bytes
}

function offer(release = 20, version = '2.0.0', bytes = appImage(version)): DesktopOffer {
  return { format: 'dinkster.desktop/1', repository: 'Kosinkadink/Dinkster-Desktop', commit: 'a'.repeat(40),
    release, channel: 'stable', version, platform: 'linux', arch: 'x64', archive: `Dinkster-${version}-linux-x86_64.AppImage`,
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), notes: 'Retain projects and settings',
    publisher: { kind: 'signed-offer', identity: keyId },
    compatibility: { minimumDesktop: '1.0.0', maximumDesktopExclusive: '4.0.0', homeProtocol: 1, desktopState: 1,
      frontend: { version: '0.1.1', sha256: 'b'.repeat(64) }, tools: { manifestSha256: 'c'.repeat(64) } } }
}

function policy(currentVersion = '1.0.0'): DesktopOfferPolicy {
  return { keys, currentVersion, platform: 'linux', arch: 'x64' }
}

function store(root: string, currentVersion = '1.0.0'): DesktopUpdateStore {
  return new DesktopUpdateStore({ dataDirectory: root, policy: policy(currentVersion), verifyPlatform: async (update) => verifyAppImage(update.archive) })
}

function shellUpdater(root: string, updateFeed?: string): ShellUpdater {
  return new ShellUpdater({ dataDirectory: root, currentVersion: '1.0.0', offerPolicy: policy(), packaged: true,
    installedExecutable: process.execPath, updateFeed,
    target: { channel: null, allowPrerelease: false, allowDowngrade: false, autoDownload: true,
      autoInstallOnAppQuit: true, disableWebInstaller: false, disableDifferentialDownload: false,
      setFeedURL() { if (!updateFeed) throw new Error('Startup must not discover updates') } } })
}

describe('independently signed Desktop offers', () => {
  it('produces an offline offer from actual archive bytes using only an isolated fixture key', async () => {
    const root = await directory()
    const { archive: name, size: _size, sha256: _sha256, ...metadata } = offer()
    const archive = join(root, name)
    const key = join(root, 'fixture-key.pem')
    const input = join(root, 'metadata.json')
    const output = join(root, 'offer.json')
    await writeFile(archive, appImage('2.0.0'))
    await writeFile(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    await writeFile(input, JSON.stringify(metadata))
    const producer = fileURLToPath(new URL('../../../scripts/desktop-offer.mjs', import.meta.url))
    await promisify(execFile)(process.execPath, ['--import', 'tsx', producer, input, archive, output],
      { timeout: 10_000, env: { ...process.env, DINKSTER_DESKTOP_OFFER_KEY_FILE: key } })
    expect(verifyDesktopOffer(await readFile(output, 'utf8'), policy())).toEqual(offer())
    await expect(promisify(execFile)(process.execPath, ['--import', 'tsx', producer, input, archive, output],
      { timeout: 10_000, env: { ...process.env, DINKSTER_DESKTOP_OFFER_KEY_FILE: key } })).rejects.toThrow()
    expect(verifyDesktopOffer(await readFile(output, 'utf8'), policy())).toEqual(offer())
  })

  it('uses canonical ASCII envelopes and never trusts a test or channel key by default', () => {
    const document = offer()
    const envelope = signDesktopOffer(document, privateKey)
    expect(verifyDesktopOffer(envelope, policy())).toEqual(document)
    expect(() => verifyDesktopOffer(envelope, { ...policy(), keys: DESKTOP_OFFER_KEYS })).toThrow('No independently trusted')
    expect(canonicalDesktopJson({ z: '\u{1f680}\u007f\u00e9', a: [true, 23, null] })).toBe('{"a":[true,23,null],"z":"\\ud83d\\ude80\\u007f\\u00e9"}')
    expect(() => verifyDesktopOffer(`${envelope}\n`, policy())).toThrow('canonical ASCII')
    expect(() => verifyDesktopOffer(envelope.replace('"signed":', '"signed":{},"signed":'), policy())).toThrow('canonical ASCII')
    expect(() => verifyDesktopOffer(canonicalDesktopJson(document), policy())).toThrow()
    const duplicate = JSON.parse(envelope)
    duplicate.signatures.push(duplicate.signatures[0])
    expect(() => verifyDesktopOffer(canonicalDesktopJson(duplicate), policy())).toThrow('repeated')
  })

  it('authenticates every producer field rather than trusting transport checksums or overlays', () => {
    const envelope = signDesktopOffer(offer(), privateKey)
    const changes = { format: 'dinkster.channel/1', repository: 'elsewhere', commit: 'd'.repeat(40), release: 21,
      channel: 'rc', version: '3.0.0', platform: 'macos', arch: 'arm64', archive: '../outside', size: 129,
      sha256: 'e'.repeat(64), notes: 'different notes', publisher: { kind: 'signed-offer', identity: 'sha256:' + 'f'.repeat(64) },
      compatibility: { ...offer().compatibility, homeProtocol: 2 } }
    for (const [field, value] of Object.entries(changes)) {
      const changed = JSON.parse(envelope)
      changed.signed[field] = value
      expect(() => verifyDesktopOffer(canonicalDesktopJson(changed), policy()), field).toThrow('No independently trusted')
    }
  })

  it('refuses signed incompatible, wrong-channel, wrong-platform and non-newer releases', () => {
    const envelope = signDesktopOffer(offer(), privateKey)
    for (const overrides of [{ currentVersion: '2.0.0' }, { currentVersion: '0.9.9' }, { currentVersion: '1.5.0-rc.1' }, { platform: 'windows' as const }, { arch: 'arm64' as const }]) {
      expect(() => verifyDesktopOffer(envelope, { ...policy(), ...overrides })).toThrow()
    }
    expect(() => verifyDesktopOffer(signDesktopOffer({ ...offer(), version: '5.0.0', archive: 'Dinkster-5.0.0-linux-x86_64.AppImage' }, privateKey), policy('4.0.0'))).toThrow('intermediate compatible')
    expect(() => signDesktopOffer({ ...offer(), compatibility: { ...offer().compatibility, homeProtocol: 2 as 1 } }, privateKey)).toThrow('compatibility')
  })
})

describe('offline Desktop queue and recovery', () => {
  it('stages two consecutive signed releases, reopens without acquisition and confirms only matching running health', async () => {
    const root = await directory()
    const first = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    expect((await store(root).reconcile()).state).toBe('ready')
    await store(root).beginHandoff(first.digest)
    expect((await store(root).reconcile()).state).toBe('recovery')
    await expect(store(root).beginHandoff(first.digest)).rejects.toThrow('explicit recovery')
    const firstHealth = await store(root, '2.0.0').reconcile()
    if (firstHealth.state !== 'health-required') throw new Error('Missing first health attempt')
    await expect(store(root).confirmHealthy(first.digest, firstHealth.attempt, async () => {})).rejects.toThrow('health')
    await store(root, '2.0.0').confirmHealthy(first.digest, firstHealth.attempt, async () => {})
    expect((await store(root, '2.0.0').reconcile()).state).toBe('empty')
    expect(await readFile(first.archive)).toEqual(appImage('2.0.0'))
    const second = await store(root, '2.0.0').stage(signDesktopOffer(offer(21, '3.0.0'), privateKey), async (path) => writeFile(path, appImage('3.0.0')))
    await store(root, '2.0.0').beginHandoff(second.digest)
    const secondHealth = await store(root, '3.0.0').reconcile()
    if (secondHealth.state !== 'health-required') throw new Error('Missing second health attempt')
    await store(root, '3.0.0').confirmHealthy(second.digest, secondHealth.attempt, async () => {})
    expect((await store(root, '3.0.0').reconcile()).state).toBe('empty')
    expect(await readFile(first.archive)).toEqual(appImage('2.0.0'))
  })

  it('persists replay protection across failed downloads and refuses same-sequence equivocation', async () => {
    const root = await directory()
    const old = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await expect(store(root).stage(signDesktopOffer(offer(21, '3.0.0'), privateKey), async (path) => { await writeFile(path, 'partial'); throw new Error('interrupted') })).rejects.toThrow('interrupted')
    expect((await store(root).reconcile()).state).toBe('recovery')
    await expect(store(root).beginHandoff(old.digest)).rejects.toThrow()
    await expect(store(root).stage(signDesktopOffer(offer(), privateKey), async () => {})).rejects.toThrow('stale')
    await expect(store(root).stage(signDesktopOffer({ ...offer(21, '3.0.0'), notes: 'equivocation' }, privateKey), async () => {})).rejects.toThrow('equivocated')
    expect((await readdir(store(root).directory)).some((name) => name.startsWith('quarantine-'))).toBe(true)
    const latest = await store(root).stage(signDesktopOffer(offer(21, '3.0.0'), privateKey), async (path) => writeFile(path, appImage('3.0.0')))
    expect((await store(root).reconcile()).state).toBe('ready')
    expect(latest.digest).not.toBe(old.digest)
  })

  it('does not queue partial or wrong bytes, and refuses corruption between staging and handoff', async () => {
    const root = await directory()
    const envelope = signDesktopOffer(offer(), privateKey)
    await expect(store(root).stage(envelope, async (path) => writeFile(path, 'partial'))).rejects.toThrow('size')
    expect((await store(root).reconcile()).state).toBe('empty')
    await expect(store(root).stage(envelope, async (path) => writeFile(path, appImage('not-the-target')))).rejects.toThrow('checksum')
    const staged = await store(root).stage(envelope, async (path) => writeFile(path, appImage('2.0.0')))
    await writeFile(staged.archive, appImage('corrupted-after-verification'))
    expect((await store(root).reconcile()).state).toBe('recovery')
    await expect(store(root).beginHandoff(staged.digest)).rejects.toThrow('checksum')
  })

  it('keeps a newer queue when confirming the previous running release and requires consent to retry an old return', async () => {
    const root = await directory()
    const first = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await store(root).beginHandoff(first.digest)
    const stale = await store(root, '2.0.0').reconcile()
    if (stale.state !== 'health-required') throw new Error('Missing stale health attempt')
    await store(root).beginHandoff(first.digest, { explicitRetry: true })
    const newer = await store(root, '2.0.0').stage(signDesktopOffer(offer(21, '3.0.0'), privateKey), async (path) => writeFile(path, appImage('3.0.0')))
    const health = await store(root, '2.0.0').reconcile()
    if (health.state !== 'health-required') throw new Error('Missing health attempt')
    await expect(store(root, '2.0.0').confirmHealthy(first.digest, stale.attempt, async () => {})).rejects.toThrow('health')
    await store(root, '2.0.0').confirmHealthy(first.digest, health.attempt, async () => {})
    const recovered = await store(root, '2.0.0').reconcile()
    expect(recovered.state).toBe('ready')
    if (recovered.state !== 'ready') throw new Error('Missing newer verified queue')
    expect(recovered.update.digest).toBe(newer.digest)
    await expect(store(root, '2.0.0').discover(signDesktopOffer(offer(), privateKey))).rejects.toThrow('stale')
  })

  it('serves only the verified local manifest and complete bytes, with no outside URL or differential path', async () => {
    const root = await directory()
    const update = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    for (const platform of ['windows', 'macos'] as const) {
      const local = await openLocalUpdateFeed({ ...update, offer: { ...update.offer, platform } })
      try {
        const endpoint = platform === 'macos' ? local.url : `${local.url}/latest.yml`
        const document = await (await fetch(endpoint)).json() as { url?: string; files?: { url: string; size: number; sha512: string }[]; name?: string; version?: string }
        const archive = platform === 'macos' ? document.url! : `${local.url}/${document.files![0]!.url}`
        expect(new URL(archive).origin).toBe(new URL(local.url).origin)
        expect(document.name ?? document.version).toBe('2.0.0')
        expect((await fetch(`${new URL(local.url).origin}/outside`)).status).toBe(404)
        expect((await fetch(archive, { method: 'POST' })).status).toBe(405)
        expect((await fetch(`${archive}.blockmap`)).status).toBe(404)
        const bytes = Buffer.from(await (await fetch(archive)).arrayBuffer())
        expect(bytes).toEqual(appImage('2.0.0'))
        if (platform === 'windows') expect(document.files![0]!.sha512).toBe(createHash('sha512').update(bytes).digest('base64'))
        await expect(local.delivered).resolves.toBe(true)
      } finally { await local.close() }
    }
  })

  it('preserves corrupt and locked journal state without handing off or resetting release history', async () => {
    const root = await directory()
    const updater = store(root)
    await mkdir(updater.directory, { recursive: true })
    const journal = join(updater.directory, 'journal.json')
    await writeFile(journal, '{broken')
    expect((await updater.reconcile()).state).toBe('recovery')
    await expect(updater.stage(signDesktopOffer(offer(), privateKey), async () => {})).rejects.toThrow('unreadable')
    expect(await readFile(journal, 'utf8')).toBe('{broken')
    await rm(journal)
    await mkdir(journal)
    expect((await updater.reconcile()).state).toBe('recovery')
    await expect(updater.stage(signDesktopOffer(offer(), privateKey), async () => {})).rejects.toThrow('unreadable')
  })
})

describe.skipIf(process.platform !== 'linux')('AppImage atomic replacement', () => {
  it('defers instead of waiting for an in-flight discovery request', async () => {
    const root = await directory()
    await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await store(root).setAutomaticInstall(true)
    let respond!: () => void
    let requested!: () => void
    const incoming = new Promise<void>((resolve) => { requested = resolve })
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(request.url!)
      respond = () => response.writeHead(503).end()
      requested()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated feed')
    const shell = shellUpdater(root, `http://127.0.0.1:${address.port}`)
    let checking: Promise<unknown> | undefined
    try {
      await shell.start()
      checking = shell.check()
      await incoming
      let actions = 0
      expect(await shell.installOnStartup(async () => { actions++ })).toBe(false)
      expect(actions).toBe(0)
      expect(requests).toEqual(['/desktop-stable-linux-x64.json'])
      respond()
      await expect(checking).resolves.toMatchObject({ state: 'ready' })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await checking
    }
  })

  it('requires opt-in before startup and never repeats a durable automatic handoff after a crash or queue refresh', async () => {
    const root = await directory()
    const envelope = signDesktopOffer(offer(), privateKey)
    const queued = await store(root).stage(envelope, async (path) => writeFile(path, appImage('2.0.0')))
    const disabled = shellUpdater(root)
    let unexpectedActions = 0
    const unexpected = async () => { unexpectedActions++ }
    expect(await disabled.installOnStartup(unexpected)).toBe(false)
    await disabled.setAutomaticInstall(true)
    expect(await disabled.installOnStartup(unexpected)).toBe(false)
    expect((await store(root).reconcile()).state).toBe('ready')
    const shell = shellUpdater(root)
    let actions = 0
    expect(await shell.installOnStartup(async (update, record) => {
      actions++
      expect(update.digest).toBe(queued.digest)
      await record()
      // Simulate a crash or rejected native activation after durable recording.
      throw new Error('Native activation interrupted')
    })).toBe(false)
    expect(actions).toBe(1)
    const first = await store(root, '2.0.0').reconcile()
    if (first.state !== 'health-required') throw new Error('Missing durable handoff')
    await store(root).stage(envelope, async () => { throw new Error('Refresh must keep complete bytes') })
    expect(await shell.installOnStartup(unexpected)).toBe(false)
    const reopened = shellUpdater(root)
    expect(await reopened.installOnStartup(unexpected)).toBe(false)
    expect(unexpectedActions).toBe(0)
    expect(await store(root, '2.0.0').reconcile()).toEqual(first)
    await expect(reopened.install(async (_update, record) => { await record() })).resolves.toMatchObject({ state: 'installing' })
    const retried = await store(root, '2.0.0').reconcile()
    if (retried.state !== 'health-required') throw new Error('Missing manual retry')
    expect(retried.attempt).not.toBe(first.attempt)
    expect(await readFile(queued.archive)).toEqual(appImage('2.0.0'))
  })

  it('defers an unsafe startup without consuming the queue and reports success only after the handoff action completes', async () => {
    const root = await directory()
    const queued = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await store(root).setAutomaticInstall(true)
    const shell = shellUpdater(root)
    expect(await shell.installOnStartup(async () => { throw new Error('An owned process is still busy') })).toBe(false)
    expect(shell.status).toMatchObject({ state: 'blocked', detail: 'An owned process is still busy' })
    expect((await store(root).reconcile()).state).toBe('ready')
    let repeatedActions = 0
    expect(await shell.installOnStartup(async () => { repeatedActions++ })).toBe(false)
    expect(repeatedActions).toBe(0)
    expect(await shellUpdater(root).installOnStartup(async () => {})).toBe(false)
    expect((await store(root).reconcile()).state).toBe('ready')
    const reopened = shellUpdater(root)
    let release!: () => void
    let recorded!: () => void
    const completed = new Promise<void>((resolve) => { release = resolve })
    const handoff = new Promise<void>((resolve) => { recorded = resolve })
    let returned = false
    const installing = reopened.installOnStartup(async (_update, record) => { await record(); recorded(); await completed })
      .then((result) => { returned = true; return result })
    await handoff
    expect(returned).toBe(false)
    expect(await reopened.installOnStartup(async () => { repeatedActions++ })).toBe(false)
    expect(repeatedActions).toBe(0)
    release()
    expect(await installing).toBe(true)
    expect((await store(root, '2.0.0').reconcile()).state).toBe('health-required')
    expect(await readFile(queued.archive)).toEqual(appImage('2.0.0'))
  })

  it.each(['corrupted', 'replaced', 'disabled'] as const)('revalidates the startup queue and preference before recording: %s', async (change) => {
    const root = await directory()
    const queued = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await store(root).setAutomaticInstall(true)
    const shell = shellUpdater(root)
    await shell.start()
    let records = 0
    expect(await shell.installOnStartup(async (_update, record) => {
      if (change === 'corrupted') await writeFile(queued.archive, appImage('changed'))
      else if (change === 'replaced') await store(root).stage(signDesktopOffer(offer(21, '3.0.0'), privateKey), async (path) => writeFile(path, appImage('3.0.0')))
      else await shell.setAutomaticInstall(false)
      await record()
      records++
    })).toBe(false)
    expect(records).toBe(0)
    const journal = JSON.parse(await readFile(join(store(root).directory, 'journal.json'), 'utf8'))
    expect(journal.attempt).toBeUndefined()
    expect(journal.queued.version).toBe(change === 'replaced' ? '3.0.0' : '2.0.0')
  })

  it('retains health until a matching build and attempt report a live project, without discovery or automatic handoff', async () => {
    const root = await directory()
    const first = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    await store(root).beginHandoff(first.digest)
    const options = { target: { channel: null, allowPrerelease: false, allowDowngrade: false,
      autoDownload: false, autoInstallOnAppQuit: false, disableWebInstaller: true, disableDifferentialDownload: true, setFeedURL() { throw new Error('Unexpected discovery') } },
      currentVersion: '2.0.0', installedExecutable: process.execPath, installedCommit: offer().commit, packaged: true,
      offerPolicy: policy('2.0.0'), dataDirectory: root, updateFeed: undefined }
    const mismatch = new ShellUpdater({ ...options, installedCommit: 'd'.repeat(40) })
    expect(await mismatch.start()).toMatchObject({ state: 'failed' })
    expect(mismatch.status.healthAttempt).toBeUndefined()
    expect((await mismatch.check()).state).toBe('failed')
    expect((await mismatch.install()).state).toBe('failed')
    const shell = new ShellUpdater(options)
    const health = await shell.start()
    expect(health.state).toBe('health-required')
    const attempt = health.healthAttempt!
    expect(await shell.check()).toEqual(health)
    expect(await shell.install()).toEqual(health)
    await expect(shell.reportHealth('00000000-0000-4000-8000-000000000000', async () => {})).rejects.toThrow('not pending')
    await expect(shell.reportHealth(attempt, async () => { throw new Error('Project document changed') })).rejects.toThrow('document changed')
    expect(await new ShellUpdater(options).start()).toEqual(health)
    await shell.reportHealth(attempt, async () => {})
    expect(shell.status).toMatchObject({ state: 'current' })
    expect(shell.status.healthAttempt).toBeUndefined()
    expect((await store(root, '2.0.0').reconcile()).state).toBe('empty')
    await expect(shell.reportHealth(attempt, async () => {})).rejects.toThrow('not pending')
    expect(await readFile(first.archive)).toEqual(appImage('2.0.0'))
  })

  it('checks metadata without payloads, revalidates approval, honors independent preferences and reopens the queue offline', async () => {
    const root = await directory()
    let envelope = canonicalDesktopJson(offer())
    let corrupt = true
    const requests: string[] = []
    const server = createServer((request, response) => {
      requests.push(request.url!)
      if (request.url === '/desktop-stable-linux-x64.json') response.end(envelope)
      else if (request.url === '/Dinkster-2.0.0-linux-x86_64.AppImage') response.end(appImage('2.0.0'))
      else if (request.url === '/Dinkster-3.0.0-linux-x86_64.AppImage') response.end(appImage(corrupt ? 'wrong' : '3.0.0'))
      else response.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing isolated feed')
    const options = { target: { channel: null, allowPrerelease: false, allowDowngrade: false,
      autoDownload: false, autoInstallOnAppQuit: false, disableWebInstaller: true, disableDifferentialDownload: true, setFeedURL() {} },
      currentVersion: '1.0.0', installedExecutable: process.execPath, packaged: true,
      offerPolicy: policy(), dataDirectory: root, updateFeed: `http://127.0.0.1:${address.port}` }
    const shell = new ShellUpdater(options)
    try {
      await store(root).setAutomaticInstall(true)
      await expect(shell.start()).resolves.toMatchObject({ state: 'idle' })
      expect(requests).toEqual([])
      await expect(shell.check()).resolves.toMatchObject({ state: 'failed' })
      expect(requests).toEqual(['/desktop-stable-linux-x64.json'])
      envelope = signDesktopOffer(offer(), privateKey)
      const reviewed = await shell.check()
      expect(reviewed).toMatchObject({ state: 'available', version: '2.0.0', totalBytes: 128, checkedAt: expect.any(String) })
      expect(requests.filter(path => path.endsWith('.AppImage'))).toEqual([])
      expect((await store(root).reconcile()).state).toBe('empty')
      await shell.setAutomaticDownload(false)
      await shell.checkAutomatically()
      expect(requests.filter(path => path.endsWith('.AppImage'))).toEqual([])
      await shell.setAutomaticChecks(false)
      const count = requests.length
      await shell.checkAutomatically()
      expect(requests).toHaveLength(count)
      const reopened = new ShellUpdater(options)
      await reopened.start()
      expect(reopened.automaticChecks).toBe(false)
      expect(reopened.automaticDownload).toBe(false)
      expect(reopened.automaticInstall).toBe(true)
      // Manual checks and explicitly approved downloads still work with automation off.
      envelope = signDesktopOffer(offer(21, '3.0.0'), privateKey)
      await expect(shell.download(reviewed.offerSha256!)).resolves.toMatchObject({ state: 'available', version: '3.0.0', detail: expect.stringContaining('changed') })
      expect(requests.filter(path => path.endsWith('.AppImage'))).toEqual([])
      const latest = await shell.check()
      await expect(shell.download(latest.offerSha256!)).resolves.toMatchObject({ state: 'failed' })
      expect((await store(root).reconcile()).state).toBe('empty')
      corrupt = false
      await expect(shell.download(latest.offerSha256!)).resolves.toMatchObject({ state: 'ready', version: '3.0.0' })
      expect(requests.at(-1)).toBe('/Dinkster-3.0.0-linux-x86_64.AppImage')
      await shell.check()
      expect(requests.filter(path => path.endsWith('.AppImage'))).toHaveLength(2)
      // The default automatic-download setting applies only to automatic checks.
      const automatic = new ShellUpdater({ ...options, dataDirectory: await directory() })
      await automatic.start()
      expect(automatic.automaticChecks).toBe(true)
      expect(automatic.automaticDownload).toBe(true)
      expect(automatic.automaticInstall).toBe(false)
      envelope = signDesktopOffer(offer(), privateKey)
      await automatic.checkAutomatically()
      expect(automatic.status.state).toBe('ready')
      expect(requests.at(-1)).toBe('/Dinkster-2.0.0-linux-x86_64.AppImage')
      let automaticActions = 0
      expect(await shell.installOnStartup(async () => { automaticActions++ })).toBe(false)
      expect(automaticActions).toBe(0)
      await expect(shell.install(async () => { throw new Error('Restart postponed') })).resolves.toMatchObject({ state: 'blocked', detail: 'Restart postponed' })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await expect(shell.check()).resolves.toMatchObject({ state: 'ready', version: '3.0.0', releaseNotes: offer().notes })
    await expect(new ShellUpdater(options).start()).resolves.toMatchObject({ state: 'ready' })
  })

  it('keeps the old executable through preparation, replaces atomically and restores without touching user files', async () => {
    const root = await directory()
    const installed = join(root, 'Dinkster.AppImage')
    const userFile = join(root, 'project.json')
    await writeFile(installed, appImage('1.0.0'), { mode: 0o751 })
    await writeFile(userFile, 'user edits')
    const update = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    const journal = await prepareAppImageSwap(update, installed)
    expect(await readFile(installed)).toEqual(appImage('1.0.0'))
    await store(root).beginHandoff(update.digest)
    await activateAppImageSwap(journal)
    expect(await readFile(installed)).toEqual(appImage('2.0.0'))
    expect((await lstat(installed)).mode & 0o777).toBe(0o751)
    await expect(activateAppImageSwap(journal)).rejects.toThrow('consumed')
    await restoreAppImageSwap(journal)
    await restoreAppImageSwap(journal)
    expect(await readFile(installed)).toEqual(appImage('1.0.0'))
    expect(await readFile(userFile, 'utf8')).toBe('user edits')
  })

  it('recovers a rename-before-journal interruption and refuses an unrelated replacement', async () => {
    const root = await directory()
    const installed = join(root, 'Dinkster.AppImage')
    await writeFile(installed, appImage('1.0.0'), { mode: 0o755 })
    const update = await store(root).stage(signDesktopOffer(offer(), privateKey), async (path) => writeFile(path, appImage('2.0.0')))
    const journal = await prepareAppImageSwap(update, installed)
    const prepared = JSON.parse(await readFile(journal, 'utf8'))
    // The OS rename can finish before the next durable journal write.
    await rename(prepared.next, installed)
    await restoreAppImageSwap(journal)
    expect(await readFile(installed)).toEqual(appImage('1.0.0'))
    await writeFile(installed, appImage('someone-elses-app'))
    await expect(restoreAppImageSwap(journal)).rejects.toThrow('unrelated executable')
    expect(await readFile(installed)).toEqual(appImage('someone-elses-app'))
  })
})
