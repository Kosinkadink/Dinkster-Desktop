// Offline only. The setup Mac and the independent verifier use separate lanes.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCandidate, seal } from './mac-candidate.mjs'

const archive = 'dinkster-tools-macos-arm64.zip'
const evidence = 'mac-tools-evidence.json'
const signer = fileURLToPath(new URL('./mac-release.py', import.meta.url))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const inspection = (result) => sha('inspection/1\n' + result)
const info = (bytes) => ({ sha256: sha(bytes), size: bytes.length })
const write = (path, bytes) => writeFileSync(path, bytes, { flag: 'wx' })

function check(ok) {
  if (!ok) throw new Error('Private tools transfer mismatch')
}

function read(path) {
  check(lstatSync(path).isFile())
  return readFileSync(path)
}

function pair(dir, name) {
  check(lstatSync(dir).isDirectory() && readdirSync(dir).length === 2)
  return [read(join(dir, name)), read(join(dir, archive))]
}

function extract(dir, name, extra, bytes) {
  mkdirSync(dir)
  write(join(dir, name), extra)
  write(join(dir, archive), bytes)
}

function inputs(prepare, wheel, bytes) {
  check(sha(prepare) === identity.prepareSha256)
  const source = JSON.parse(prepare)
  check(
    source.repository === 'Kosinkadink/Dinkster' &&
      source.workflow === '.github/workflows/mac-tools-rehearsal.yml' &&
      source.artifactName === 'mac-tools-inputs' &&
      source.runAttempt === 1 &&
      Number.isSafeInteger(source.runId) &&
      source.runId > 0 &&
      source.sourceCommit === identity.sourceCommit &&
      source.workflowCommit === identity.sourceCommit,
  )
  const names = Object.keys(source.files)
  const name = names.find((file) => file !== archive)
  check(
    names.length === 2 &&
      /^dinkster_supervisor-[a-zA-Z0-9.+_]+-py3-none-any\.whl$/.test(name),
  )
  if (!wheel) [wheel, bytes] = pair('raw', name)
  for (const [file, data] of [
    [name, wheel],
    [archive, bytes],
  ]) {
    check(
      source.files[file].size === data.length &&
        source.files[file].sha256 === sha(data),
    )
  }
  return { name, wheel, bytes }
}

function record(receipt, bytes, candidate) {
  const proof = JSON.parse(receipt)
  check(proof.team === identity.team && proof.commit === identity.sourceCommit)
  check(
    proof.apple.status === 'Accepted' &&
      proof.apple.submittedSha256 === proof.sha256 &&
      proof.sha256 === sha(bytes),
  )
  const result = {
    ...identity,
    artifactName: 'mac-tools-sealed',
    files: { [archive]: info(bytes), [evidence]: info(receipt) },
    repository: 'Kosinkadink/Dinkster-Desktop',
    transferSha256: sha(candidate),
    workflow: '.github/workflows/mac-tools-signing.yml',
  }
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(result).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  )
}

process.umask(0o077)
const env = process.env
const mode = process.argv[2]
check(!('GITHUB_ACTIONS' in env) && env.DESKTOP_RUN_ATTEMPT === '1')
const identity = {
  prepareSha256: env.PREPARE_SHA256,
  runAttempt: 1,
  runId: Number(env.DESKTOP_RUN_ID),
  signerSha256: sha(read(signer)),
  sourceCommit: env.DINKSTER_COMMIT,
  team: env.MAC_TEAM,
  workflowCommit: env.DESKTOP_COMMIT,
}
check(Number.isSafeInteger(identity.runId) && identity.runId > 0)
check(
  /^[0-9a-f]{64}$/.test(identity.prepareSha256) &&
    /^[A-Z0-9]{10}$/.test(identity.team),
)
for (const commit of [identity.sourceCommit, identity.workflowCommit])
  check(/^[0-9a-f]{40}$/.test(commit))

if (mode === 'verify') {
  check(
    !['CANDIDATE_KEY', 'P12_BASE64', 'P12_PASSWORD', 'NOTARY_BASE64'].some(
      (key) => key in env,
    ),
  )
  const { name } = inputs(read('prepare.json'))
  const inspected = () =>
    record(...pair('inspected', evidence), read('candidate.bin'))
  const result = inspected()
  check(inspection(result) === env.INSPECTION_SHA256)
  execFileSync(
    'python3',
    [
      '-IB',
      signer,
      'verify-tools',
      join('raw', archive),
      join('raw', name),
      'inspected',
    ],
    {
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.cwd(),
        TOOLS_COMMIT: identity.sourceCommit,
        MAC_TEAM: identity.team,
      },
      stdio: 'ignore',
      timeout: 600000,
    },
  )
  check(inspected() === result)
  write('return.json', result)
} else {
  const key = Buffer.from(readFileSync(0, 'utf8').trim(), 'base64')
  check(key.length === 32)
  const inbound = ['pack', 'unpack'].includes(mode)
  const context = Buffer.from(
    JSON.stringify(['dinkster.mac-tools/1', inbound, identity]),
  )
  if (mode === 'pack') {
    const prepare = read('prepare.json')
    const { wheel, bytes } = inputs(prepare)
    write(
      'inputs.bin',
      seal(
        key,
        [prepare.toString('base64'), wheel.toString('base64')],
        bytes,
        context,
      ),
    )
  } else if (mode === 'unpack') {
    const [[source, data], bytes] = openCandidate(
      key,
      read('inputs.bin'),
      context,
    )
    const { name, wheel } = inputs(
      Buffer.from(source, 'base64'),
      Buffer.from(data, 'base64'),
      bytes,
    )
    extract('raw', name, wheel, bytes)
  } else if (mode === 'seal') {
    const [receipt, bytes] = pair('sealed', evidence)
    write(
      'candidate.bin',
      seal(key, receipt.toString('base64'), bytes, context),
    )
  } else {
    check(mode === 'inspect')
    const candidate = read('candidate.bin')
    const [data, bytes] = openCandidate(key, candidate, context)
    const receipt = Buffer.from(data, 'base64')
    const digest = inspection(record(receipt, bytes, candidate))
    extract('inspected', evidence, receipt, bytes)
    console.log(digest)
  }
}
