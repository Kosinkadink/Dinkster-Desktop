"""Rehearse the offline transfer with Dinkster's disposable signer, never native installers."""

import base64
import hashlib
import json
import subprocess
import sys
import tempfile
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

desktop = Path(__file__).resolve().parents[3]
producer = Path(sys.argv[1]).resolve(strict=True)
repository = 'Kosinkadink/Dinkster-Desktop'


def head(repo):
    return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=repo, text=True).strip()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def record(path, value):
    data = json.dumps(value, sort_keys=True, separators=(',', ':')).encode()
    path.write_bytes(data)
    return digest(data)


def upload(root, folder, name, repo, commit, run, binding):
    archive = root / f'{name}.zip'
    files = {}
    with zipfile.ZipFile(archive, 'x') as bundle:
        for path in sorted(folder.rglob('*')):
            if path.is_file():
                member = path.relative_to(folder).as_posix()
                data = path.read_bytes()
                bundle.writestr(member, data)
                files[member] = dict(size=len(data), sha256=digest(data))
    evidence = root / 'evidence'
    workflow = 'publish-desktop' if repo == repository else 'fixture-desktop-offers'
    pin = dict(workflow=f'.github/workflows/{workflow}.yml', workflowCommit=commit,
               runId=run, runAttempt=2, artifactId=run + 100, artifactSha256=digest(archive.read_bytes()))
    identity = dict(**pin, repository=repo, artifactName=name)
    expires = datetime.now(timezone.utc) + timedelta(hours=1)
    owner = dict(full_name=repo, id=654321 if repo == repository else 123456)
    job = run + 300
    status = dict(status='completed', conclusion='success', head_sha=commit, run_attempt=2)
    record(evidence / f'{name}.run.json', dict(**status, id=run, event='workflow_dispatch',
           repository=owner, head_repository=owner, path=pin['workflow']))
    record(evidence / f'{name}.job.json', dict(**status, id=job, run_id=run,
           url=f'https://api.github.com/repos/{repo}/actions/jobs/{job}'))
    record(evidence / f'{name}.upload.json', dict(jobId=job, runId=run, runAttempt=2,
           artifactId=pin['artifactId'], artifactSha256=pin['artifactSha256'], **binding))
    record(evidence / f'{name}.artifact.json', dict(id=pin['artifactId'], name=name,
           digest='sha256:' + pin['artifactSha256'], expired=False, expires_at=expires.isoformat(),
           workflow_run=dict(id=run, head_sha=commit, repository_id=owner['id'], head_repository_id=owner['id'])))
    return dict(pin, jobId=run + 300), dict(**identity, files=files)


def rehearse(root, version, channel):
    source = head(desktop)
    tag = f'desktop-v{version}'
    binding = dict(sourceCommit=source, tag=tag)
    evidence = root / 'evidence'
    evidence.mkdir()
    assets = root / 'assets'
    subject = 'CN=Fixture, O=Offline, C=US'
    team = 'ABC1234567'
    archives = {}
    feed = 'latest' if channel == 'stable' else 'rc'
    for folder, suffix, attrs in [
        ('release', '-Setup.exe', dict(publisher=subject)),
        ('linux-release', '-linux-x86_64.AppImage', dict(platform=dict(os='linux', arch='x64'))),
        ('macos-release', '-macos-arm64.zip', dict(
            platform=dict(os='macos', arch='arm64'), signed=True, notarized=True, team=team,
            signer=f'Developer ID Application: Fixture ({team})',
            apple=dict(status='Accepted', id='11111111-2222-3333-4444-555555555555',
                       submittedSha256=digest(b'fixture submission')))),
    ]:
        location = assets / folder
        location.mkdir(parents=True)
        name = f'Dinkster-{version}{suffix}'
        data = f'non-executable fixture: {name}'.encode()
        (location / name).write_bytes(data)
        archives[name] = digest(data)
        record(location / f'desktop-{folder}.json', dict(
            repository=repository, commit=source, version=version, archive=name, size=len(data),
            sha256=archives[name], frontend=json.loads((desktop / 'scripts/frontend-release.json').read_bytes()),
            tools=json.loads((desktop / 'packages/desktop/src/environment-tools-release.json').read_bytes()), **attrs))
        if folder == 'release':
            (location / f'{name}.blockmap').write_bytes(b'fixture blockmap')
        if folder != 'macos-release':
            sha = base64.b64encode(hashlib.sha512(data).digest()).decode()
            manifest = feed + ('-linux' if folder == 'linux-release' else '')
            record(location / f'{manifest}.yml', dict(version=version, path=name, sha512=sha,
                                                     files=[dict(url=name, size=len(data), sha512=sha)]))

    def node(script):
        return subprocess.check_output(['node', '--input-type=module', '-e', '''
            import assert from 'node:assert/strict'
            import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
            import { desktopHandoff } from './scripts/desktop-handoff.mjs'
            import { writeInstallerChecksums } from './scripts/desktop-offer.mjs'
            import { verifyUpdateFeed } from './packages/desktop/scripts/verify-update-feed.mjs'
            const [, root, source, version] = process.argv
            const evidence = `${root}/evidence`
            const read = name => JSON.parse(readFileSync(`${root}/${name}.json`))
        ''' + script, root, source, version], cwd=desktop, text=True)

    node('await writeInstallerChecksums(`${root}/assets`, source, version)')
    prepare, inventory = upload(root, assets, 'desktop-release-assets', repository, source, 101, binding)
    record(root / 'pins.json', dict(prepare=prepare))
    result = json.loads(node('''
        console.log(JSON.stringify(await desktopHandoff('prepare', root, root, read('pins'), source, version, evidence)))
    '''))
    frozen = Path(result['root'])
    prepare['recordSha256'] = record(root / 'prepare.json', dict(**inventory, sourceCommit=source, tag=tag))
    if result['prepareSha256'] != prepare['recordSha256'] or (frozen / 'prepare.json').read_bytes() != (root / 'prepare.json').read_bytes():
        raise ValueError('Unexpected Desktop prepare inventory')

    policy = dict(tag=tag, channel=channel, commit=source, release=23, previous_releases={channel: 22},
                  minimum_desktop='1.0.0', maximum_desktop_exclusive='3.0.0', notes='Offline fixture',
                  windows_subject=subject, apple_team=team, approved_archives=archives)
    output = root / 'offers'
    signer = [sys.executable, '-B', '-m', 'tests.fixtures.desktop_offers',
              desktop, frozen, root / 'approval.json', output]
    record(root / 'approval.json', dict(policy, windows_subject='CN=Fixture, O=Other, C=US'))
    refused = subprocess.run(signer, cwd=producer, capture_output=True)
    if not refused.returncode or b'Authenticode subject' not in refused.stderr or output.exists():
        raise ValueError('Expected refusal before signing for a different Windows publisher')
    record(root / 'approval.json', policy)
    keys = subprocess.check_output(signer, cwd=producer)
    record(root / 'keys.json', json.loads(keys))
    record(evidence / 'previous-releases.json', policy['previous_releases'])
    binding.update(channel=channel, release=policy['release'], prepareSha256=prepare['recordSha256'])
    # The producer checkout is not an approved signing workflow revision.
    offers, returned = upload(root, output, 'desktop-offers', 'Kosinkadink/Dinkster', 'b' * 40, 102, binding)
    offers['release'] = policy['release']
    returned.update(sourceCommit=source, tag=tag, channel=channel, release=offers['release'])
    offers['recordSha256'] = record(root / 'offers.json', dict(returned, prepareSha256='0' * 64))
    record(root / 'pins.json', dict(prepare=prepare, offers=offers))
    node('''
        await assert.rejects(desktopHandoff('resume', root, root, read('pins'), source, version, evidence, read('keys')),
                             /Transfer differs/)
    ''')
    offers['recordSha256'] = record(root / 'offers.json', dict(returned, prepareSha256=prepare['recordSha256']))
    record(root / 'pins.json', dict(prepare=prepare, offers=offers))
    print(node('''
        const pins = read('pins')
        const resume = keys => desktopHandoff('resume', root, root, pins, source, version, evidence, keys)
        await assert.rejects(resume(), /signature/)
        let refused = 0
        const reject = async (name, change) => {
          const file = `${evidence}/${name}.json`
          const bytes = readFileSync(file)
          const value = JSON.parse(bytes)
          change(value)
          writeFileSync(file, JSON.stringify(value))
          await assert.rejects(resume(read('keys')), { code: 'ERR_ASSERTION' })
          assert(!readdirSync(root).some(entry => entry.startsWith('resume-')))
          writeFileSync(file, bytes)
          refused++
        }
        for (const name of ['desktop-release-assets', 'desktop-offers']) {
          await reject(`${name}.run`, r => r.id++)
          await reject(`${name}.run`, r => r.run_attempt++)
          await reject(`${name}.run`, r => r.path = '.github/workflows/other.yml')
          await reject(`${name}.run`, r => r.head_repository.full_name = 'fork/Dinkster')
          await reject(`${name}.run`, r => r.head_sha = 'a'.repeat(40))
          await reject(`${name}.run`, r => r.conclusion = 'failure')
          await reject(`${name}.job`, j => j.run_id++)
          await reject(`${name}.job`, j => j.run_attempt--)
          await reject(`${name}.job`, j => j.conclusion = 'skipped')
          await reject(`${name}.upload`, u => u.runAttempt--)
          await reject(`${name}.upload`, u => u.jobId++)
          await reject(`${name}.upload`, u => u.artifactId++)
          await reject(`${name}.upload`, u => u.sourceCommit = '0'.repeat(40))
          await reject(`${name}.artifact`, a => a.workflow_run.id++)
          await reject(`${name}.artifact`, a => a.workflow_run.repository_id++)
          await reject(`${name}.artifact`, a => a.id++)
          await reject(`${name}.artifact`, a => a.digest = 'sha256:' + '0'.repeat(64))
          await reject(`${name}.artifact`, a => a.expired = true)
          await reject(`${name}.artifact`, a => a.expires_at = '2000-01-01T00:00:00Z')
        }
        await reject('desktop-offers.upload', u => u.prepareSha256 = '0'.repeat(64))
        const channel = read('offers').channel
        for (const value of [undefined, pins.offers.release, pins.offers.release + 1])
          await reject('previous-releases', counters => counters[channel] = value)
        console.log(`${version}: refused ${refused} mismatched or replayed transfers without leaving output`)
        const result = await resume(read('keys'))
        await verifyUpdateFeed(`${result.root}/release`, version, 'win32')
        await verifyUpdateFeed(`${result.root}/linux-release`, version, 'linux')
        for (const name of Object.keys(read('prepare').files)) {
          assert.deepEqual(readFileSync(`${result.root}/${name}`), readFileSync(`${root}/assets/${name}`))
        }
        console.log(`${version}: 10 unchanged assets, 3 verified offers, production trust refused fixture`)
    '''), end='')


print(f'Desktop {head(desktop)}, Dinkster {head(producer)}')
for version, channel in [('2.0.0', 'stable'), ('2.0.0-rc.1', 'rc')]:
    with tempfile.TemporaryDirectory() as scratch:
        rehearse(Path(scratch), version, channel)
