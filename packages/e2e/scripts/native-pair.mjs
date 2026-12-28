import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, createPrivateKey } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import {
  desktopKeyId,
  signDesktopOffer,
  verifyDesktopOffer,
  DESKTOP_OFFER_KEYS,
} from '../../desktop/src/desktop-offer.ts'
import { verifyWindowsExecutable } from '../../desktop/dist/platform-update.js'

const [mode, target] = process.argv.slice(2)
const dry = mode === 'preflight'
const platform = dry
  ? target
  : { win32: 'windows', darwin: 'macos' }[process.platform]
assert(['windows', 'macos'].includes(platform))
const mac = platform === 'macos'
const arch = mac ? 'arm64' : 'x64'
const desktop = resolve('packages/desktop')
const root = join(process.env.RUNNER_TEMP, 'private-pair')
const json = async (path) => JSON.parse(await readFile(path, 'utf8'))
const manifest = join(desktop, 'package.json')
const metadata = await json(manifest)
const dist = join(desktop, 'dist')
const { commit } = await json(join(dist, 'build-identity.json'))
assert.equal(
  commit,
  execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
)
const versions = ['0.2.11', '0.2.12']
const portPath = join(root, 'port.json')
const keyPath = join(root, 'ephemeral.pem')
const archive = (version) =>
  mac ? `Dinkster-${version}-macos-arm64.zip` : `Dinkster-${version}-Setup.exe`
if (!dry) {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
  assert.equal(process.env.GITHUB_REPOSITORY, 'Kosinkadink/Dinkster-Desktop')
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
  assert.equal(process.env.GITHUB_EVENT_NAME, 'workflow_dispatch')
  assert.equal(process.env.GITHUB_SHA, commit)
  assert.equal(process.arch, arch)
}
if (dry || mode === 'prepare') {
  if (!dry)
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], {
        encoding: 'utf8',
      }).trim(),
      '',
    )
  const socket = createServer()
  await new Promise((done, fail) =>
    socket.once('error', fail).listen(0, '127.0.0.1', done),
  )
  const port = socket.address().port
  await new Promise((done) => socket.close(done))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const hex = publicKey
    .export({ type: 'spki', format: 'der' })
    .subarray(-32)
    .toString('hex')
  const keys = { [desktopKeyId(hex)]: hex }
  const changes = [
    [
      'desktop-offer.js',
      /export const DESKTOP_OFFER_KEYS = Object\.freeze\(\{[^]*?\}\);/g,
      `export const DESKTOP_OFFER_KEYS = Object.freeze(${JSON.stringify(keys)});`,
    ],
    [
      'update-feed.js',
      /export const DEFAULT_UPDATE_FEED = [^;]+;/g,
      `export const DEFAULT_UPDATE_FEED = 'http://127.0.0.1:${port}';`,
    ],
    [
      'entry.js',
      /let validServices = true;/g,
      `import { readFileSync, writeFileSync } from 'node:fs';
try {
  if (readFileSync(${JSON.stringify(join(root, 'runner-only'))}, 'utf8') !== '${hex}') process.exit(1);
} catch { process.exit(1); }
app.setPath('userData', ${JSON.stringify(join(root, 'electron'))});
${
  mac
    ? `app.commandLine.appendSwitch('use-mock-keychain');
if (!app.commandLine.hasSwitch('use-mock-keychain')) process.exit(1);
writeFileSync(${JSON.stringify(join(root, 'mock-'))} + process.pid, app.getVersion());`
    : ''
}
process.env.DINKSTER_DESKTOP_DATA = ${JSON.stringify(join(root, 'data'))};
process.env.DINKSTER_HOME = ${JSON.stringify(join(root, 'home'))};
process.env.CUDA_VISIBLE_DEVICES = '${mac ? '' : '-1'}';
process.env.DINKSTER_ACCELERATOR = 'cpu';
delete process.env.DINKSTER_UPDATE_FEED_URL;
let validServices = true;`,
    ],
  ]
  if (!dry) {
    await mkdir(root)
    await mkdir(join(root, 'electron'))
    await writeFile(portPath, JSON.stringify(port))
    await writeFile(join(root, 'runner-only'), hex, { mode: 0o600, flag: 'wx' })
    await writeFile(
      keyPath,
      privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { mode: 0o600, flag: 'wx' },
    )
    await writeFile(join(root, 'keys.json'), JSON.stringify(keys))
  }
  for (const [name, pattern, replacement] of changes) {
    const path = join(dist, name)
    const source = await readFile(path, 'utf8')
    assert.equal([...source.matchAll(pattern)].length, 1)
    const result = source.replace(pattern, () => replacement)
    assert(!result.includes('remote-debugging-port'))
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input: result,
    })
    if (!dry) await writeFile(path, result)
  }
  if (dry) {
    await offers(keys, privateKey, mac ? 'A123456789' : 'CN=Fixture')
    console.log(
      platform,
      'preflight only: both offers, trust separation, entry and feed checked',
    )
  }
} else if (mode === 'package') {
  metadata.build.publish = [
    { provider: 'generic', url: `http://127.0.0.1:${await json(portPath)}` },
  ]
  for (const version of versions) {
    metadata.version = version
    metadata.build.directories.output = join(root, version)
    await writeFile(manifest, JSON.stringify(metadata))
    execFileSync(
      mac ? 'pnpm' : 'pnpm.cmd',
      [
        'exec',
        'electron-builder',
        ...(mac
          ? ['--mac']
          : ['--win', 'nsis', '--config', 'electron-builder.signed.mjs']),
        '--publish',
        'never',
      ],
      { cwd: desktop, stdio: 'inherit', shell: !mac },
    )
  }
} else if (mode === 'notarize') {
  assert(mac)
  await mkdir('unsigned')
  for (const version of versions) {
    metadata.version = version
    await writeFile(manifest, JSON.stringify(metadata))
    await rename(
      join(root, version, archive(version)),
      join('unsigned', archive(version)),
    )
    execFileSync('python3', ['-I', 'scripts/mac-release.py', 'sign'], {
      stdio: 'inherit',
    })
    await rename('macos-release', join(root, version, 'sealed'))
  }
} else {
  assert.equal(mode, 'offer')
  const key = createPrivateKey(await readFile(keyPath))
  await unlink(keyPath)
  const identity = mac
    ? process.env.MAC_TEAM
    : await verifyWindowsExecutable(pathFor(versions[0]))
  if (!mac) await verifyWindowsExecutable(pathFor(versions[1]), identity)
  await offers(await json(join(root, 'keys.json')), key, identity)
}
function pathFor(version) {
  return join(root, version, mac ? 'sealed' : '', archive(version))
}
async function offers(keys, key, identity) {
  const frontend = await json('scripts/frontend-release.json')
  const tools = await json(join(desktop, 'src/environment-tools-release.json'))
  for (const [index, version] of versions.entries()) {
    const bytes = dry ? Buffer.from(version) : await readFile(pathFor(version))
    const payload = {
      format: 'dinkster.desktop/1',
      repository: 'Kosinkadink/Dinkster-Desktop',
      commit,
      release: index + 1,
      channel: 'stable',
      version,
      platform,
      arch,
      archive: archive(version),
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      notes: 'Disposable native replacement test',
      publisher: { kind: mac ? 'apple-team' : 'authenticode', identity },
      compatibility: {
        minimumDesktop: versions[0],
        maximumDesktopExclusive: null,
        homeProtocol: 1,
        desktopState: 1,
        frontend: { version: frontend.version, sha256: frontend.sha256 },
        tools: { manifestSha256: tools.manifest.sha256 },
      },
    }
    const envelope = signDesktopOffer(payload, key)
    const policy = { platform, arch, keys, currentVersion: versions[0] }
    assert.deepEqual(verifyDesktopOffer(envelope, policy, index === 0), payload)
    assert.throws(
      () =>
        verifyDesktopOffer(
          envelope,
          { ...policy, keys: DESKTOP_OFFER_KEYS },
          true,
        ),
      /trusted/,
    )
    if (!dry) await writeFile(join(root, `${index}.json`), envelope)
  }
}
