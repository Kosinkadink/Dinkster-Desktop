import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Build-only fixture authority. No private key is written or accepted at runtime.
assert(
  process.env.DINKSTER_UPDATE_FIXTURE_ROOT,
  'Set a new fixture output root',
)
assert(['linux', 'win32'].includes(process.platform))
assert.equal(process.arch, 'x64')
const root = resolve(process.env.DINKSTER_UPDATE_FIXTURE_ROOT)
const repository = process.env.DINKSTER_UPDATE_SOURCE_ROOT
  ? resolve(process.env.DINKSTER_UPDATE_SOURCE_ROOT)
  : fileURLToPath(new URL('../../../', import.meta.url))
const desktop = join(repository, 'packages/desktop')
const {
  canonicalDesktopJson,
  desktopKeyId,
  signDesktopOffer,
  verifyDesktopOffer,
} = await import(pathToFileURL(join(desktop, 'dist/desktop-offer.js')).href)
const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: repository,
  encoding: 'utf8',
}).trim()
const identity = JSON.parse(
  await readFile(join(desktop, 'dist/build-identity.json'), 'utf8'),
)
assert.equal(identity.commit, commit, 'Build a clean committed source first')
assert.equal(
  execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
    cwd: repository,
    encoding: 'utf8',
  }).trim(),
  '',
  'Fixture source must have no tracked edits',
)
const key = generateKeyPairSync('ed25519')
const publicHex = key.publicKey
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('hex')
const keyId = desktopKeyId(publicHex)
const keys = { [keyId]: publicHex }
const metadata = JSON.parse(
  await readFile(join(desktop, 'package.json'), 'utf8'),
)
let frontend = JSON.parse(
  await readFile(join(repository, 'scripts/frontend-release.json'), 'utf8'),
)
const tools = JSON.parse(
  await readFile(join(desktop, 'src/environment-tools-release.json'), 'utf8'),
)
const [major, minor, patch] = metadata.version.split('.').map(Number)
assert([major, minor, patch].every(Number.isSafeInteger))
const versions = [1, 2, 3].map(
  (offset) => `${major}.${minor}.${patch + offset}`,
)
const platform = process.platform === 'linux' ? 'linux' : 'windows'
const archiveName = (version) =>
  platform === 'linux'
    ? `Dinkster-${version}-linux-x64.AppImage`
    : `Dinkster-${version}-Setup.exe`
const sockets = [createServer(), createServer(), createServer()]
await Promise.all(
  sockets.map(
    (socket) => new Promise((done) => socket.listen(0, '127.0.0.1', done)),
  ),
)
const [debugPort, feedPort, homePort] = sockets.map(
  (socket) => socket.address().port,
)
await Promise.all(
  sockets.map((socket) => new Promise((done) => socket.close(done))),
)
await mkdir(root)
let frontendResources
if (process.env.DINKSTER_UPDATE_FRONTEND_WHEEL) {
  const wheel = resolve(process.env.DINKSTER_UPDATE_FRONTEND_WHEEL)
  const require = createRequire(join(desktop, 'package.json'))
  const extract = require('extract-zip')
  const unpacked = join(root, 'frontend-wheel')
  await extract(wheel, { dir: unpacked })
  const manifest = JSON.parse(
    await readFile(join(unpacked, 'dinkster_frontend/manifest.json'), 'utf8'),
  )
  assert.equal(manifest.format, 'dinkster.frontend/1')
  assert.equal(manifest.repository, 'Kosinkadink/Dinkster-Frontend')
  assert(/^[a-f0-9]{40}$/.test(manifest.commit))
  frontend = {
    ...manifest,
    sha256: createHash('sha256')
      .update(await readFile(wheel))
      .digest('hex'),
  }
  frontendResources = join(unpacked, 'dinkster_frontend/static')
  await readFile(join(frontendResources, 'index.html'))
}
const dist = join(root, 'fixture-dist')
await cp(join(desktop, 'dist'), dist, { recursive: true })
const offerModule = join(dist, 'desktop-offer.js')
const source = await readFile(offerModule, 'utf8')
const declaration =
  /export const DESKTOP_OFFER_KEYS = Object\.freeze\(\{[^]*?\}\);/g
assert.equal([...source.matchAll(declaration)].length, 1)
await writeFile(
  offerModule,
  source.replace(
    declaration,
    `export const DESKTOP_OFFER_KEYS = Object.freeze(${JSON.stringify(keys)});`,
  ),
)
// Only these disposable copies expose a loopback inspector for native successors.
const entry = join(dist, 'entry.js')
await writeFile(
  entry,
  `import { app as fixtureApp } from 'electron';\nfixtureApp.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1');\nfixtureApp.commandLine.appendSwitch('remote-debugging-port', '${debugPort}');\n` +
    (await readFile(entry, 'utf8')),
)
// NSIS successors do not inherit the launcher's feed environment. Their default
// must still be private, even while the fixture HTTP server is unavailable.
const feedModule = join(dist, 'update-feed.js')
const feedSource = await readFile(feedModule, 'utf8')
const feedDeclaration = /export const DEFAULT_UPDATE_FEED = [^;]+;/g
assert.equal([...feedSource.matchAll(feedDeclaration)].length, 1)
await writeFile(
  feedModule,
  feedSource.replace(
    feedDeclaration,
    `export const DEFAULT_UPDATE_FEED = 'http://127.0.0.1:${feedPort}';`,
  ),
)
const homeModule = join(dist, 'home-process.js')
const homeSource = await readFile(homeModule, 'utf8')
assert.equal(homeSource.split('const port = options.port ?? 3638;').length, 2)
await writeFile(
  homeModule,
  homeSource.replace(
    'const port = options.port ?? 3638;',
    `const port = options.port ?? ${homePort};`,
  ),
)
const feed = join(root, 'feed')
await mkdir(feed)
const archives = []
for (const version of versions) {
  const output = join(root, version)
  const config = join(root, `builder-${version}.json`)
  await writeFile(
    config,
    JSON.stringify({
      ...metadata.build,
      files: [{ from: dist, to: 'dist', filter: ['**/*'] }, 'package.json'],
      extraResources: metadata.build.extraResources.map((entry) =>
        frontendResources && entry.to === 'app'
          ? { ...entry, from: frontendResources }
          : entry,
      ),
      extraMetadata: { version },
      directories: { output },
      linux: {
        ...metadata.build.linux,
        artifactName: 'Dinkster-${version}-linux-x64.AppImage',
      },
      // Native updater configuration also stays loopback-only. Packaging uses
      // --publish never and creates no publication job or remote artifact.
      publish: [{ provider: 'generic', url: `http://127.0.0.1:${feedPort}` }],
    }),
  )
  execFileSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    [
      'exec',
      'electron-builder',
      process.platform === 'win32' ? '--win' : '--linux',
      process.platform === 'win32' ? 'nsis' : 'AppImage',
      '--config',
      config,
      '--publish',
      'never',
    ],
    { cwd: desktop, stdio: 'inherit', shell: process.platform === 'win32' },
  )
  const name = archiveName(version)
  const path = join(output, name)
  const bytes = await readFile(path)
  archives.push({
    name,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  })
  await copyFile(path, join(feed, name))
}
function payload(index) {
  const archive = archives[index]
  return {
    format: 'dinkster.desktop/1',
    repository: 'Kosinkadink/Dinkster-Desktop',
    commit,
    release: index + 1,
    channel: 'stable',
    version: versions[index],
    platform,
    arch: 'x64',
    archive: archive.name,
    size: archive.size,
    sha256: archive.sha256,
    notes: `Private installed fixture ${versions[index]}`,
    publisher: {
      kind: platform === 'linux' ? 'signed-offer' : 'authenticode',
      identity: platform === 'linux' ? keyId : 'Unsigned private fixture',
    },
    compatibility: {
      minimumDesktop: metadata.version,
      maximumDesktopExclusive: null,
      homeProtocol: 1,
      desktopState: 1,
      frontend: { version: frontend.version, sha256: frontend.sha256 },
      tools: { manifestSha256: tools.manifest.sha256 },
    },
  }
}
const b = payload(1)
const wrongChannel = {
  ...b,
  channel: 'rc',
  version: `${b.version}-rc.1`,
  archive: archiveName(`${b.version}-rc.1`),
}
const downgrade = {
  ...b,
  version: metadata.version,
  archive: archiveName(metadata.version),
}
const incompatible = {
  ...b,
  compatibility: { ...b.compatibility, minimumDesktop: '999.0.0' },
}
const stranger = generateKeyPairSync('ed25519')
const strangerHex = stranger.publicKey
  .export({ type: 'spki', format: 'der' })
  .subarray(-32)
  .toString('hex')
const signed = signDesktopOffer(b, key.privateKey)
const badSignature = JSON.parse(signed)
const signature = Buffer.from(badSignature.signatures[0].signature, 'base64')
signature[0] ^= 1
badSignature.signatures[0].signature = signature.toString('base64')
const offers = {
  'upgrade-b': signed,
  'upgrade-c': signDesktopOffer(payload(2), key.privateKey),
  'corrupt-bytes': signed,
  'unsigned-platform': signed,
  'bad-signature': canonicalDesktopJson(badSignature),
  'unknown-key': signDesktopOffer(
    {
      ...b,
      publisher: {
        ...b.publisher,
        identity:
          platform === 'linux'
            ? desktopKeyId(strangerHex)
            : b.publisher.identity,
      },
    },
    stranger.privateKey,
  ),
  'wrong-channel': signDesktopOffer(wrongChannel, key.privateKey),
  downgrade: signDesktopOffer(downgrade, key.privateKey),
  incompatible: signDesktopOffer(incompatible, key.privateKey),
}
const policy = { keys, platform, arch: 'x64', currentVersion: versions[0] }
assert.equal(
  verifyDesktopOffer(offers['upgrade-b'], policy).version,
  versions[1],
)
assert.equal(
  verifyDesktopOffer(offers['upgrade-c'], {
    ...policy,
    currentVersion: versions[1],
  }).version,
  versions[2],
)
for (const name of [
  'bad-signature',
  'unknown-key',
  'wrong-channel',
  'downgrade',
  'incompatible',
])
  assert.throws(() => verifyDesktopOffer(offers[name], policy), undefined, name)
for (const [name, envelope] of Object.entries(offers))
  await writeFile(join(feed, `${name}.json`), envelope)
await writeFile(
  join(feed, 'fixture.json'),
  JSON.stringify({
    format: 'dinkster.desktop-fixture/1',
    platform: process.platform,
    commit,
    frontend,
    versions,
    archives,
    debugPort,
    feedPort,
    homePort,
    keys,
    nativeWindowsPublisher: false,
  }),
)
console.log(`Private ${platform} fixture offers: ${feed}`)
