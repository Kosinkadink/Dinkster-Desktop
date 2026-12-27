"""Sign a pinned, credential-free build or independently check its final ZIP."""

import base64
import hashlib
import http.client
import json
import os
import plistlib
import re
import secrets
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import zipfile
from contextlib import contextmanager
from pathlib import Path


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def run(*args, stdin=None):
    # Child diagnostics may include identity information. Never forward them.
    result = subprocess.run(args, input=stdin, capture_output=True, env=child_env)
    if result.returncode and args[0] == 'codesign':
        operation = 'sign' if '--sign' in args else 'verify' if '--verify' in args else 'inspect'
        diagnostic = result.stderr.lower()
        categories = {
            b'unable to build chain': 'certificate chain unavailable',
            b'cssmerr_tp_not_trusted': 'untrusted certificate',
            b'user interaction is not allowed': 'keychain interaction denied',
            b'errsecinteractionnotallowed': 'keychain interaction denied',
            b'no identity found': 'identity unavailable',
            b'timestamp': 'timestamp service',
            b'errsecinternalcomponent': 'internal Security framework error',
            b'resource fork': 'unsupported file metadata',
            b'permission denied': 'permission denied',
        }
        reason = next((label for marker, label in categories.items() if marker in diagnostic), 'unclassified')
        raise ValueError(f'codesign {operation} failed (exit {result.returncode}): {reason}')
    require(not result.returncode, f'{args[0]} failed (exit {result.returncode})')
    return (result.stdout or result.stderr).decode()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def native_files(root):
    for path in root.rglob('*'):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open('rb') as stream:
            magic = stream.read(4).hex()
        if magic in ('cffaedfe', 'feedfacf', 'cefaedfe', 'feedface',
                     'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'):
            require('arm64' in run('lipo', '-archs', path).split(), 'Missing arm64 slice')
            yield path


@contextmanager
def identity(work, team):
    p12 = work / 'identity.p12'
    keychain = work / 'signing.keychain-db'
    password = os.environ.pop('P12_PASSWORD')
    require(re.fullmatch('[A-Za-z0-9]{24,128}', password), 'Invalid export password format')
    require(re.fullmatch(r'[\w./-]+', str(work)), 'Unexpected temporary directory')
    p12.write_bytes(base64.b64decode(os.environ.pop('P12_BASE64'), validate=True))
    unlock = secrets.token_hex(32)

    def security(command):
        # Interactive mode reads a single command from a pipe, never process argv.
        run('security', '-i', stdin=(command + '\n').encode())

    original = shlex.split(run('security', 'list-keychains', '-d', 'user'))
    try:
        security(f'create-keychain -p {unlock} {keychain}')
        run('security', 'list-keychains', '-d', 'user', '-s', keychain, *original)
        security(f'unlock-keychain -p {unlock} {keychain}')
        security(f'import {p12} -k {keychain} -P {password} -T /usr/bin/codesign')
        security(f'set-key-partition-list -S apple-tool:,apple: -s -k {unlock} {keychain}')
        matches = re.findall(r'([A-F0-9]{40}) "(Developer ID Application: .+? \(' + team + r'\))"',
                             run('security', 'find-identity', '-v', '-p', 'codesigning', keychain))
        require(len(matches) == 1, 'Expected one valid Developer ID Application identity for this team')
        fingerprint, name = matches[0]
        pem = run('security', 'find-certificate', '-c', name, '-p', keychain).encode()
        check = subprocess.run(['openssl', 'x509', '-checkend', '2592000', '-noout'],
                               input=pem, capture_output=True, env=child_env)
        if check.returncode:
            print('::warning::Renew Developer ID Application within 30 days')
        yield ['--keychain', keychain, '--sign', fingerprint, '--timestamp'], name
    finally:
        try:
            run('security', 'list-keychains', '-d', 'user', '-s', *original)
        finally:
            if keychain.exists():
                run('security', 'delete-keychain', keychain)


def sign(path, flags, entitlements=None):
    options = ['--entitlements', entitlements] if entitlements else []
    run('codesign', '--force', '--options', 'runtime', *flags, *options, path)


def verify(path, team, *, notarized=False):
    # Without the leading '=', codesign reads the requirement as a filename.
    requirement = ('anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists '
                   f'and certificate leaf[subject.OU] = "{team}"')
    if notarized:
        requirement += ' and notarized'
    run('codesign', '--verify', '--strict', '--all-architectures', '-R', '=' + requirement, path)
    details = run('codesign', '-dvvv', path)
    require(re.search(r'^CodeDirectory .*flags=.*\bruntime\b', details, re.M)
            and re.search(r'^Timestamp=.+', details, re.M), 'Missing hardened runtime or timestamp')
    return details


def mac_row(data):
    row, = [r for r in data['artifacts'] if r['name'] == 'dinkster-tools-macos-arm64.zip']
    return row


def update(row, path):
    row.update(size=path.stat().st_size, sha256=digest(path))


def tools(app, work, team, flags=None):
    resources = app / 'Contents/Resources'
    pin = json.loads(Path('packages/desktop/src/environment-tools-release.json').read_text())
    sealed = resources / 'mac-tools-release.json'
    manifest = resources / 'tools/tools-manifest.json'
    archive = resources / 'tools/dinkster-tools-macos-arm64.zip'
    row = mac_row(pin)
    # Only the original unsealed 0.0.19 pin needs in-app Developer ID signing.
    # A failed ticket check on a standalone release must never trigger re-signing.
    bootstrap = row['sha256'] == '1fb81db76df6584b6da4c861090511be8dc6ec515d9cb05619bd834752cca430'
    if flags is None and bootstrap:
        update(row, archive)
        update(pin['manifest'], manifest)
    require(json.loads(sealed.read_text()) == pin and digest(manifest) == pin['manifest']['sha256']
            and digest(archive) == row['sha256'], 'Tools pin mismatch')
    data = json.loads(manifest.read_text())
    require(mac_row(data) == row and data['commit'] == pin['commit'], 'Tools manifest mismatch')
    if not bootstrap and team:
        return tools_payload(archive, work, team, None, None, notarized=True)
    names = tools_payload(archive, work, team, flags, archive)
    if flags is not None:
        update(row, archive)
        mac_row(data).update(row)
        manifest.write_text(json.dumps(data) + '\n')
        update(pin['manifest'], manifest)
        sealed.write_text(json.dumps(pin) + '\n')
    return names


def tools_payload(archive, work, team, flags, target, *, notarized=False):
    payload = work / 'payload'
    with zipfile.ZipFile(archive) as original:
        members = original.infolist()
        for entry in members:
            path = Path(entry.filename)
            mode = entry.external_attr >> 16
            require(path.parts[:1] == ('python',) and '..' not in path.parts and str(path) == entry.filename
                    and '\\' not in entry.filename and mode & 0o170000 == 0o100000, 'Invalid tools member')
            dest = payload / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as stream:
                stream.write(original.read(entry))
            dest.chmod(mode & 0o777)
    files = list(native_files(payload))
    names = [str(p.relative_to(payload)) for p in files]
    require({'python/bin/python3', 'python/bin/uv', 'python/bin/uvx'} <= set(names), 'Missing native tools')
    if flags is None:
        for path in files:
            verify(path, team, notarized=notarized)
    else:
        for path in files:
            sign(path, flags)
        with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as output:
            for entry in members:
                output.write(payload / entry.filename, entry.filename)
    return names


def sign_app(app, work, flags):
    jit = work / 'jit.plist'
    jit.write_bytes(plistlib.dumps({'com.apple.security.cs.allow-jit': True}))
    for path in native_files(app):
        if path.parent.name != 'MacOS':
            sign(path, flags)
    bundles = [p for p in app.rglob('*') if not p.is_symlink() and p.is_dir()
               and p.suffix in ('.app', '.framework', '.xpc', '.appex')]
    for bundle in sorted(bundles, key=lambda p: len(p.parts), reverse=True):
        uses_v8 = bundle.name.endswith((' Helper.app', ' Helper (Renderer).app'))
        sign(bundle, flags, jit if uses_v8 else None)
    sign(app, flags, jit)
    run('codesign', '--verify', '--deep', '--strict', app)


def pack(app, target):
    run('ditto', '-c', '-k', '--keepParent', '--sequesterRsrc', app, target)


def unpack(archive, work):
    work.mkdir(parents=True)
    run('ditto', '-x', '-k', archive, work)
    app = work / 'Dinkster.app'
    require(list(work.iterdir()) == [app] and not app.is_symlink(), 'Unexpected ZIP contents')
    info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
    require(info['CFBundleDisplayName'] == info['CFBundleExecutable'] == 'Dinkster', 'Wrong application name')
    require(info['CFBundleIdentifier'] == 'com.dinkster.desktop' and info['LSMinimumSystemVersion'] == '14.0.0'
            and info['CFBundleShortVersionString'] == version, 'Wrong application identity')
    require(run('lipo', '-archs', app / 'Contents/MacOS/Dinkster').strip() == 'arm64', 'Wrong architecture')
    return app


def notarize(app, work, archive):
    candidate = work / 'submission.zip'
    pack(app, candidate)
    apple = submit(candidate, work)
    run('xcrun', 'stapler', 'staple', app)
    pack(app, archive)
    return apple


def submit(candidate, work):
    key = work / 'notary.p8'
    key.write_bytes(base64.b64decode(os.environ.pop('NOTARY_BASE64'), validate=True))
    response = json.loads(run('xcrun', 'notarytool', 'submit', candidate, '--key', key,
                              '--key-id', os.environ['NOTARY_ID'], '--issuer', os.environ['NOTARY_ISSUER'],
                              '--wait', '--timeout', '30m', '--output-format', 'json'))
    require(response['status'] == 'Accepted', 'Apple did not accept this submission')
    return {'id': response['id'], 'status': response['status'], 'submittedSha256': digest(candidate)}


def check_supervisor(archive, wheel):
    with zipfile.ZipFile(archive) as payload, zipfile.ZipFile(wheel) as source:
        [home] = [name for name in payload.namelist() if name.endswith('/site-packages/dinkster_supervisor/home.py')]
        prefix = home.removesuffix('dinkster_supervisor/home.py')
        require('dinkster_supervisor/home.py' in source.namelist(), 'Missing Home in supervisor wheel')
        for name in source.namelist():
            # Installers rewrite RECORD. The supervisor wheel itself is pure Python.
            if not name.endswith(('.dist-info/RECORD', '/')):
                require(source.read(name) == payload.read(prefix + name), 'Supervisor wheel differs from tools')


def standalone(mode, raw, wheel, output, work, team):
    commit = os.environ['TOOLS_COMMIT']
    require(re.fullmatch('[0-9a-f]{40}', commit) and re.fullmatch('[A-Z0-9]{10}', team), 'Invalid source or team')
    require(raw.name == 'dinkster-tools-macos-arm64.zip' and wheel.match('dinkster_supervisor-*.whl'),
            'Unexpected tools inputs')
    archive = output / raw.name
    receipt = output / 'mac-tools-evidence.json'
    evidence = dict(schema='dinkster.mac-tools/1', commit=commit, wheel=dict(name=wheel.name, sha256=digest(wheel)),
                    rawSha256=digest(raw), archive=raw.name, team=team)
    if mode == 'sign-tools':
        check_supervisor(raw, wheel)
        output.mkdir()
        with identity(work, team) as (flags, _):
            tools_payload(raw, work, team, flags, archive)
        # Standalone ZIPs cannot be stapled. Ship exactly the bytes Apple accepted.
        apple = submit(archive, work)
    else:
        recorded = json.loads(receipt.read_text())
        apple = recorded['apple']
    update(evidence, archive)
    require(apple['status'] == 'Accepted' and re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', apple['id'], re.I)
            and apple['submittedSha256'] == evidence['sha256'] != evidence['rawSha256'],
            'Missing Apple acceptance for this ZIP')
    evidence['apple'] = apple
    if mode == 'verify-tools':
        require(evidence == recorded, 'Standalone tools provenance mismatch')
        check_supervisor(archive, wheel)
    relocated = work / 'relocated Home tools'
    tools_payload(archive, relocated, team, None, None, notarized=True)
    if mode == 'sign-tools':
        receipt.write_text(json.dumps(evidence, indent=2) + '\n')
    else:
        # Only the independent job without signing authority executes the payload.
        require(not any(name in os.environ for name in ('P12_BASE64', 'P12_PASSWORD', 'NOTARY_BASE64', 'CANDIDATE_KEY')),
                'Run relocation checks in an isolated credential-free job')
        binary = relocated / 'payload/python/bin'
        run(binary / 'python3', '-I', '-m', 'dinkster_supervisor.environment', '--help')
        run(binary / 'uv', '--version')
        run(binary / 'uvx', '--version')


def check_download(archive, work, team):
    app = unpack(archive, work / 'download')
    run('codesign', '--verify', '--deep', '--strict', app)
    details = verify(app, team)
    run('xcrun', 'stapler', 'validate', app)
    run('spctl', '--assess', '--type', 'execute', app)
    native = list(native_files(app))
    for path in native:
        verify(path, team)
    inventory = {'app': [str(p.relative_to(app)) for p in native],
                 'tools': tools(app, work, team)}
    (app / 'Contents/Resources/mac-tools-release.json').write_text('{}')
    result = subprocess.run(['codesign', '--verify', '--deep', '--strict', app], capture_output=True, env=child_env)
    require(result.returncode != 0, 'Modified copy passed validation')
    return inventory, re.search(r'^Authority=(.+)$', details, re.M)[1]


def smoke(archive, work, expected):
    require(digest(archive) == expected, 'Sealed ZIP digest mismatch')
    app = unpack(archive, work / 'startup')
    run('codesign', '--verify', '--deep', '--strict', app)
    run('spctl', '--assess', '--type', 'execute', app)
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 3638))  # Desktop must not adopt an existing Home.

    env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(work), 'TMPDIR': str(work),
           'DINKSTER_HOME': str(work / 'home'), 'DINKSTER_DESKTOP_DATA': str(work / 'desktop')}
    events = work / 'lifecycle.log'
    with events.open('xb') as log:
        desktop = subprocess.Popen([app / 'Contents/MacOS/Dinkster', '--use-mock-keychain',
                                    f'--user-data-dir={work}/profile'],
                                   cwd=work, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=log)
    try:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            require(desktop.poll() is None, 'Desktop exited during startup')
            lines = events.read_bytes().split(b'\n')[:-1]
            records = (json.loads(line) for line in lines if line.startswith(b'{"event":'))
            seen = {event['event'] for event in records if event.get('pid') == desktop.pid}
            require(not seen.intersection({'startup-failed', 'renderer-gone'}), 'Desktop startup failed')
            if {'navigation-finished', 'windows-loaded'} <= seen:
                break
            time.sleep(0.2)
        else:
            raise TimeoutError('Desktop window did not load')

        record = json.loads((work / 'home/home.json').read_bytes())
        connection = http.client.HTTPConnection('127.0.0.1', 3638, timeout=5)
        try:
            connection.request('GET', '/supervisor/status')
            response = connection.getresponse()
            require(response.status == 200, 'Home status failed')
            status = json.load(response)
        finally:
            connection.close()
        pid = record['pid']
        require(record['url'] == 'http://127.0.0.1:3638' and status['role'] == 'home'
                and status['protocol'] == 1 and status['instance'] and status['supervisor']['pid'] == pid
                and int(run('/bin/ps', '-p', str(pid), '-o', 'ppid=')) == desktop.pid,
                'Desktop does not own Home')
    finally:
        if desktop.poll() is None:
            try:
                subprocess.run(['/usr/bin/swift', '-module-cache-path', work / 'swift-cache', '-e',
                                'import AppKit; guard let app = NSRunningApplication(processIdentifier: '
                                f'{desktop.pid}), app.bundleIdentifier == "com.dinkster.desktop", '
                                'app.terminate() else { exit(1) }'],
                               check=True, timeout=90, env=env, capture_output=True)
                desktop.wait(timeout=30)
            finally:
                if desktop.poll() is None:
                    desktop.kill()
                    desktop.wait(timeout=10)
    require(desktop.returncode == 0 and b'"event":"shutdown-exit"' in events.read_bytes(),
            'Desktop did not quit cleanly')
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            break
        time.sleep(0.2)
    else:
        raise TimeoutError('Home survived Desktop quit')
    print('Signed ZIP passed primary window, owned Home and clean shutdown checks')


if __name__ == '__main__':
    os.umask(0o077)
    mode = sys.argv[1]
    child_env = {key: os.environ[key] for key in ('HOME', 'PATH', 'TMPDIR', 'USER', 'DEVELOPER_DIR') if key in os.environ}
    if mode in ('sign-tools', 'verify-tools'):
        with tempfile.TemporaryDirectory() as temp:
            standalone(mode, *map(Path, sys.argv[2:]), Path(temp), os.environ['MAC_TEAM'])
        sys.exit(0)
    version = json.loads(Path('packages/desktop/package.json').read_text())['version']
    name = f'Dinkster-{version}-macos-arm64.zip'
    output = Path('macos-release')
    archive = output / name
    team = os.environ.get('MAC_TEAM', '')
    require(mode in ('adhoc', 'smoke') or re.fullmatch('[A-Z0-9]{10}', team), 'Missing team')
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp)
        if mode == 'smoke':
            smoke(archive, work.resolve(), sys.argv[2])
        elif mode == 'verify':
            inventory, signer = check_download(archive, work, team)
            metadata = json.loads((output / 'desktop-macos-release.json').read_text())
            require(signer == metadata['signer'] and digest(archive) == metadata['sha256'], 'Candidate mismatch')
        else:
            app = unpack(Path('unsigned') / name, work / 'input')
            if mode == 'adhoc':
                tools(app, work, team, ['--sign', '-'])
                sign_app(app, work, ['--sign', '-'])
                run('node', 'packages/desktop/scripts/check-mac-tools.mjs', app / 'Contents/Resources', work)
                sys.exit(0)
            require(mode == 'sign', 'Unknown mode')
            output.mkdir()
            with identity(work, team) as (flags, expected):
                tools(app, work, team, flags)
                sign_app(app, work, flags)
            apple = notarize(app, work, archive)
            inventory, signer = check_download(archive, work / 'checked', team)
            require(signer == expected, 'Unexpected signing identity')
            metadata = dict(repository='Kosinkadink/Dinkster-Desktop', commit=os.environ['GITHUB_SHA'],
                            frontend=json.loads(Path('scripts/frontend-release.json').read_text()), version=version,
                            platform={'os': 'macos', 'arch': 'arm64'}, signed=True, notarized=True,
                            archive=name, sha256=digest(archive), size=archive.stat().st_size,
                            signer=signer, team=team, apple=apple)
            (output / 'desktop-macos-release.json').write_text(json.dumps(metadata, indent=2) + '\n')
            (output / 'native-inventory.json').write_text(json.dumps(inventory, indent=2) + '\n')
