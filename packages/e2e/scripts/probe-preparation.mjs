import { chromium, request, expect } from '@playwright/test'
import { join, resolve } from 'node:path'
import { readFile, mkdir, stat } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { generate } from './pair-project.mjs'
import { cpuEnvironment } from './cpu-environment.mjs'
import { HomeProcess } from '../../desktop/dist/home-process.js'
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')
const mac = process.platform === 'darwin',
  root = join(process.env.RUNNER_TEMP, 'prepare-probe'),
  install = join(root, 'installation'),
  home = 'http://127.0.0.1:3638'
await mkdir(root)
const report = async (text) => console.log('PROBE:', text),
  json = async (p) => JSON.parse(await readFile(p, 'utf8'))
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
const api = await request.newContext({ timeout: 180000 }),
  get = async (path) => {
    const r = await api.get(home + '/supervisor/' + path)
    assert.equal(r.status(), 200)
    return r.json()
  }
const env = process.env
Object.assign(env, cpuEnvironment, {
  DINKSTER_HOME: join(root, 'home'),
  DINKSTER_DESKTOP_DATA: join(root, 'data'),
})
const release = join(env.RUNNER_TEMP, 'candidate'),
  manifest = join(release, 'tools-manifest.json')
const sha256 = createHash('sha256')
  .update(await readFile(manifest))
  .digest('hex')
const tools = await json(manifest)
assert.equal(tools.commit, env.MANAGER_COMMIT)
await report('Manager ' + tools.commit + ' manifest ' + sha256)
const h = new HomeProcess({
  frontend: resolve('packages/app/dist'),
  dataDirectory: root,
  desktopVersion: '0.2.11',
  tools: { manifest, sha256, release },
})
try {
  assert(!(await h.status()))
  const original = await h.start()
  assert(h.owned && original.homeId)
  await report('started')
  const pair = await readFile('packages/e2e/scripts/replace-pair.mjs', 'utf8')
  const setup = pair.slice(
    pair.indexOf('  const { plan } = await get('),
    pair.indexOf('  const before = await generate'),
  )
  await new (async () => {}).constructor(
    'get',
    'install',
    'mac',
    'assert',
    'api',
    'home',
    'expect',
    'readFile',
    'join',
    'json',
    'stat',
    'execFileSync',
    'env',
    'cpuEnvironment',
    'report',
    setup.replace('import.meta.dirname', JSON.stringify(import.meta.dirname)),
  )(
    get,
    install,
    mac,
    assert,
    api,
    home,
    expect,
    readFile,
    join,
    json,
    stat,
    execFileSync,
    env,
    cpuEnvironment,
    report,
  )
  const snapshot = (await readFile(join(install, 'current'), 'utf8')).trim()
  const record = () => json(join(install, 'runtime', snapshot, 'main.json'))
  const first = await record()
  assert(
    first.homeOwner === original.homeId &&
      first.instance &&
      Number.isSafeInteger(first.pid) &&
      first.pid > 1,
  )
  process.kill(first.pid, 0)
  await report('Setup recorded the launching Home before project open')
  const before = await generate(api, home, install, root, 'A')
  await report('generated ' + before.engine)
  assert.equal(
    before.engine,
    'sha256:8bcdc74db3dc5dc81d2cc078ce6ab6b7f0b1b1284c19dc6ff819906841de1c6a',
  )
  assert.equal(before.packs.length, 36)
  async function check(at, commit = false) {
    const status = await get('status'),
      live = await record()
    assert(
      status.state === 'ready' &&
        status.homeId === original.homeId &&
        live.homeOwner === original.homeId &&
        live.pid === first.pid &&
        live.instance === first.instance,
    )
    process.kill(first.pid, 0)
    await h.update(randomUUID(), '1'.repeat(64), async (stop) => {
      await report(at + ' prepared')
      if (commit) await stop()
    })
    if (commit) {
      assert.throws(() => process.kill(first.pid, 0), { code: 'ESRCH' })
      assert(!h.owned && !(await h.status()))
    } else process.kill(first.pid, 0)
    await report(
      at +
        ' ' +
        (commit
          ? 'committed, original engine and Home exited'
          : 'aborted, original engine retained'),
    )
  }
  await check('baseline')
  const url = new URL((await get('status')).installationFrontend)
  url.searchParams.set('dinksterProject', 'default')
  await page.goto(url.href)
  await page.getByTestId('graph-canvas').waitFor({ timeout: 120000 })
  await report('editor')
  const review = page
    .waitForResponse(
      (r) => new URL(r.url()).pathname === '/supervisor/installations/update',
      { timeout: 180000 },
    )
    .catch(() => null)
  await page
    .getByTestId('updates-navigation')
    .filter({ visible: true })
    .first()
    .click()
  await check('immediate')
  const result = await review
  await report('review ' + result?.status())
  assert.equal(result?.status(), 200)
  await result.finished()
  await check('reviewed', true)
} finally {
  await h.stop().catch(() => {})
  await api.dispose()
  await browser.close()
}
