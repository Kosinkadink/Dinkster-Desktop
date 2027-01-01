import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { desktopHandoff } from '../../../scripts/desktop-handoff.mjs'
import { verifyReleaseOffers, writeInstallerChecksums } from '../../../scripts/desktop-offer.mjs'
import { macHops } from '../../e2e/scripts/verify-mac-hops.mjs'
import frontend from '../../../scripts/frontend-release.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }
import tools from '../src/environment-tools-release.json' with { type: 'json' }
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
  it('promotes the sealed Mac pair only with separate approvals for the ZIP and DMG', async () => {
    const root = await directory()
    const zip = Buffer.from('updater\nZIP')
    const dmg = Buffer.from('manual image')
    const file = (extension: string, bytes: Buffer) => ({
      archive: `Dinkster-${pkg.version}-macos-arm64.${extension}`, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      apple: { status: 'Accepted', id: randomUUID(), submittedSha256: 'b'.repeat(64) },
    })
    const team = 'ABC1234567'
    const mac = { ...file('zip', zip), dmg: file('dmg', dmg), version: pkg.version, frontend, tools,
      repository: 'Kosinkadink/Dinkster-Desktop', commit: 'a'.repeat(40), platform: { os: 'macos', arch: 'arm64' },
      team, signer: `Developer ID Application: Fixture (${team})`, signed: true, notarized: true }
    await writeFile(join(root, 'desktop-macos-release.json'), JSON.stringify(mac))
    await writeFile(join(root, 'native-inventory.json'), '{}')
    await writeFile(join(root, mac.archive), zip)
    await writeFile(join(root, mac.dmg.archive), dmg)
    const env = { ...process.env, MAC_TEAM: team, GITHUB_SHA: mac.commit, DESKTOP_SOURCE_COMMIT: mac.commit,
      CANDIDATE_KEY: randomBytes(32).toString('base64'), APPROVED_SHA256: mac.sha256 }
    const candidate = (mode: string, folder: string, approved?: string) => execFileSync(process.execPath,
      ['../../scripts/mac-candidate.mjs', mode, join(root, 'candidate.bin'), folder],
      { stdio: 'pipe', env: { ...env, APPROVED_DMG_SHA256: approved } })
    const output = join(root, 'approved')
    candidate('seal', root)
    expect(() => candidate('promote', output, mac.sha256)).toThrow()
    await expect(lstat(output)).rejects.toMatchObject({ code: 'ENOENT' })
    candidate('promote', output, mac.dmg.sha256)
    expect(await readFile(join(output, mac.archive))).toEqual(zip)
    expect(await readFile(join(output, mac.dmg.archive))).toEqual(dmg)
  })

  it('checks each private Mac hop against its predecessor and the reviewed bytes', async () => {
    const root = await directory()
    const team = 'ABC1234567'
    const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
    const builds = []
    for (const [index, label] of ['A', 'B', 'C'].entries()) {
      const version = `1.${index}.0`
      const commit = label.toLowerCase().repeat(40)
      const archive = `Dinkster-${version}-macos-arm64.zip`
      const base = offer(20 + index, version)
      const row: DesktopOffer = { ...base, commit, platform: 'macos', arch: 'arm64', archive,
        publisher: { kind: 'apple-team', identity: team }, compatibility: { ...base.compatibility,
          minimumDesktop: index === 2 ? '1.1.0' : '1.0.0', frontend: { version: frontend.version, sha256: frontend.sha256 },
          tools: { manifestSha256: tools.manifest.sha256 } } }
      const folder = join(root, label, 'macos-release')
      await mkdir(folder, { recursive: true })
      const receipt = JSON.stringify({ ...row, platform: { os: 'macos', arch: 'arm64' }, team, signed: true, notarized: true, frontend, tools })
      await writeFile(join(folder, 'desktop-macos-release.json'), receipt)
      await writeFile(join(folder, archive), appImage(version))
      const pin = { version, commit, receiptSha256: hash(receipt), sha256: row.sha256 }
      if (!index) { builds.push(pin); continue }
      const path = join(root, label, 'offers', 'desktop-stable-macos-arm64.json')
      await mkdir(join(root, label, 'offers'))
      const envelope = signDesktopOffer(row, privateKey)
      await writeFile(path, envelope)
      builds.push({ ...pin, offerSha256: hash(envelope), release: row.release })
    }
    const check = () => macHops(root, { builds, team, channel: 'stable' }, keys)
    expect((await check()).map((step) => step.identity?.fromVersion)).toEqual([undefined, '1.0.0', '1.1.0'])
    await expect(macHops(root, { builds, team, channel: 'stable' })).rejects.toThrow(/signature/)
    const path = join(root, 'C', 'offers', 'desktop-stable-macos-arm64.json')
    const { signed } = JSON.parse(await readFile(path, 'utf8'))
    for (const release of [21, 22]) {
      const envelope = signDesktopOffer({ ...signed, release, compatibility: { ...signed.compatibility,
        minimumDesktop: release === 21 ? '1.1.0' : '1.2.0' } }, privateKey)
      await writeFile(path, envelope)
      Object.assign(builds[2]!, { release, offerSha256: hash(envelope) })
      await expect(check()).rejects.toThrow(release === 21 ? /Stale release/ : /intermediate/)
    }
    await writeFile(join(root, 'A', 'macos-release', 'Dinkster-1.0.0-macos-arm64.zip'), appImage('other'))
    await expect(check()).rejects.toThrow(/equal/)
  })

  it.each(['2.0.0', '2.0.0-rc.1', '0.2.10-rc.3', '0.2.10-rc.4'])('binds all signed offers to the same final %s archives and pins', async (version) => {
    const root = await directory()
    await mkdir(join(root, 'offers'))
    const channel = version.includes('-rc.') ? 'rc' : 'stable'
    const baseline = version === '0.2.10-rc.3'
    const base = offer(baseline ? 3 : 20, version)
    const compatibility = { ...base.compatibility,
      ...(version.startsWith('0.2.10-rc.') ? { minimumDesktop: '0.2.10-rc.3', maximumDesktopExclusive: null } : {}),
      frontend: { version: frontend.version, sha256: frontend.sha256 }, tools: { manifestSha256: tools.manifest.sha256 } }
    const linux: DesktopOffer = { ...base, channel, compatibility }
    const windows: DesktopOffer = { ...linux, platform: 'windows', archive: `Dinkster-${version}-Setup.exe`, publisher: { kind: 'authenticode', identity: 'CN=Fixture' } }
    const mac: DesktopOffer = { ...linux, platform: 'macos', arch: 'arm64', archive: `Dinkster-${version}-macos-arm64.zip`, publisher: { kind: 'apple-team', identity: 'ABC1234567' } }
    const path = (row: DesktopOffer) => join(root, 'offers', `desktop-${channel}-${row.platform}-${row.arch}.json`)
    for (const [folder, row] of [['release', windows], ['linux-release', linux], ['macos-release', mac]] as const) {
      await mkdir(join(root, folder))
      await writeFile(join(root, folder, row.archive), appImage(version))
      const receipt = row === windows ? { ...row, publisher: windows.publisher.identity }
        : { ...row, platform: { os: row.platform, arch: row.arch }, team: mac.publisher.identity }
      await writeFile(join(root, folder, `desktop-${folder}.json`), JSON.stringify({ ...receipt, frontend, tools }))
      await writeFile(path(row), signDesktopOffer(row, privateKey))
    }
    const sums = [windows, linux, mac].map(row => `${row.sha256}  ${row.archive}\n`).join('')
    const checksumPath = join(root, 'release/SHA256SUMS')
    await writeInstallerChecksums(root, base.commit, version)
    expect(await readFile(checksumPath, 'utf8')).toBe(sums)
    await expect(writeInstallerChecksums(root, base.commit, version)).rejects.toThrow(/EEXIST/)
    const check = () => verifyReleaseOffers(root, base.commit, version, keys)
    expect(await check()).toEqual([windows, linux, mac].map(path))
    await expect(verifyReleaseOffers(root, base.commit, version)).rejects.toThrow(/signature/)
    if (channel === 'stable') {
      const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
      const bundle = async (cwd: string, name: string, ...folders: string[]) => {
        const target = join(root, `${name}.zip`)
        execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `
import pathlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    for folder in sys.argv[2:]:
        for path in pathlib.Path(folder).rglob('*'):
            if path.is_file(): archive.write(path)
`, target, ...folders], { cwd })
        return hash(await readFile(target))
      }
      for (const name of ['release/latest.yml', 'linux-release/latest-linux.yml', `release/${windows.archive}.blockmap`]) {
        await writeFile(join(root, name), name)
      }
      const run = { workflow: '.github/workflows/prepare.yml', workflowCommit: 'c'.repeat(40), runId: 11, runAttempt: 2,
        artifactId: 21, artifactSha256: '' }
      const evidence = join(root, 'evidence')
      await mkdir(evidence)
      const observe = async (pin: typeof run, name: string, repo: string, binding = {}) => {
        const { runId, runAttempt, artifactId, artifactSha256 } = pin
        const repository = { full_name: repo, id: repo === base.repository ? 100 : 200 }
        const jobId = runId + 1000
        const status = { head_sha: pin.workflowCommit, run_attempt: runAttempt, status: 'completed', conclusion: 'success' }
        const save = (part: string, data: object) => writeFile(join(evidence, `${name}.${part}.json`), JSON.stringify(data))
        await save('run', { ...status, id: runId, path: pin.workflow, event: 'workflow_dispatch', repository, head_repository: repository })
        await save('job', { ...status, id: jobId, run_id: runId, url: `https://api.github.com/repos/${repo}/actions/jobs/${jobId}` })
        await save('upload', { jobId, runId, runAttempt, artifactId, artifactSha256, sourceCommit: base.commit, tag: `desktop-v${version}`, ...binding })
        await save('artifact', { id: artifactId, name, digest: `sha256:${artifactSha256}`, expired: false,
          expires_at: new Date(Date.now() + 60000).toISOString(), workflow_run: { id: runId, head_sha: pin.workflowCommit,
            repository_id: repository.id, head_repository_id: repository.id } })
      }
      const freeze = async (contents: string) => {
        await writeFile(checksumPath, contents)
        run.artifactSha256 = await bundle(root, 'desktop-release-assets', 'release', 'macos-release', 'linux-release')
        await observe(run, 'desktop-release-assets', base.repository)
        return desktopHandoff('prepare', root, root, { prepare: { ...run, jobId: 1011 } }, base.commit, version, evidence)
      }
      for (const invalid of ['fixture release/SHA256SUMS', `${windows.sha256}  ${windows.archive}\n`, sums.replace(mac.sha256, '0'.repeat(64)), sums.replace(mac.archive, linux.archive)]) {
        await expect(freeze(invalid)).rejects.toThrow(/SHA256SUMS/)
      }
      const prepared = await freeze(sums)
      await copyFile(join(prepared.root, 'prepare.json'), join(root, 'prepare.json'))
      const producer = { workflow: '.github/workflows/offers.yml', workflowCommit: 'd'.repeat(40), runId: 12, runAttempt: 1,
        artifactId: 22, artifactSha256: await bundle(join(root, 'offers'), 'desktop-offers', '.') }
      await observe(producer, 'desktop-offers', 'Kosinkadink/Dinkster', { channel, release: 20, prepareSha256: prepared.prepareSha256 })
      const counters = join(evidence, 'previous-releases.json')
      await writeFile(counters, JSON.stringify({ stable: 19, rc: 30 }))
      const files: Record<string, { size: number; sha256: string }> = {}
      for (const name of await readdir(join(root, 'offers'))) {
        const bytes = await readFile(join(root, 'offers', name))
        files[name] = { size: bytes.length, sha256: hash(bytes) }
      }
      const record = canonicalDesktopJson({ ...producer, repository: 'Kosinkadink/Dinkster', artifactName: 'desktop-offers',
        files, channel, release: 20, sourceCommit: base.commit, tag: `desktop-v${version}`, prepareSha256: prepared.prepareSha256 })
      await writeFile(join(root, 'offers.json'), record)
      const prepare = { ...run, jobId: 1011, recordSha256: prepared.prepareSha256 }
      const offers = { ...producer, jobId: 1012, release: 20, recordSha256: hash(record) }
      const resume = (a = prepare, b = offers) => desktopHandoff('resume', root, root, { prepare: a, offers: b }, base.commit, version, evidence, keys)
      const resumed = await resume()
      expect(await readFile(join(resumed.root, 'release', windows.archive))).toEqual(appImage(version))
      expect(await readFile(join(resumed.root, 'release/SHA256SUMS'), 'utf8')).toBe(sums)
      const publish = (pin = offers) => desktopHandoff('publish', root, root, { prepare, offers: pin }, base.commit, version, evidence, keys)
      await expect(publish({ ...offers, recordSha256: prepare.recordSha256 })).rejects.toThrow(/Unapproved transfer/)
      const staged = await publish()
      expect(await readFile(join(staged.root, 'offers', basename(path(linux))))).toEqual(await readFile(path(linux)))
      await expect(resume({ ...prepare, runId: 13 })).rejects.toThrow(/approved run/)
      await expect(resume(prepare, { ...offers, artifactId: 23 })).rejects.toThrow(/approved run/)
      for (const name of ['desktop-release-assets', 'desktop-offers']) {
        const path = join(evidence, `${name}.job.json`)
        const job = JSON.parse(await readFile(path, 'utf8'))
        await writeFile(path, JSON.stringify({ ...job, run_attempt: job.run_attempt + 1 }))
        await expect(resume()).rejects.toThrow()
        const uploadPath = join(evidence, `${name}.upload.json`)
        const upload = JSON.parse(await readFile(uploadPath, 'utf8'))
        const substitute = job.id + 100
        await writeFile(path, JSON.stringify({ ...job, id: substitute, url: job.url.replace(/\d+$/, String(substitute)) }))
        await writeFile(uploadPath, JSON.stringify({ ...upload, jobId: substitute }))
        await expect(resume()).rejects.toThrow(/approved job/)
        await writeFile(uploadPath, JSON.stringify(upload))
        await writeFile(path, JSON.stringify(job))
      }
      await writeFile(counters, JSON.stringify({ stable: 20, rc: 19 }))
      await expect(resume()).rejects.toThrow(/Stale/)
      await writeFile(counters, JSON.stringify({ stable: 19 }))
      await writeFile(join(root, 'desktop-offers.zip'), 'changed')
      await expect(resume()).rejects.toThrow(/Changed Actions ZIP/)
    }
    for (const row of [windows, linux, mac]) {
      await writeFile(path(row), signDesktopOffer({ ...row, compatibility: {
        ...compatibility, minimumDesktop: version.startsWith('0.2.10-rc.') ? '0.2.10-rc.2' : version,
      } }, privateKey))
    }
    await expect(check()).rejects.toThrow()
    for (const row of [windows, linux]) await writeFile(path(row), signDesktopOffer(row, privateKey))
    await writeFile(path(mac), signDesktopOffer({ ...mac, release: 21 }, privateKey))
    await expect(check()).rejects.toThrow(baseline ? /RC3 release counter/ : /Mixed/)
    await writeFile(path(mac), signDesktopOffer(mac, privateKey))
    await writeFile(join(root, 'release', windows.archive), appImage('replaced'))
    await expect(check()).rejects.toThrow()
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
    expect(await store(root).reconcile()).toMatchObject({ state: 'ready', requiresRetry: true })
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
        if (platform === 'windows') {
          expect((await fetch(`${endpoint}?noCache=1katmcec9`)).status).toBe(200)
          expect((await fetch(`${endpoint}.blockmap?noCache=1katmcec9`)).status).toBe(404)
        }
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
    expect(reopened.status).toMatchObject({ state: 'ready', version: '2.0.0', offerSha256: queued.digest })
    await reopened.checkAutomatically()
    expect(reopened.status).toMatchObject({ state: 'ready', offerSha256: queued.digest })
    expect(await reopened.installOnStartup(unexpected)).toBe(false)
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
