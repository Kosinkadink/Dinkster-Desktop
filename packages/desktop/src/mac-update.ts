import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

// Inspect sealed files on disk. Electron's virtual filesystem opens app.asar as a directory.
const { lstat, mkdir, open, readdir, realpath }: typeof fs = process.versions.electron
  ? createRequire(import.meta.url)('original-fs').promises : fs
const execute = promisify(execFile)
const identifier = 'com.dinkster.desktop'
const developerId = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

async function run(command: string, args: string[]): Promise<string> {
  try {
    const result = await execute(command, args, {
      timeout: 30_000, maxBuffer: 1024 * 1024,
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', LC_ALL: 'C' },
    })
    return `${result.stdout}\n${result.stderr}`
  } catch {
    throw new Error(`Mac update verification failed: ${command.split('/').at(-1)}`)
  }
}

async function signature(path: string, requirement: string, deep = false): Promise<string> {
  // Without the leading '=', codesign reads the requirement as a filename.
  await run('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures',
    ...(deep ? ['--deep'] : []), '-R', `=${requirement}`, path])
  const details = await run('/usr/bin/codesign', ['-dvvv', path])
  if (!/^CodeDirectory .*flags=.*\bruntime\b/m.test(details) || !/^Timestamp=.+/m.test(details)) {
    throw new Error('Mac updates require hardened runtime and a secure signing timestamp')
  }
  return details
}

async function header(path: string): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(8)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    return bytes.subarray(0, bytesRead)
  } finally { await file.close() }
}

/** Validate the installed trust anchor or an extracted update without Xcode. */
export async function verifyMacApp(path: string, version: string, expectedTeam?: string): Promise<string> {
  if (!isAbsolute(path) || !(await lstat(path)).isDirectory()) throw new Error('Mac updates require a real installed app bundle')
  if (expectedTeam !== undefined && !/^[A-Z0-9]{10}$/.test(expectedTeam)) throw new Error('Invalid trusted Apple team')
  const root = await realpath(path)
  const baseRequirement = `identifier "${identifier}" and ${developerId}`
  const details = await signature(root, baseRequirement, true)
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(details)?.[1]
  if (!team || (expectedTeam !== undefined && team !== expectedTeam)) throw new Error('The Mac update publisher differs from the installed app')
  await signature(root, `${baseRequirement} and certificate leaf[subject.OU] = "${team}"`, true)
  const info = JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(root, 'Contents', 'Info.plist')])) as Record<string, unknown>
  if (info['CFBundleIdentifier'] !== identifier || info['CFBundleDisplayName'] !== 'Dinkster'
    || info['CFBundleExecutable'] !== 'Dinkster' || info['CFBundleShortVersionString'] !== version
    || info['LSMinimumSystemVersion'] !== '14.0.0') throw new Error('The Mac update bundle identity differs')
  const executable = join(root, 'Contents', 'MacOS', 'Dinkster')
  const mainHeader = await header(executable)
  if (mainHeader.length !== 8 || mainHeader.readUInt32LE(0) !== 0xfeedfacf || mainHeader.readUInt32LE(4) !== 0x0100000c) {
    throw new Error('The Mac update executable must be arm64')
  }
  const requirement = `${developerId} and certificate leaf[subject.OU] = "${team}"`
  for await (const file of nativeFiles(root)) await signature(file, requirement)
  // Gatekeeper can find an unstapled ticket online. Distribution checks also
  // reject a missing staple, using the stock macOS 14+ system policy tool.
  const policy = await run('/usr/bin/syspolicy_check', ['distribution', root])
  if (!policy.includes('App passed all pre-distribution checks and is ready for distribution.')) {
    throw new Error('The Mac update did not pass stapled-ticket and distribution checks')
  }
  await run('/usr/sbin/spctl', ['--assess', '--type', 'execute', root])
  return team
}

/** Only for fresh extractions of an authenticated archive, never a cached launcher. */
export async function prepareMacTools(root: string): Promise<void> {
  const required = new Set(['python3', 'uv', 'uvx'].map(name => join(root, 'python', 'bin', name)))
  for await (const file of nativeFiles(root)) {
    required.delete(file)
    const verify = ['--verify', '--strict', '--all-architectures', file]
    try {
      await run('/usr/bin/codesign', verify)
    } catch {
      await run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', file])
      await run('/usr/bin/codesign', verify)
    }
  }
  if (required.size) throw new Error('Missing native Mac launcher tools')
  // Isolated Python children ignore PYTHONDONTWRITEBYTECODE and do not inherit
  // Home's -B. Reserve empty read-only caches before hashing the entire tree.
  const files = await readdir(root, { recursive: true })
  for (const directory of new Set(files.filter(name => name.endsWith('.py')).map(dirname))) {
    await mkdir(join(root, directory, '__pycache__'), { mode: 0o500 })
  }
}

async function* nativeFiles(root: string) {
  const pending = [root]
  while (pending.length) {
    const directory = pending.pop()!
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        const target = relative(root, await realpath(file))
        if (target === '..' || target.startsWith(`..${sep}`) || isAbsolute(target)) throw new Error('The Mac bundle contains an external link')
      } else if (entry.isDirectory()) pending.push(file)
      else if (entry.isFile()) {
        const bytes = await header(file)
        if (bytes.length >= 4 && [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca].includes(bytes.readUInt32BE(0))) {
          yield file
        }
      } else throw new Error('The Mac bundle contains an unsupported file')
    }
  }
}
