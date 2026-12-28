import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LocalDesktopUpdate } from './desktop-update-store.js'
import { verifyFile } from './io.js'

export interface LocalUpdateFeed {
  readonly url: string
  readonly delivered: Promise<boolean>
  close(): Promise<void>
}

/** Private lifetime-scoped adapter, never a mirror of arbitrary remote URLs. */
export async function openLocalUpdateFeed(update: LocalDesktopUpdate): Promise<LocalUpdateFeed> {
  const details = await lstat(update.archive)
  if (!details.isFile() || details.size !== update.offer.size) throw new Error('Local installer size or type differs')
  await verifyFile(update.archive, update.offer.sha256, AbortSignal.timeout(10_000))
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(update.archive, { signal: AbortSignal.timeout(10_000) })) sha512.update(chunk)
  const checksum = sha512.digest('base64')
  const prefix = `/${randomBytes(32).toString('hex')}`
  const artifactPath = `${prefix}/${update.offer.archive}`
  const channel = update.offer.channel === 'rc' ? 'rc' : 'latest'
  const suffix = update.offer.platform === 'windows' ? '' : update.offer.platform === 'macos' ? '-mac' : '-linux'
  const manifestPath = update.offer.platform === 'macos' ? `${prefix}/feed.json` : `${prefix}/${channel}${suffix}.yml`
  let origin = ''
  let complete!: (matched: boolean) => void
  const delivered = new Promise<boolean>((resolve) => { complete = resolve })
  const server = createServer((request, response) => { void (async () => {
    if (!['GET', 'HEAD'].includes(request.method ?? '')) { response.writeHead(405).end(); return }
    // Electron adds a cache-busting query to the manifest, not the installer.
    if (request.url?.split('?', 1)[0] === manifestPath) {
      const document = update.offer.platform === 'macos'
        ? { url: `${origin}${artifactPath}`, name: update.offer.version, notes: update.offer.notes }
        : { version: update.offer.version, path: update.offer.archive, sha512: checksum,
            files: [{ url: update.offer.archive, sha512: checksum, size: update.offer.size }], releaseNotes: update.offer.notes }
      // JSON is valid YAML. Every URL and digest comes from verified local bytes.
      const bytes = Buffer.from(JSON.stringify(document))
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length, 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' ? undefined : bytes)
      return
    }
    if (request.url !== artifactPath) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': update.offer.size, 'cache-control': 'no-store' })
    if (request.method === 'HEAD') { response.end(); return }
    const hash = createHash('sha256')
    let received = 0
    await pipeline(createReadStream(update.archive), new Transform({ transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      hash.update(chunk)
      callback(null, chunk)
    }, flush(callback) {
      const matched = received === update.offer.size && hash.digest('hex') === update.offer.sha256
      complete(matched)
      callback(matched ? undefined : new Error('The local update changed while being delivered'))
    } }), response)
  })().catch(() => { complete(false); response.destroy() }) })
  server.requestTimeout = 30_000
  server.headersTimeout = 10_000
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('The local updater feed did not bind loopback')
  origin = `http://127.0.0.1:${address.port}`
  return { url: `${origin}${update.offer.platform === 'macos' ? manifestPath : prefix}`,
    delivered,
    close: () => new Promise<void>((resolve, reject) => {
      complete(false)
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    }) }
}
