import { execFile } from 'node:child_process'
import { lstat, mkdir, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { open as openZip, type Entry, type ZipFile } from 'yauzl'
import { verifyAppImage } from './appimage-update.js'
import type { LocalDesktopUpdate } from './desktop-update-store.js'
import { verifyMacApp } from './mac-update.js'

const execute = promisify(execFile)

async function quarantineDownload(path: string): Promise<void> {
  const { stdout } = await execute('/usr/bin/xattr', [path], { timeout: 10_000 })
  if (stdout.split('\n').includes('com.apple.quarantine')) return
  await execute('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0083;${Math.floor(Date.now() / 1000).toString(16)};Dinkster;`, path], { timeout: 10_000 })
}

export async function verifyWindowsExecutable(path: string, expectedPublisher?: string): Promise<string> {
  if (process.platform !== 'win32' || !isAbsolute(path) || !(await lstat(path)).isFile()) throw new Error('Windows update verification requires a native regular executable')
  const systemRoot = process.env['SystemRoot']
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows system tools are unavailable')
  const { stdout } = await execute(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:DINKSTER_VERIFY_FILE; if($s.Status -ne 'Valid' -or $null -eq $s.SignerCertificate -or $null -eq $s.TimeStamperCertificate){throw 'Untrusted or untimestamped executable'}; $s.SignerCertificate.Subject | ConvertTo-Json -Compress",
  ], { timeout: 120_000, maxBuffer: 64 * 1024, windowsHide: true,
    env: { SystemRoot: systemRoot, PATH: join(systemRoot, 'System32'), DINKSTER_VERIFY_FILE: path } })
  const publisher: unknown = JSON.parse(stdout.trim())
  if (typeof publisher !== 'string' || !publisher || (expectedPublisher !== undefined && publisher !== expectedPublisher)) throw new Error('Windows update publisher differs from the installed app')
  return publisher
}

async function extractMacCandidate(update: LocalDesktopUpdate): Promise<string> {
  const candidateRoot = join(update.directory, 'mac-candidate')
  try {
    if (!(await lstat(candidateRoot)).isDirectory()) throw new Error('Mac candidate storage must not be a link')
    return join(candidateRoot, 'Dinkster.app')
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const zip = await new Promise<ZipFile>((resolve, reject) => openZip(update.archive, { lazyEntries: true, strictFileNames: true }, (error, file) => error || !file ? reject(error ?? new Error('Mac ZIP is unavailable')) : resolve(file)))
  const entries = new Set<string>()
  let expanded = 0
  // Validate paths and links before invoking ditto, which preserves Apple's
  // resource metadata and quarantine that a generic ZIP extractor discards.
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject)
    zip.on('end', resolve)
    zip.on('entry', (entry: Entry) => { void (async () => {
      const name = entry.fileName.normalize('NFC').replace(/\/$/, '').toLowerCase()
      const components = entry.fileName.replace(/\/$/, '').split('/')
      const metadata = components[0] === '__MACOSX'
      if (entries.has(name) || entries.size >= 100_000 || components.some((part) => !part || part === '.' || part === '..')
        || /[\\\x00]/.test(entry.fileName)
        || !(components[0] === 'Dinkster.app' || (metadata && (components.length === 1 || components[1] === 'Dinkster.app' || components[1] === '._Dinkster.app')))) throw new Error('Mac ZIP has duplicate or unexpected app entries')
      entries.add(name)
      expanded += entry.uncompressedSize
      if (!Number.isSafeInteger(expanded) || expanded > Math.min(update.offer.size * 100, 16 * 1024 ** 3)) throw new Error('Mac ZIP exceeds its expansion limit')
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000
      if (![0, 0o100000, 0o040000, 0o120000].includes(kind) || (entry.externalFileAttributes >>> 16) & 0o7000) throw new Error('Mac ZIP contains privileged or unsupported files')
      if (kind === 0o120000) {
        if (metadata || entry.uncompressedSize > 4096) throw new Error('Mac ZIP has an invalid link')
        const stream = await new Promise<import('node:stream').Readable>((resolveStream, rejectStream) => zip.openReadStream(entry, (error, value) => error || !value ? rejectStream(error ?? new Error('Mac ZIP link is unavailable')) : resolveStream(value)))
        const chunks: Buffer[] = []
        for await (const chunk of stream) chunks.push(Buffer.from(chunk))
        const target = Buffer.concat(chunks).toString('utf8')
        // Parent traversal through another link can escape even when a lexical
        // path normalization looks internal. Refuse it before extraction.
        if (!target || target.startsWith('/') || /[\\\x00]/.test(target) || target.split('/').includes('..')) throw new Error('Mac ZIP has a link requiring manual review')
      }
      zip.readEntry()
    })().catch((error) => { zip.close(); reject(error) }) })
    zip.readEntry()
  })
  // Network acquisition is not a browser download. Mark new payloads as
  // quarantined rather than relying on a missing transport xattr.
  await quarantineDownload(update.archive)
  await mkdir(candidateRoot)
  await execute('/usr/bin/ditto', ['-x', '-k', '--rsrc', '--extattr', '--qtn', update.archive, candidateRoot], {
    timeout: 120_000, maxBuffer: 64 * 1024,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' },
  })
  if ((await readdir(candidateRoot)).some((name) => name !== 'Dinkster.app' && name !== '__MACOSX')) throw new Error('Mac ZIP must contain one Dinkster app')
  await quarantineDownload(join(candidateRoot, 'Dinkster.app'))
  return join(candidateRoot, 'Dinkster.app')
}

export async function verifyPlatformUpdate(update: LocalDesktopUpdate, installed: { executable: string; version: string; macApp?: string }): Promise<void> {
  if (update.offer.platform === 'linux' && process.platform === 'linux') {
    await verifyAppImage(update.archive)
  } else if (update.offer.platform === 'windows' && process.platform === 'win32') {
    const publisher = await verifyWindowsExecutable(installed.executable)
    if (publisher !== update.offer.publisher.identity) throw new Error('The Windows offer names a different installed publisher')
    await verifyWindowsExecutable(update.archive, publisher)
  } else if (update.offer.platform === 'macos' && process.platform === 'darwin' && installed.macApp) {
    const team = await verifyMacApp(installed.macApp, installed.version)
    if (team !== update.offer.publisher.identity) throw new Error('The Mac offer names a different installed team')
    await verifyMacApp(await extractMacCandidate(update), update.offer.version, team)
  } else throw new Error('Desktop update requires its native platform verifier')
}
