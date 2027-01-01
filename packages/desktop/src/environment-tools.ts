import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import extract from 'extract-zip'
import { download, sha256, verifyFile } from './io.js'

/** Inputs identify a verified independently published tools release. */
export interface EnvironmentToolsInput {
  readonly label?: string
  readonly manifest: string
  readonly sha256: string
  readonly release: string
  readonly cacheRoot?: string
  readonly platform?: 'linux'
  readonly mirrorReleases?: readonly string[]
}

function source(location: string): URL | string {
  if (isAbsolute(location)) return location
  const url = new URL(location)
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!loopback && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) throw new Error('tools inputs require an absolute path or credential-free HTTPS or loopback HTTP')
  return url
}

function releaseFile(release: string, name: string): string {
  const location = source(release)
  return typeof location === 'string' ? join(location, name) : new URL(name, `${location.href.replace(/\/$/, '')}/`).href
}

async function acquire(locations: string[], target: string, maximumBytes: number, sha256: string, exactSize = false): Promise<void> {
  const failures: Error[] = []
  for (const location of new Set(locations)) {
    try {
      const input = source(location)
      if (typeof input === 'string') {
        if ((await stat(input)).size > maximumBytes) throw new Error('tools input exceeds the declared size')
        await copyFile(input, target)
      } else await download(input.href, target, undefined, maximumBytes)
      if (exactSize && (await stat(target)).size !== maximumBytes) throw new Error('tools archive size mismatch')
      await verifyFile(target, sha256)
      return
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  throw new AggregateError(failures, `Environment tools acquisition failed: ${failures.map((failure) => failure.message).join('; ')}`)
}

type ToolsArtifact = { name: string; size: number; sha256: string }
type ToolsManifest = {
  format?: string
  repository?: string
  commit?: string
  version?: string
  builtAt?: string
  label?: string
  artifacts?: ToolsArtifact[]
}

function validArtifact(row: ToolsArtifact | undefined): row is ToolsArtifact {
  return !!row && typeof row.name === 'string' && Number.isSafeInteger(row.size) && row.size > 0 && /^[a-f0-9]{64}$/.test(row.sha256)
}

export function validateToolsManifest(manifest: ToolsManifest, manifestSha256: string, inputLabel: string | undefined): ToolsArtifact[] {
  if (!Array.isArray(manifest.artifacts)) throw new Error('unsupported tools manifest')
  if (manifest.format !== 'dinkster.tools/1'
    || manifest.repository !== 'Kosinkadink/Dinkster'
    || typeof manifest.commit !== 'string' || !/^[a-f0-9]{40}$/.test(manifest.commit)
    || typeof manifest.version !== 'string' || !/^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/.test(manifest.version)
    || typeof manifest.builtAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|\+00:00)$/.test(manifest.builtAt) || Number.isNaN(Date.parse(manifest.builtAt))
    || typeof manifest.label !== 'string' || !/^\d{4}-\d{2}-\d{2}-[A-Za-z0-9.+_-]+$/.test(manifest.label)
    || manifest.label !== `${new Date(manifest.builtAt).toISOString().slice(0, 10)}-${manifest.version.split('+')[0]}`
    || (inputLabel !== undefined && inputLabel !== `${manifest.label}-${manifestSha256.slice(0, 8)}`)) {
    throw new Error('invalid independent tools manifest identity')
  }
  const expected = ['dinkster-tools-linux-x86_64.zip', 'dinkster-tools-windows-x86_64.zip', 'dinkster-tools-macos-arm64.zip']
  if (manifest.artifacts.length !== expected.length || expected.some((name) => manifest.artifacts?.filter((row) => row.name === name).length !== 1)
    || manifest.artifacts.some((row) => !validArtifact(row))) throw new Error('invalid independent tools manifest artifacts')
  return manifest.artifacts
}

// Electron's user-data instance lock excludes other Desktop writers. Serialize
// requests within that instance as well, including failed acquisitions.
let cacheWriter: Promise<unknown> = Promise.resolve()

export function acquireEnvironmentTools(input: EnvironmentToolsInput): Promise<{ python: string; directory: string; persistent: boolean }> {
  if (!input.cacheRoot) return acquireTools(input)
  const pending = cacheWriter.then(() => acquireTools(input))
  cacheWriter = pending.catch(() => undefined)
  return pending
}

async function acquireTools(input: EnvironmentToolsInput): Promise<{ python: string; directory: string; persistent: boolean }> {
  if (!/^[a-f0-9]{64}$/.test(input.sha256)) throw new Error('tools require an immutable manifest SHA256')
  if (input.cacheRoot && !isAbsolute(input.cacheRoot)) throw new Error('tools cache must be absolute')
  if (input.cacheRoot) {
    await mkdir(input.cacheRoot, { recursive: true })
    if (!(await lstat(input.cacheRoot)).isDirectory()) throw new Error('tools cache must be a real directory')
  }
  const directory = await mkdtemp(join(input.cacheRoot ?? tmpdir(), 'dinkster-tools-'))
  try {
    const manifestPath = join(directory, 'tools-manifest.json')
    const mirrors = input.mirrorReleases ?? []
    await acquire([...mirrors.map((release) => releaseFile(release, 'tools-manifest.json')), input.manifest], manifestPath, 8 * 1024 * 1024, input.sha256)
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ToolsManifest
    const platform = input.platform ?? process.platform
    const os = { win32: 'windows', linux: 'linux', darwin: 'macos' }[platform as 'win32' | 'linux' | 'darwin']
    const arch = { x64: 'x86_64', arm64: 'arm64' }[process.arch as 'x64' | 'arm64']
    if (!os || !arch) throw new Error('unsupported tools platform')
    const artifacts = validateToolsManifest(manifest, input.sha256, input.label)
    const name = `dinkster-tools-${os}-${arch}.zip`
    const rows = artifacts.filter((row) => row.name === name)
    const row = rows[0]
    if (rows.length !== 1 || !validArtifact(row)) throw new Error('tools manifest has no unique pinned native tools archive')
    const interpreter = platform === 'win32' ? 'python/python.exe' : 'python/bin/python3'
    if (platform === 'linux') {
      const check = join(directory, 'case-check')
      await mkdir(check)
      try {
        await writeFile(join(check, 'upper'), '', { flag: 'wx' })
        await writeFile(join(check, 'UPPER'), '', { flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Linux tools require a case-sensitive filesystem; use the WSL disk')
        throw error
      } finally {
        await rm(check, { recursive: true, force: true })
      }
    }
    const allocations: { name: string; sha256: string }[] = []
    const locations = [...mirrors, input.release].map((release) => releaseFile(release, name))
    let cached: string | undefined
    let cachedArchive: string | undefined
    if (input.cacheRoot) {
      const entries = await readdir(input.cacheRoot, { withFileTypes: true })
      for (const entry of entries) {
        if (!/^(?:[a-f0-9]{64}|\d{4}-\d{2}-\d{2}-.+-(?:linux|windows|macos)-(?:x86_64|arm64)(?:--(?:[2-9]|[1-9]\d+))?)$/i.test(entry.name)) continue
        if (!entry.isDirectory()) throw new Error('tools allocation must be a real directory')
        const marker = join(input.cacheRoot, entry.name, 'complete')
        try {
          if (!(await lstat(marker)).isFile()) throw new Error('invalid tools identity metadata')
          const sha256 = await readFile(marker, 'utf8')
          if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('invalid tools identity metadata')
          allocations.push({ name: entry.name, sha256 })
          if (sha256 === row.sha256) {
            if (cached) throw new Error('duplicate tools identity metadata')
            cached = join(input.cacheRoot, entry.name)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      if (cached) {
        // Repair the WSL archive independently of the in-use interpreter. It is
        // also the offline source if the extracted interpreter needs repair.
        if (input.platform === 'linux') {
          cachedArchive = join(cached, name)
          const info = await lstat(cachedArchive).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error
            return undefined
          })
          if (info && !info.isFile()) throw new Error('unsafe cached tools archive')
          if (info?.size !== row.size || await sha256(cachedArchive) !== row.sha256) {
            const replacement = join(directory, name)
            await acquire(locations, replacement, row.size, row.sha256, true)
            await rename(replacement, cachedArchive)
          }
        }
        try {
          const payload = join(cached, 'payload')
          if (!(await lstat(payload)).isDirectory() || !(await lstat(join(payload, 'python'))).isDirectory()
            || (platform !== 'win32' && !(await lstat(join(payload, 'python', 'bin'))).isDirectory())
            || !(await lstat(join(payload, interpreter))).isFile()) throw new Error('unsafe cached tools interpreter')
          const python = join(payload, interpreter)
          const digest = join(cached, 'python.sha256')
          if (cachedArchive && !(await lstat(digest)).isFile()) throw new Error('unsafe cached interpreter metadata')
          if (!cachedArchive || await readFile(digest, 'utf8') === await sha256(python)) {
            console.info(`Reusing environment tools ${cached}`)
            await rm(directory, { recursive: true, force: true })
            return { python, directory: cached, persistent: true }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      } else {
        const label = `${manifest.label!.slice(0, 120)}-${os}-${arch}`
        const occupied = new Set(entries.map((entry) => entry.name.toLowerCase()))
        let name = label
        for (let suffix = 2; occupied.has(name.toLowerCase()); suffix++) name = `${label}--${suffix}`
        cached = join(input.cacheRoot, name)
      }
    }
    const archive = cachedArchive ?? join(directory, name)
    if (!cachedArchive) await acquire(locations, archive, row.size, row.sha256, true)
    const payload = join(directory, 'payload')
    await mkdir(payload)
    const entries = new Set<string>()
    await extract(archive, {
      dir: payload,
      onEntry(entry) {
        const name = entry.fileName
        const key = (platform === 'win32' || platform === 'darwin' ? name.toLowerCase() : name).replace(/\/$/, '')
        const type = (entry.externalFileAttributes >>> 16) & 0o170000
        if (!name.startsWith('python/') || name.includes('\\') || name.includes(':') || name.split('/').some((part) => part === '.' || part === '..')
          || (type !== 0 && type !== 0o100000 && type !== 0o040000) || entries.has(key)) throw new Error('unsafe tools ZIP entry')
        entries.add(key)
      },
    })
    const python = join(payload, interpreter)
    if (!(await stat(python)).isFile()) throw new Error('tools archive lacks its interpreter')
    if (cached && input.cacheRoot) {
      await writeFile(join(directory, 'complete'), row.sha256)
      if (input.platform === 'linux') await writeFile(join(directory, 'python.sha256'), await sha256(python))
      // A checked tree is its own recovery record. Never rename an existing
      // interpreter; evicted identities retain their original folder reservation.
      if (allocations.some((entry) => join(input.cacheRoot!, entry.name) === cached)) {
        if (cachedArchive) await rename(join(directory, 'python.sha256'), join(cached, 'python.sha256'))
        await rm(join(cached, 'payload'), { recursive: true, force: true })
        await rename(payload, join(cached, 'payload'))
        await rm(directory, { recursive: true, force: true })
      } else await rename(directory, cached)
      for (const entry of allocations) {
        const previous = join(input.cacheRoot, entry.name)
        if (previous === cached) continue
        await rm(join(previous, 'payload'), { recursive: true, force: true })
        for (const artifact of ['linux-x86_64', 'windows-x86_64', 'macos-arm64']) {
          await rm(join(previous, `dinkster-tools-${artifact}.zip`), { force: true })
        }
      }
      console.info(`Extracted environment tools ${cached}`)
      return { python: join(cached, 'payload', interpreter), directory: cached, persistent: true }
    }
    return { python, directory, persistent: false }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
