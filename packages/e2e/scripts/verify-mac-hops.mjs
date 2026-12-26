import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { pipeline } from 'node:stream/promises'
import {
  DESKTOP_OFFER_KEYS,
  desktopOfferDigest,
  verifyDesktopOffer,
} from '../../desktop/src/desktop-offer.ts'
import { sha256 } from '../../desktop/src/io.ts'
import { verifyMacApp } from '../../desktop/src/mac-update.ts'

const json = async (path) => JSON.parse(await readFile(path, 'utf8'))

// Carry only the Mac subset of the reviewed prepare/resume trees to the Mac.
// Archive and record hashes come from the independent review, not the feed.
export async function macHops(input, approval, keys = DESKTOP_OFFER_KEYS) {
  const { team, channel, builds } = approval
  assert.match(team, /^[A-Z0-9]{10}$/)
  assert(['stable', 'rc'].includes(channel))
  assert.equal(builds.length, 3)
  assert.equal(new Set(builds.map((row) => row.commit)).size, 3)
  const name = `desktop-${channel}-macos-arm64.json`
  const steps = []
  for (const [index, pin] of builds.entries()) {
    const root = join(input, ['A', 'B', 'C'][index])
    const metadata = join(root, 'macos-release', 'desktop-macos-release.json')
    assert.match(pin.commit, /^[a-f0-9]{40}$/)
    assert.match(pin.version, /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/)
    assert.equal(pin.version.includes('-rc.'), channel === 'rc')
    assert.equal(await sha256(metadata), pin.receiptSha256)
    const receipt = await json(metadata)
    assert.equal(receipt.repository, 'Kosinkadink/Dinkster-Desktop')
    assert.deepEqual(receipt.platform, { os: 'macos', arch: 'arm64' })
    assert.equal(receipt.signed, true)
    assert.equal(receipt.notarized, true)
    assert.equal(receipt.team, team)
    assert.equal(receipt.commit, pin.commit)
    assert.equal(receipt.version, pin.version)
    assert.equal(receipt.archive, `Dinkster-${pin.version}-macos-arm64.zip`)
    assert.equal(receipt.sha256, pin.sha256)
    const archive = join(root, 'macos-release', receipt.archive)
    const file = await lstat(archive)
    assert(file.isFile() && file.size > 0 && file.size === receipt.size)
    assert.equal(await sha256(archive), pin.sha256)
    const previous = steps.at(-1)
    const step = { receipt, archive, name }
    if (previous) {
      const path = join(root, 'offers', name)
      assert.equal(await sha256(path), pin.offerSha256)
      step.envelope = await readFile(path, 'utf8')
      const offer = verifyDesktopOffer(step.envelope, {
        keys,
        currentVersion: previous.receipt.version,
        platform: 'macos',
        arch: 'arm64',
      })
      for (const key of ['version', 'commit', 'archive', 'size', 'sha256'])
        assert.equal(offer[key], receipt[key])
      assert.equal(offer.publisher.identity, team)
      assert.equal(offer.release, pin.release)
      assert(
        offer.release > (previous.identity?.release ?? 0),
        'Stale release sequence',
      )
      assert.deepEqual(offer.compatibility.frontend, {
        version: receipt.frontend.version,
        sha256: receipt.frontend.sha256,
      })
      assert.equal(
        offer.compatibility.tools.manifestSha256,
        receipt.tools.manifest.sha256,
      )
      step.identity = {
        fromVersion: previous.receipt.version,
        version: offer.version,
        digest: desktopOfferDigest(offer),
        release: offer.release,
      }
    }
    steps.push(step)
  }
  return steps
}

// Observe an operator-controlled rehearsal. Never automate a native prompt,
// start another copy to simulate a successor, or terminate an unknown process.
async function observe(root, steps, approval) {
  assert.equal(process.platform, 'darwin')
  assert.equal(process.arch, 'arm64')
  assert(process.stdin.isTTY)
  await mkdir(root, { mode: 0o700 })
  assert.equal(await realpath(root), root)
  for (const folder of [
    'home',
    'data',
    'electron',
    'library',
    'tmp',
    'config',
    'cache',
    'xdg',
  ])
    await mkdir(join(root, folder), { mode: 0o700 })
  const marker = `proof-${randomUUID()}`
  const installed = join(root, 'installed')
  const app = join(installed, 'Dinkster.app')
  const data = join(root, 'data')
  const status = async (path) => {
    const response = await fetch(`http://127.0.0.1:3638/${path}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  await assert.rejects(
    status('supervisor/status'),
    (error) => error.cause?.code === 'ECONNREFUSED',
  )
  await mkdir(installed, { mode: 0o700 })
  execFileSync(
    '/usr/bin/ditto',
    ['-x', '-k', '--qtn', steps[0].archive, installed],
    { timeout: 120000 },
  )
  await verifyMacApp(app, steps[0].receipt.version, approval.team)
  const prefix = `/${randomUUID()}`
  let active
  const delivered = new Set()
  const server = createServer(async (req, res) => {
    const step = active
    if (!step || req.method !== 'GET') return res.writeHead(404).end()
    res.setHeader('cache-control', 'no-store')
    if (req.url === `${prefix}/${step.name}`) return res.end(step.envelope)
    if (req.url !== `${prefix}/${step.receipt.archive}`)
      return res.writeHead(404).end()
    try {
      res.setHeader('content-length', step.receipt.size)
      await pipeline(createReadStream(step.archive), res)
      delivered.add(step)
    } catch {
      res.destroy()
    }
  })
  await new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  const evidence = []
  try {
    console.log({
      app,
      marker,
      argument: `--user-data-dir=${join(root, 'electron')}`,
      environment: {
        HOME: join(root, 'home'),
        DINKSTER_HOME: join(root, 'home', '.dinkster'),
        DINKSTER_LIBRARY_ROOT: join(root, 'library'),
        DINKSTER_DESKTOP_DATA: data,
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_CACHE_HOME: join(root, 'cache'),
        XDG_DATA_HOME: join(root, 'xdg'),
        TMPDIR: join(root, 'tmp'),
        DINKSTER_UPDATE_FEED_URL: `http://127.0.0.1:${server.address().port}${prefix}`,
      },
    })
    for (const step of steps) {
      active = step.identity ? step : undefined
      const { version, commit, team } = step.receipt
      await prompt.question(
        active
          ? `Check for updates, restart to ${version}, reopen the project and press Return: `
          : `Open ${version}, rename the default project to ${marker} and press Return: `,
        { signal: AbortSignal.timeout(15 * 60_000) },
      )
      active = undefined
      const lock = join(data, 'engine', 'lifecycle.lock')
      const owner = await json(lock)
      assert(Number.isSafeInteger(owner.pid) && owner.pid > 0)
      const ps = (pid, field) =>
        execFileSync('/bin/ps', ['-p', String(pid), '-o', `${field}=`], {
          encoding: 'utf8',
          timeout: 5000,
        }).trim()
      assert.equal(
        ps(owner.pid, 'comm'),
        join(app, 'Contents', 'MacOS', 'Dinkster'),
      )
      const files = execFileSync(
        '/usr/sbin/lsof',
        ['-a', '-p', String(owner.pid), '-Fn'],
        { encoding: 'utf8', timeout: 10000 },
      )
      assert(
        files
          .split('\n')
          .some((line) => line.startsWith(`n${join(root, 'electron')}/`)),
        'Lost Electron profile',
      )
      await verifyMacApp(app, version, team)
      const home = await status('supervisor/status')
      assert.equal(home.role, 'home')
      assert.equal(home.state, 'stopped')
      assert(
        home.instance &&
          Number.isSafeInteger(home.supervisor.pid) &&
          home.supervisor.pid > 0,
      )
      assert.equal(Number(ps(home.supervisor.pid, 'ppid')), owner.pid)
      assert(
        !evidence.some(
          (row) => row.pid === owner.pid || row.instance === home.instance,
        ),
      )
      const { project } = await status('api/projects/default')
      assert.equal(project.id, 'default')
      assert.equal(project.deleted, false)
      assert.equal(project.name, marker)
      if (step.identity) {
        assert(delivered.has(step), 'No private archive delivery')
        const journal = await json(
          join(
            data,
            'updates',
            `${approval.channel}-macos-arm64`,
            'journal.json',
          ),
        )
        assert(!journal.queued && !journal.attempt)
        const { id, ...identity } = journal.healthy
        assert(id)
        assert.deepEqual(identity, step.identity)
      }
      assert.deepEqual(await json(lock), owner)
      evidence.push({
        version,
        commit,
        pid: owner.pid,
        instance: home.instance,
        marker,
        identity: step.identity,
      })
      await writeFile(
        join(root, `${version}.json`),
        JSON.stringify(evidence.at(-1)),
        { flag: 'wx' },
      )
    }
  } finally {
    prompt.close()
    server.close()
    server.closeAllConnections()
  }
}

if (import.meta.main) {
  const [mode, input, pins, root] = process.argv.slice(2)
  assert(['check', 'observe'].includes(mode) && input && pins)
  const approval = await json(pins)
  const steps = await macHops(resolve(input), approval)
  console.log(
    'Offline inputs verified only:',
    steps.map((step) => step.receipt.version),
  )
  if (mode === 'observe') await observe(resolve(root), steps, approval)
}
