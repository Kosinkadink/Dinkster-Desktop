import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import published from './frontend-release.json' with { type: 'json' }

const require = createRequire(
  new URL('../packages/desktop/package.json', import.meta.url),
)
const extract = require('extract-zip')
const destination = resolve('packages/app/dist')
const brandDestination = resolve('packages/desktop/resources/branding')
const explicit = process.argv[2] === '--dev-pin'
const pin = explicit
  ? JSON.parse(await readFile(process.argv[3], 'utf8'))
  : published
const url = new URL(pin.url)
const staged =
  explicit ||
  ['releases.dinkster.org', 'nightly.dinkster.org'].includes(url.hostname)
const developmentOrigin = explicit
  ? 'https://nightly.dinkster.org'
  : `https://${url.hostname}`
const filename = `dinkster_frontend-${pin.version}-py3-none-any.whl`
if (
  pin.repository !== 'Kosinkadink/Dinkster-Frontend' ||
  url.protocol !== 'https:' ||
  (staged
    ? !/^\d+\.\d+\.\d+\.dev\d+$/.test(pin.version) ||
      !/^[a-f0-9]{64}$/.test(pin.sha256) ||
      pin.url !==
        `${developmentOrigin}/dev/v1/objects/${pin.sha256}/${filename}`
    : url.hostname !== 'files.pythonhosted.org') ||
  url.username ||
  url.password ||
  url.search ||
  url.hash ||
  url.pathname.split('/').at(-1) !== filename
) {
  throw new Error('Frontend pin requires its exact wheel URL')
}
const response = await fetch(url, {
  signal: AbortSignal.timeout(60_000),
  redirect: staged ? 'error' : 'follow',
})
if (!response.ok)
  throw new Error(`Frontend download failed: ${response.status}`)
const bytes = Buffer.from(await response.arrayBuffer())
if (
  bytes.length !== pin.size ||
  createHash('sha256').update(bytes).digest('hex') !== pin.sha256
) {
  throw new Error('Frontend wheel size or SHA256 differs from the release pin')
}
const work = await mkdtemp(resolve(tmpdir(), 'dinkster-frontend-'))
try {
  const wheel = resolve(work, 'frontend.whl')
  await writeFile(wheel, bytes)
  await extract(wheel, { dir: resolve(work, 'unpacked') })
  const root = resolve(work, 'unpacked/dinkster_frontend')
  const manifest = JSON.parse(
    await readFile(resolve(root, 'manifest.json'), 'utf8'),
  )
  if (
    manifest.format !== 'dinkster.frontend/1' ||
    manifest.repository !== pin.repository ||
    manifest.version !== pin.version ||
    manifest.engineApi.min !== pin.engineApi.min ||
    manifest.engineApi.max !== pin.engineApi.max
  ) {
    throw new Error('Frontend wheel metadata differs from the release pin')
  }
  const source = resolve(root, 'static')
  await readFile(resolve(source, 'index.html'))
  const site = resolve(source, 'site')
  const siteManifest = JSON.parse(
    await readFile(resolve(site, 'manifest.json'), 'utf8'),
  )
  const chrome = JSON.parse(
    await readFile(resolve(site, 'desktop-chrome.json'), 'utf8'),
  )
  if (
    siteManifest.format !== 'dinkster.site/1' ||
    chrome.format !== 'dinkster.desktop-chrome/1' ||
    chrome.installer !== 'desktop-chrome.js' ||
    typeof chrome.css !== 'string' ||
    !chrome.css ||
    !siteManifest.files['desktop-chrome.js'] ||
    !siteManifest.files['desktop-chrome.json']
  ) {
    throw new Error(
      'Frontend wheel is missing its shared Desktop chrome contract',
    )
  }
  for (const [name, digest] of Object.entries(siteManifest.files)) {
    if (
      createHash('sha256')
        .update(await readFile(resolve(site, name)))
        .digest('hex') !== digest
    ) {
      throw new Error(`Frontend site digest differs for ${name}`)
    }
  }
  await rm(destination, { recursive: true, force: true })
  await mkdir(destination, { recursive: true })
  await cp(source, destination, { recursive: true })
  await rm(brandDestination, { recursive: true, force: true })
  await mkdir(brandDestination, { recursive: true })
  for (const directory of [
    'platform',
    'raster/color',
    'raster/mono',
    'svg',
    'tokens',
  ]) {
    await cp(
      resolve(source, 'branding', directory),
      resolve(brandDestination, directory),
      {
        recursive: true,
      },
    )
  }
  console.log(`Prepared frontend ${pin.version}: ${pin.sha256}`)
} finally {
  await rm(work, { recursive: true, force: true })
}
