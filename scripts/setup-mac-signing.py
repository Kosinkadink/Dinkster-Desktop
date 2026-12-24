"""Run interactively on the Account Holder's Mac, outside Actions."""

import base64
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import uuid
import warnings

repo = 'Kosinkadink/Dinkster-Desktop'


def gh(*args, data=None):
    return subprocess.run(['gh', *args], input=data, check=True, capture_output=True).stdout


def secret(name, value):
    gh('secret', 'set', name, '--repo', repo, '--env', 'mac-signing', data=value)


def main():
    if sys.platform != 'darwin' or not sys.stdin.isatty() or os.getenv('CI') or os.getenv('GH_DEBUG'):
        sys.exit('Use a private, interactive Mac terminal without debug logging.')
    os.umask(0o077)
    warnings.simplefilter('error', getpass.GetPassWarning)
    os.environ['GH_HOST'] = 'github.com'
    api = f'repos/{repo}/environments/mac-signing'
    env = json.loads(gh('api', api))
    rules = json.loads(gh('api', api + '/deployment-branch-policies'))
    if not ((env.get('deployment_branch_policy') or {}).get('custom_branch_policies')
            and rules['total_count'] == 1 and rules['branch_policies'][0]['name'] == 'main'
            and rules['branch_policies'][0]['type'] == 'branch'
            and any(r['type'] == 'required_reviewers' and r['reviewers'] for r in env['protection_rules'])):
        sys.exit('Require reviewers and only the main branch in mac-signing first.')
    team = input('Apple Team ID: ').strip()
    key_id = input('Team API Key ID: ').strip()
    issuer = str(uuid.UUID(input('Issuer ID: ').strip()))
    if not all(re.fullmatch('[A-Z0-9]{10}', value) for value in (team, key_id)):
        sys.exit('Expected ten-character Apple identifiers.')
    p12 = Path(getpass.getpass('Absolute .p12 path: ')).read_bytes()
    notary = Path(getpass.getpass('Absolute .p8 path: ')).read_bytes()
    password = getpass.getpass('P12 export password: ')
    if not re.fullmatch('[A-Za-z0-9]{24,128}', password) or not notary.startswith(b'-----BEGIN PRIVATE KEY-----'):
        sys.exit('Check the export password format and team key file.')
    directory = Path.home() / '.dinkster-signing'
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_mode & 0o077:
        sys.exit('Use a private ~/.dinkster-signing directory.')
    key = directory / 'candidate.key'
    if not key.exists():
        with key.open('xb') as stream:
            stream.write(base64.b64encode(secrets.token_bytes(32)))
    if key.is_symlink() or key.stat().st_mode & 0o077 or len(base64.b64decode(key.read_bytes(), validate=True)) != 32:
        sys.exit('Check candidate.key and its permissions.')
    gh('variable', 'set', 'MAC_TEAM', '--repo', repo, '--env', 'mac-signing', data=team.encode())
    secret('P12_BASE64', base64.b64encode(p12))
    secret('P12_PASSWORD', password.encode())
    secret('NOTARY_BASE64', base64.b64encode(notary))
    secret('NOTARY_ID', key_id.encode())
    secret('NOTARY_ISSUER', issuer.encode())
    secret('CANDIDATE_KEY', key.read_bytes())
    print('Signing environment configured. Back up ~/.dinkster-signing on encrypted storage.')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError, EOFError, getpass.GetPassWarning):
        sys.exit('Setup incomplete. Check files, identifiers, gh access and environment rules before retrying.')
