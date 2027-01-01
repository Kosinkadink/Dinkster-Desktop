import { createHash, sign } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { canonicalDesktopJson, desktopKeyId } from '../src/desktop-offer.js'
import { LauncherSelection } from '../src/launcher-tools.js'

// Fixture authority and transport exist only in this test process.
const authority = vi.hoisted(async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicHex: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex') }
})
const transport = vi.hoisted(() => ({ origin: '' }))
vi.mock('../src/desktop-offer.js', async (original) => {
  const actual = await original<typeof import('../src/desktop-offer.js')>()
  const { publicHex } = await authority
  return { ...actual, DESKTOP_OFFER_KEYS: { [actual.desktopKeyId(publicHex)]: publicHex } }
})
vi.mock('../src/io.js', async (original) => {
  const actual = await original<typeof import('../src/io.js')>()
  return { ...actual, download: (...args: Parameters<typeof actual.download>) => {
    args[0] = args[0].replace('https://tools.example.test', transport.origin)
    return actual.download(...args)
  } }
})

it.skipIf(!['linux', 'win32'].includes(process.platform))('only acquires the reviewed native manager on approval, retains it after Later, and preserves a newer confirmed manager across Desktop upgrades', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dinkster-manager-approval-'))
  const { privateKey, publicHex } = await authority
  const keyId = desktopKeyId(publicHex)
  const native = process.platform === 'win32' ? 'windows-x86_64' : 'linux-x86_64'
  // A real ZIP containing inert interpreter files. Neither is executed.
  const zip = Buffer.from('UEsDBBQAAAAAAAAAIQDuQOUFBwAAAAcAAAASAAAAcHl0aG9uL2Jpbi9weXRob24zZml4dHVyZVBLAwQUAAAAAAAAACEA7kDlBQcAAAAHAAAAEQAAAHB5dGhvbi9weXRob24uZXhlZml4dHVyZVBLAQIUAxQAAAAAAAAAIQDuQOUFBwAAAAcAAAASAAAAAAAAAAAAAADtgQAAAABweXRob24vYmluL3B5dGhvbjNQSwECFAMUAAAAAAAAACEA7kDlBQcAAAAHAAAAEQAAAAAAAAAAAAAA7YE3AAAAcHl0aG9uL3B5dGhvbi5leGVQSwUGAAAAAAIAAgB/AAAAbQAAAAAA', 'base64')
  const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
  const files = new Map<string, string | Buffer>()
  const channel = (version: string) => {
    const manifest = JSON.stringify({ format: 'dinkster.tools/1', repository: 'Kosinkadink/Dinkster', commit: 'b'.repeat(40),
      version, builtAt: '2026-12-27T00:00:00Z', label: `2026-12-27-${version}`,
      artifacts: ['windows-x86_64', 'linux-x86_64', 'macos-arm64'].map(platform => ({ name: `dinkster-tools-${platform}.zip`, size: platform === native ? zip.length : 500, sha256: hash(zip) })) })
    const sha256 = hash(manifest)
    const label = `2026-12-27-${version}-${sha256.slice(0, 8)}`
    const release = `https://tools.example.test/tools/${label}`
    const signed = { format: 'dinkster.channel/1', channel: 'stable', minimumDesktopVersion: '0.2.9',
      tools: { label, sha256, release, manifest: `${release}/tools-manifest.json` } }
    const envelope = canonicalDesktopJson({ signed, signatures: [{ keyId,
      signature: sign(null, Buffer.from(canonicalDesktopJson(signed)), privateKey).toString('base64') }] })
    files.set(`/tools/${label}/tools-manifest.json`, manifest)
    files.set(`/tools/${label}/dinkster-tools-${native}.zip`, zip)
    return { envelope, sha256, label }
  }
  let offered = channel('0.0.20')
  let offline = false
  const requests: string[] = []
  const server = createServer((request, response) => {
    requests.push(request.url!)
    if (offline) return response.writeHead(503).end()
    const bytes = request.url === '/stable.json' ? offered.envelope : files.get(request.url!)
    if (bytes === undefined) response.writeHead(404).end()
    else response.end(bytes)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture server')
  transport.origin = `http://127.0.0.1:${address.port}`
  const select = async () => {
    const response = await fetch(`${transport.origin}/stable.json`)
    if (!response.ok) throw new Error('Offline')
    return response.text()
  }
  const notify = () => {}
  const revalidate = async () => {}
  const unexpectedRestart = async () => { throw new Error('Unexpected restart') }
  const bundled = '2026-12-24-0.0.19-aaaaaaaa'
  const manager = new LauncherSelection(root, '0.2.10', bundled)
  try {
    await Promise.all([manager.check(select, notify), manager.check(select, notify)])
    const reviewed = manager.status(true)
    expect(reviewed).toMatchObject({ ownership: 'owned', state: 'available', runningVersion: '0.0.19', version: '0.0.20',
      detail: expect.stringContaining('project software and data stay unchanged'), checkedAt: expect.any(String) })
    expect(manager.status(false)).toEqual({ ownership: 'external', state: 'adopted', runningVersion: '',
      restartBlockedReason: 'This Home was started outside Desktop. Update it from the host that started it.' })
    expect(reviewed.totalBytes).toBe(zip.length)
    expect(requests).toEqual(['/stable.json', `/tools/${offered.label}/tools-manifest.json`])
    await expect(manager.downloadAndRestart('a'.repeat(64), select, unexpectedRestart, notify, revalidate)).rejects.toThrow('Review')
    offered = channel('0.0.21')
    await expect(manager.downloadAndRestart(reviewed.offerSha256!, select, unexpectedRestart, notify, revalidate)).rejects.toThrow('changed')
    expect(requests.every(path => path === '/stable.json' || path.endsWith('/tools-manifest.json'))).toBe(true)
    await manager.check(select, notify)
    expect(manager.status(true, offered.sha256)).toMatchObject({ state: 'bundled', version: '0.0.21' })
    expect(manager.status(true, offered.sha256).offerSha256).toBeUndefined()
    await manager.check(select, notify)
    const approved = manager.status(true).offerSha256!
    await expect(manager.downloadAndRestart(approved, select, unexpectedRestart, notify, revalidate,
      () => offered.sha256)).rejects.toThrow('changed')
    expect(requests.filter(path => path.endsWith('.zip'))).toEqual([])
    await manager.check(select, notify)
    await expect(manager.downloadAndRestart(approved, select, unexpectedRestart, notify,
      async () => { throw new Error('Owner changed') })).rejects.toThrow('Owner changed')
    expect(requests.filter(path => path.endsWith('.zip'))).toEqual([])
    offline = true
    await expect(manager.check(select, notify)).rejects.toThrow('Offline')
    expect(manager.status(true)).toMatchObject({ state: 'available', version: '0.0.21', lastCheckError: expect.any(String) })
    offline = false
    await expect(manager.downloadAndRestart(approved, select, async () => { throw new Error('Later') }, notify, revalidate)).rejects.toThrow('Later')
    expect(manager.status(true)).toMatchObject({ state: 'blocked', lastRestartError: 'Later' })
    expect(requests.filter(path => path.endsWith('.zip'))).toHaveLength(1)
    expect(await manager.pendingRestart()).toBe(false)
    await manager.downloadAndRestart(approved, select, async (_digest, version, approve) => {
      expect(version).toBe('0.0.21')
      await approve()
    }, notify, revalidate)
    expect(manager.status(true).lastRestartError).toBeUndefined()
    expect(requests.filter(path => path.endsWith('.zip'))).toHaveLength(1)
    expect(await manager.pendingRestart()).toBe(true)
    const reopened = new LauncherSelection(root, '0.2.10', bundled)
    const selected = await reopened.startup(error => { throw error })
    expect(selected?.tools).toMatchObject({ label: offered.label, sha256: offered.sha256, release: `https://tools.example.test/tools/${offered.label}` })
    expect(hash(await readFile(selected!.tools.manifest))).toBe(offered.sha256)
    await reopened.confirm(reopened.attempt!)
    // A newer app's older bundled manager must not replace confirmed compatible tools.
    const desktopUpgrade = new LauncherSelection(root, '0.2.11', '2026-12-27-0.0.20-bbbbbbbb')
    expect((await desktopUpgrade.startup(error => { throw error }))?.label).toBe(offered.label)
    expect(desktopUpgrade.status(true).runningVersion).toBe('0.0.21')
    await desktopUpgrade.check(select, notify)
    expect(desktopUpgrade.status(true).state).toBe('current')
    expect(requests.filter(path => path.endsWith('.zip'))).toHaveLength(1)
    offered = channel('0.0.22')
    await desktopUpgrade.check(select, notify)
    await desktopUpgrade.downloadAndRestart(desktopUpgrade.status(true).offerSha256!, select,
      async (_digest, _version, approve) => approve(), notify, revalidate)
    const unconfirmed = new LauncherSelection(root, '0.2.11', '2026-12-27-0.0.20-bbbbbbbb')
    expect((await unconfirmed.startup(error => { throw error }))?.label).toBe(offered.label)
    const rollback = new LauncherSelection(root, '0.2.11', '2026-12-27-0.0.20-bbbbbbbb')
    const diagnostics: unknown[] = []
    await rollback.startup(error => diagnostics.push(error))
    expect(diagnostics).toHaveLength(1)
    expect(rollback.status(true).runningVersion).toBe('0.0.21')
    expect(rollback.attempt).toBeUndefined()
    expect(requests.filter(path => path.endsWith('.zip'))).toHaveLength(2)
    expect(requests.filter(path => path.endsWith('.zip')).every(path => path.endsWith(`dinkster-tools-${native}.zip`))).toBe(true)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
