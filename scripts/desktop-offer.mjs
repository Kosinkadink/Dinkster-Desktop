import { createPrivateKey } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { signDesktopOffer } from '../packages/desktop/src/desktop-offer.ts'
import { sha256 } from '../packages/desktop/src/io.ts'

// Local producer only. It neither acquires credentials nor publishes anything.
const [metadataPath, archivePath, outputPath] = process.argv.slice(2)
if (
  !metadataPath ||
  !archivePath ||
  !outputPath ||
  !process.env.DINKSTER_DESKTOP_OFFER_KEY_FILE
) {
  throw new Error(
    'Pass metadata.json archive output.json and set DINKSTER_DESKTOP_OFFER_KEY_FILE to a local Ed25519 PEM file',
  )
}
const archive = resolve(archivePath)
const details = await lstat(archive)
if (!details.isFile())
  throw new Error('The Desktop archive must be a regular file')
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'))
if (['archive', 'sha256', 'size'].some((key) => key in metadata))
  throw new Error('Archive identity comes from the file, not producer metadata')
const key = createPrivateKey(
  await readFile(process.env.DINKSTER_DESKTOP_OFFER_KEY_FILE),
)
const envelope = signDesktopOffer(
  {
    ...metadata,
    archive: basename(archive),
    size: details.size,
    sha256: await sha256(archive),
  },
  key,
)
await writeFile(outputPath, envelope, { flag: 'wx', mode: 0o600 })
console.log(
  `Wrote signed Desktop offer to ${resolve(outputPath)}; nothing was published`,
)
