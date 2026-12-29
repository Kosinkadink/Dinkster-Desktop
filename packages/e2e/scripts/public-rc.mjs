import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyDesktopOffer } from '../../desktop/src/desktop-offer.ts'
import { verifyFile } from '../../desktop/src/io.ts'

export async function acquirePublicRC(
  root,
  policy,
  currentVersion,
  commit,
  release,
) {
  const url = `https://github.com/Kosinkadink/Dinkster-Desktop/releases/download/desktop-v${currentVersion}`
  const manifest = `desktop-rc-${policy.platform}-${policy.arch}.json`
  const response = await fetch(`${url}/${manifest}`, {
    signal: AbortSignal.timeout(60000),
  })
  assert.equal(response.status, 200)
  const envelope = await response.text()
  const offer = verifyDesktopOffer(
    envelope,
    { ...policy, currentVersion },
    true,
  )
  assert.equal(offer.version, currentVersion)
  assert.equal(offer.commit, commit)
  assert.equal(offer.release, release)
  const archive = join(root, offer.archive)
  const download = await fetch(`${url}/${offer.archive}`, {
    signal: AbortSignal.timeout(600000),
  })
  assert.equal(download.status, 200)
  const bytes = Buffer.from(await download.arrayBuffer())
  assert.equal(bytes.length, offer.size)
  await writeFile(archive, bytes, { flag: 'wx' })
  await verifyFile(archive, offer.sha256)
  return { archive, envelope, offer }
}
