"""Exercise the standalone ZIP handoff without a Mac, network or signing identity."""

import hashlib
import importlib.util
import json
import os
import tempfile
import unittest
import zipfile
from contextlib import chdir, nullcontext
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('release', Path(__file__).with_name('mac-release.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class StandaloneTools(unittest.TestCase):
    @patch.dict(os.environ, TOOLS_COMMIT='a' * 40)
    def test_only_accepted_native_payload_can_run(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            raw = root / 'dinkster-tools-macos-arm64.zip'
            wheel = root / 'dinkster_supervisor-1-py3-none-any.whl'
            output = root / 'sealed'
            home = 'dinkster_supervisor/home.py'
            native = ['bin/python3', 'bin/uv', 'bin/uvx', 'lib/libpython.dylib']
            with zipfile.ZipFile(wheel, 'w') as package:
                package.writestr(home, b'home')
            with zipfile.ZipFile(raw, 'w') as archive:
                for name in native:
                    member = zipfile.ZipInfo('python/' + name)
                    member.external_attr = 0o100755 << 16
                    archive.writestr(member, b'\xcf\xfa\xed\xfe' + name.encode())
                member = zipfile.ZipInfo('python/lib/site-packages/' + home)
                member.external_attr = 0o100644 << 16
                archive.writestr(member, b'home')

            submitted = []
            launched = []
            refused = set()

            def apple(command, *args):
                path = args[-1]
                if command == 'lipo':
                    return 'arm64'
                if command == 'codesign':
                    if '--force' in args:
                        path.write_bytes(path.read_bytes() + b'-signed')
                    elif '--verify' in args:
                        if not path.read_bytes().endswith(b'-signed') or (
                            path.name in refused and 'and notarized' in args[-2]
                        ):
                            raise ValueError('untrusted native file')
                    else:
                        return 'CodeDirectory v=20500 flags=0x10000(runtime)\nTimestamp=now'
                else:
                    launched.append(command.name)

            def submit(path, work):
                submitted.append(path.read_bytes())
                return dict(id='12345678-1234-1234-1234-123456789abc', status='Accepted',
                            submittedSha256=hashlib.sha256(submitted[0]).hexdigest())

            def process(mode, directory):
                release.standalone(mode, raw, wheel, output, root / directory, 'ABCDEFGHIJ')

            with (patch.object(release, 'identity', return_value=nullcontext((['--sign', '-'], None))),
                  patch.object(release, 'run', apple), patch.object(release, 'submit', submit)):
                process('sign-tools', 'producer')
                final = output / raw.name
                self.assertEqual(submitted, [final.read_bytes()])
                self.assertNotEqual(raw.read_bytes(), final.read_bytes())
                refused.add('libpython.dylib')
                with self.assertRaisesRegex(ValueError, 'untrusted native file'):
                    process('verify-tools', 'rejected')
                self.assertFalse(launched)
                refused.clear()
                process('verify-tools', 'consumer')
                self.assertEqual(set(launched), {'python3', 'uv', 'uvx'})
                # An app built from the finalized manifest must ship the same ZIP.
                resources = root / 'Contents/Resources'
                bundled = resources / 'tools' / raw.name
                bundled.parent.mkdir(parents=True)
                bundled.write_bytes(final.read_bytes())
                manifest = bundled.with_name('tools-manifest.json')
                row = dict(name=raw.name, size=final.stat().st_size, sha256=hashlib.sha256(submitted[0]).hexdigest())
                pin = dict(commit='a' * 40, artifacts=[row])
                manifest.write_text(json.dumps(pin))
                pin['manifest'] = dict(size=manifest.stat().st_size, sha256=hashlib.sha256(manifest.read_bytes()).hexdigest())
                source = root / 'packages/desktop/src/environment-tools-release.json'
                source.parent.mkdir(parents=True)
                source.write_text(json.dumps(pin))
                sealed = resources / 'mac-tools-release.json'
                sealed.write_bytes(source.read_bytes())
                with chdir(root):
                    release.tools(root, root / 'bundle', 'ABCDEFGHIJ', ['--sign', 'test'])
                    refused.add('libpython.dylib')
                    with self.assertRaisesRegex(ValueError, 'untrusted native file'):
                        release.tools(root, root / 'invalid', 'ABCDEFGHIJ', ['--sign', 'test'])
                self.assertEqual(bundled.read_bytes(), submitted[0])
                self.assertEqual(sealed.read_bytes(), source.read_bytes())
                receipt = output / 'mac-tools-evidence.json'
                data = json.loads(receipt.read_text())
                data['commit'] = 'b' * 40
                receipt.write_text(json.dumps(data))
                with self.assertRaisesRegex(ValueError, 'provenance mismatch'):
                    process('verify-tools', 'wrong-source')


if __name__ == '__main__':
    unittest.main()
