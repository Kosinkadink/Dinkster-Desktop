"""Bind the offline Desktop handoff to immutable Actions uploads."""

import hashlib
import json
import os
import re
import sys
import zipfile
from pathlib import Path


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def require(condition):
    if not condition:
        raise ValueError('Mac tools transfer identity mismatch')


def main(mode):
    env = os.environ
    prepare = env['PREPARE'].encode()
    require(hashlib.sha256(prepare).hexdigest() == env['PREPARE_SHA256'])
    source = json.loads(prepare)
    require(source['sourceCommit'] == source['workflowCommit'] == env['TOOLS_COMMIT'])
    require(re.fullmatch('[0-9a-f]{40}', env['TOOLS_COMMIT']))
    archive = 'dinkster-tools-macos-arm64.zip'
    if mode == 'inputs':
        # Recheck the preflight relay before exposing credentials or executing tools.
        files = source['files']
        wheel, = set(files) - {archive}
        require(re.fullmatch(r'dinkster_supervisor-[A-Za-z0-9.+_]+-py3-none-any\.whl', wheel))
        require(set(files) == {archive, wheel} == {p.name for p in Path('raw').iterdir()})
        for name, expected in files.items():
            path = Path('raw', name)
            require(path.is_file() and not path.is_symlink())
            require(expected == dict(size=path.stat().st_size, sha256=digest(path)))
        return

    require(mode == 'return')
    bundle = Path('sealed.zip')
    require(digest(bundle) == env['SEALED_SHA256'])
    require(re.fullmatch('[A-Z0-9]{10}', env['MAC_TEAM']))
    require(env['GITHUB_RUN_ATTEMPT'] == '1')
    files = {}
    with zipfile.ZipFile(bundle) as upload:
        require(sorted(upload.namelist()) == [archive, 'mac-tools-evidence.json'])
        for item in upload.infolist():
            with upload.open(item) as stream:
                files[item.filename] = dict(size=item.file_size, sha256=hashlib.file_digest(stream, 'sha256').hexdigest())
        receipt = json.loads(upload.read('mac-tools-evidence.json'))
        require(receipt['team'] == env['MAC_TEAM'] and receipt['commit'] == env['TOOLS_COMMIT'])
        require(receipt['sha256'] == receipt['apple']['submittedSha256'] == files[archive]['sha256'])
    record = dict(repository=env['GITHUB_REPOSITORY'], workflow='.github/workflows/mac-tools-signing.yml',
                  workflowCommit=env['GITHUB_SHA'], sourceCommit=env['TOOLS_COMMIT'],
                  runId=int(env['GITHUB_RUN_ID']), runAttempt=1, artifactId=int(env['SEALED_ID']),
                  artifactName='mac-tools-sealed', artifactSha256=env['SEALED_SHA256'], files=files,
                  prepareSha256=env['PREPARE_SHA256'], team=env['MAC_TEAM'],
                  signerSha256=digest(Path('scripts/mac-release.py')))
    Path('return.json').write_text(json.dumps(record, sort_keys=True, separators=(',', ':')))


if __name__ == '__main__':
    main(sys.argv[1])
