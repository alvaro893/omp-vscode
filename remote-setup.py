#!/usr/bin/env python3
"""Run on the remote host (python3 remote-setup.py <vsix>).

Installs omp.chat into the VS Code server's extension registry, grants it the
proposed APIs in every server product.json, and reports what still needs doing.
Idempotent: re-running after a VS Code update is safe.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

EXT_ID = 'omp.chat'
PROPOSALS = ['chatSessionsProvider', 'chatProvider', 'chatParticipantAdditions']
HOME = Path.home()


def log(step, detail=''):
    print(f'  {step}: {detail}' if detail else f'  {step}')


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as handle:
            return json.load(handle)
    except FileNotFoundError:
        return default


def backup(path):
    stamp = path.with_suffix(path.suffix + '.bak-omp')
    if not stamp.exists():
        shutil.copy2(path, stamp)
        return f'backed up to {stamp.name}'
    return 'backup already present'


def server_clis():
    """Server CLIs, newest VS Code first. Hosts keep old `Stable-<commit>` dirs,
    and an ancient one rejects the VSIX over its `engines.vscode` range."""
    found = []
    for cli in (HOME / '.vscode-server' / 'cli' / 'servers').glob('Stable-*/server/bin/code-server'):
        raw = str(read_json(cli.parent.parent / 'product.json', {}).get('version', '0'))
        found.append((tuple(int(n) for n in re.findall(r'\d+', raw)[:3]), cli))
    return [cli for _, cli in sorted(found, reverse=True)]


def installed_version():
    entries = read_json(HOME / '.vscode-server' / 'extensions' / 'extensions.json', [])
    mine = [e for e in entries if e.get('identifier', {}).get('id') == EXT_ID]
    return mine[0]['version'] if mine else None


def install_extension(vsix):
    """Install the VSIX with the server's own CLI, falling back to unpacking it.

    A VSIX unpacks *flat*: package.json sits at the folder root. The `extension/`
    subdirectory is the gallery layout. Pointing a registry entry at a folder with
    no root manifest makes the extension host ignore the extension entirely, with
    nothing in any log — which is exactly what a hand-rolled install does wrong.
    """
    ext_dir = HOME / '.vscode-server' / 'extensions'
    for cli in server_clis():
        result = subprocess.run(
            [str(cli), '--install-extension', str(vsix),
             '--extensions-dir', str(ext_dir),
             '--user-data-dir', str(HOME / '.vscode-server' / 'data'),
             '--force'], capture_output=True, text=True)
        if result.returncode == 0 and installed_version():
            log('install-extension', f'{cli.parent.parent.parent.name[:20]}… ok')
            return installed_version()
        lines = (result.stderr or result.stdout).strip().splitlines()
        log('install-extension', f'{cli.parent.parent.parent.name[:20]}… {lines[-1] if lines else "exit " + str(result.returncode)}')
    log('install-extension', 'no server CLI accepted it — unpacking manually')

    with zipfile.ZipFile(vsix) as archive:
        manifest = json.loads(archive.read('extension/package.json'))
        version = manifest['version']
        assert manifest['name'] == 'chat' and manifest['publisher'] == 'omp', \
            f'unexpected VSIX: {manifest["publisher"]}.{manifest["name"]}'
        target = ext_dir / f'{EXT_ID}-{version}'
        if target.exists():
            shutil.rmtree(target)
        target.mkdir(parents=True)
        for member in archive.namelist():
            if member.startswith('extension/') and not member.endswith('/'):
                dest = target / member[len('extension/'):]
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(archive.read(member))
    log('extension unpacked flat', str(target))

    registry = ext_dir / 'extensions.json'
    entries = [e for e in read_json(registry, []) if e.get('identifier', {}).get('id') != EXT_ID]
    entries.append({
        'identifier': {'id': EXT_ID},
        'version': version,
        'location': {'$mid': 1, 'path': str(target), 'scheme': 'file'},
        'relativeLocation': f'{EXT_ID}-{version}',
        'metadata': {'installedTimestamp': int(time.time() * 1000), 'pinned': True, 'source': 'vsix'}
    })
    if registry.exists():
        log('registry', backup(registry))
    with open(registry, 'w', encoding='utf-8') as handle:
        json.dump(entries, handle, indent=1)
    json.load(open(registry, encoding='utf-8'))
    log('registry updated', f'{len(entries)} entries')
    return version


def patch_products():
    """Grant the proposals in every VS Code server build present on this host."""
    servers = sorted((HOME / '.vscode-server' / 'cli' / 'servers').glob('Stable-*/server/product.json'))
    if not servers:
        log('product.json', 'no VS Code server found — open a remote window once, then re-run')
        return 0
    done = 0
    for path in servers:
        data = read_json(path, None)
        if data is None:
            log('product.json', f'{path} unreadable, skipped')
            continue
        bucket = data.setdefault('extensionEnabledApiProposals', {})
        if bucket.get(EXT_ID) == PROPOSALS:
            log('product.json', f'already granted: {path.parent.parent.name}')
            done += 1
            continue
        bucket[EXT_ID] = PROPOSALS
        log('product.json', backup(path))
        with open(path, 'w', encoding='utf-8') as handle:
            json.dump(data, handle, indent='\t')
        json.load(open(path, encoding='utf-8'))
        done += 1
        log('granted', path.parent.parent.name)
    return done


def check_omp():
    from shutil import which
    found = which('omp')
    if not found:
        log('omp', 'NOT on PATH — the agent cannot start on this host')
        return False
    log('omp', found)
    return True


def verify():
    """Report the three things that must be true for omp.chat to appear."""
    ok = True
    servers = sorted((HOME / '.vscode-server' / 'cli' / 'servers').glob('Stable-*/server/product.json'))
    for path in servers:
        granted = read_json(path, {}).get('extensionEnabledApiProposals', {}).get(EXT_ID)
        log(f'grant {path.parent.parent.name[:22]}', granted or 'MISSING')
        ok = ok and bool(granted)
    entries = read_json(HOME / '.vscode-server' / 'extensions' / 'extensions.json', [])
    mine = [e for e in entries if e.get('identifier', {}).get('id') == EXT_ID]
    log('registry', mine[0]['version'] if mine else 'MISSING')
    ok = ok and bool(mine)
    ok = check_omp() and ok
    return ok


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    if sys.argv[1] == '--verify':
        return 0 if verify() else 1
    print(f'remote setup on {os.uname().nodename} ({os.uname().sysname} {os.uname().machine})')
    install_extension(sys.argv[1])
    patch_products()
    ok = check_omp()
    print('  next: in the remote window run "Developer: Reload Window" (or reconnect)')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
