import { constants } from 'node:fs'
import { access, chmod, copyFile, lstat, open, readFile, rename } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import type { LocalDesktopUpdate } from './desktop-update-store.js'
import { sha256, verifyFile } from './io.js'

export async function verifyAppImage(path: string): Promise<void> {
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(64)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== 64 || bytes.subarray(0, 4).toString('hex') !== '7f454c46'
      || bytes[4] !== 2 || bytes[5] !== 1 || bytes.readUInt16LE(18) !== 62
      || bytes.subarray(8, 11).toString('hex') !== '414902') throw new Error('The update must be an x64 type-2 AppImage')
  } finally { await file.close() }
}

interface AppImageSwap {
  readonly format: 'dinkster.appimage-swap/1'
  readonly destination: string
  readonly previous: string
  readonly next: string
  readonly previousSha256: string
  readonly targetSha256: string
  readonly digest: string
  readonly state: 'prepared' | 'replaced' | 'restored'
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

async function readSwap(journalPath: string): Promise<AppImageSwap> {
  const value = JSON.parse(await readFile(journalPath, 'utf8')) as Partial<AppImageSwap>
  if (value.format !== 'dinkster.appimage-swap/1'
    || !['prepared', 'replaced', 'restored'].includes(value.state ?? '')
    || ![value.digest, value.previousSha256, value.targetSha256].every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))
    || !value.destination || !isAbsolute(value.destination)
    || value.previous !== join(dirname(value.destination), `.dinkster-${value.digest}.previous`)
    || value.next !== join(dirname(value.destination), `.dinkster-${value.digest}.next`)
    || value.destination === value.previous || value.destination === value.next) throw new Error('Invalid AppImage recovery journal')
  return value as AppImageSwap
}

async function regularFile(path: string): Promise<void> {
  if (!(await lstat(path)).isFile()) throw new Error('AppImage replacement refuses links and non-files')
}

/** Stage both files on the destination volume without unlinking the running app. */
export async function prepareAppImageSwap(update: LocalDesktopUpdate, destination: string): Promise<string> {
  if (process.platform !== 'linux' || update.offer.platform !== 'linux' || !isAbsolute(destination)) throw new Error('AppImage replacement requires a native absolute install path')
  await regularFile(destination)
  const installed = await lstat(destination)
  if ((installed.mode & 0o111) === 0 || (installed.mode & 0o7000) !== 0) throw new Error('The installed AppImage permissions require manual repair')
  await access(destination, constants.W_OK | constants.X_OK)
  await access(dirname(destination), constants.W_OK | constants.X_OK)
  await verifyAppImage(destination)
  await regularFile(update.archive)
  if ((await lstat(update.archive)).size !== update.offer.size) throw new Error('AppImage size differs')
  await verifyFile(update.archive, update.offer.sha256)
  await verifyAppImage(update.archive)
  const previousSha256 = await sha256(destination)
  const previous = join(dirname(destination), `.dinkster-${update.digest}.previous`)
  const next = join(dirname(destination), `.dinkster-${update.digest}.next`)
  const journalPath = join(update.directory, 'appimage-swap.json')
  try {
    const retained = await readSwap(journalPath)
    if (retained.digest !== update.digest || retained.destination !== destination || retained.state !== 'prepared'
      || retained.previousSha256 !== previousSha256 || retained.targetSha256 !== update.offer.sha256) throw new Error('The retained AppImage handoff needs repair before retrying')
    await regularFile(previous)
    await regularFile(next)
    await verifyFile(previous, previousSha256)
    await verifyFile(next, update.offer.sha256)
    return journalPath
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  // Exclusive creation refuses an unresolved prior preparation. Explicit repair
  // uses the retained journal rather than overwriting its only rollback copy.
  await copyFile(destination, previous, constants.COPYFILE_EXCL)
  await copyFile(update.archive, next, constants.COPYFILE_EXCL)
  for (const [path, hash] of [[previous, previousSha256], [next, update.offer.sha256]] as const) {
    await chmod(path, installed.mode & 0o777)
    await verifyFile(path, hash)
    const file = await open(path, 'r')
    try { await file.sync() } finally { await file.close() }
  }
  await syncDirectory(dirname(destination))
  const record: AppImageSwap = { format: 'dinkster.appimage-swap/1', destination, previous, next,
    previousSha256, targetSha256: update.offer.sha256, digest: update.digest, state: 'prepared' }
  await writeFileAtomic(journalPath, JSON.stringify(record))
  return journalPath
}

/** Call only after lifecycle preparation and the durable one-attempt record. */
export async function activateAppImageSwap(journalPath: string): Promise<string> {
  const swap = await readSwap(journalPath)
  if (swap.state !== 'prepared') throw new Error('AppImage handoff has already been consumed')
  await regularFile(swap.destination)
  await regularFile(swap.previous)
  await regularFile(swap.next)
  await verifyFile(swap.destination, swap.previousSha256)
  await verifyFile(swap.previous, swap.previousSha256)
  await verifyFile(swap.next, swap.targetSha256)
  await verifyAppImage(swap.next)
  await rename(swap.next, swap.destination)
  await syncDirectory(dirname(swap.destination))
  await writeFileAtomic(journalPath, JSON.stringify({ ...swap, state: 'replaced' }))
  return swap.destination
}

/** Recover the rename-before-journal crash without trusting the journal phase. */
export async function restoreAppImageSwap(journalPath: string): Promise<string> {
  const swap = await readSwap(journalPath)
  await regularFile(swap.destination)
  const actual = await sha256(swap.destination)
  if (actual !== swap.previousSha256) {
    if (actual !== swap.targetSha256) throw new Error('An unrelated executable now owns the AppImage path; manual repair is required')
    await regularFile(swap.previous)
    await verifyFile(swap.previous, swap.previousSha256)
    await verifyAppImage(swap.previous)
    // Copy rather than consume the retained previous executable.
    const recovery = `${swap.previous}.restore`
    await copyFile(swap.previous, recovery, constants.COPYFILE_EXCL)
    const file = await open(recovery, 'r')
    try { await file.sync() } finally { await file.close() }
    await rename(recovery, swap.destination)
    await syncDirectory(dirname(swap.destination))
  }
  await writeFileAtomic(journalPath, JSON.stringify({ ...swap, state: 'restored' }))
  return swap.destination
}
