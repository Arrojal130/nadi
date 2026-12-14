#!/usr/bin/python3 -I
"""Managed shared installs, not a restriction on what a Computer shell can do."""
import ctypes
import fcntl
import itertools
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import tomllib
import zipfile
from email.parser import BytesParser

HOME = Path('/home/nadi')
STORE = HOME / '.local/share/nadi-packages'
PACKAGE_NAME = '.nadi-name'
LEGACY_PACKAGE_NAME = '.noid-name'
NPM, NPM_BIN = STORE / 'npm', STORE / 'bin'
UV, UV_BIN = HOME / '.local/share/uv', STORE / 'uv-bin'
BREW = Path('/home/linuxbrew/.linuxbrew')
SEED, BREW_STAGE = Path('/opt/nadi/homebrew-seed'), BREW.parent / '.nadi-packages-seed'
RELEASE = '.nadi-seed-release'
HISTORY = STORE / 'results.json'
LIMIT, FLOOR = 2 * 1024**3, 5 * 1024**3
PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
IMAGE = Path('/opt/nadi/image-tools')
IMAGE_BINS = (IMAGE / 'npm/node_modules/.bin', IMAGE / 'python/bin')
BINS = (*IMAGE_BINS, NPM_BIN, UV_BIN, BREW / 'bin', BREW / 'sbin', HOME / '.local/bin')
BASE_APT = 'bash git jq ripgrep fd-find curl wget sqlite3 python3 python3-venv python3-openpyxl chromium ffmpeg imagemagick pandoc poppler-utils build-essential unzip zip xz-utils openssh-client file'.split()
NAME = r'[a-z0-9][a-z0-9._-]*'
VERSION = r'[A-Za-z0-9][A-Za-z0-9.+!~:_-]{0,79}'
CLI = r'[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}'
MANAGERS = {'npm': rf'(?:@{NAME}/)?{NAME}', 'uv': NAME, 'brew': rf'{NAME}(?:@{NAME})?'}
CODES = {'ok', 'busy', 'failed', 'interrupted', 'timeout', 'invalid-state', 'unsupported-source',
         'space-unknown', 'store-full', 'low-space', 'exists', 'not-installed', 'bin-conflict',
         'brew-unavailable', 'brew-existing', 'seed-interrupted'}


class Refused(Exception):
    pass


def matches(pattern, value):
    return isinstance(value, str) and len(value) <= 120 and re.fullmatch(pattern, value) is not None


def present(path):
    return os.path.lexists(path)


def open_dir(path, create=False):
    """Walk fixed paths with directory descriptors; mutable ancestors are never followed."""
    directory = os.open('/', os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            if create:
                try:
                    os.mkdir(part, dir_fd=directory)
                except FileExistsError:
                    pass
            next_dir = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = next_dir
        return directory
    except BaseException:
        os.close(directory)
        raise


def opened(path, flags):
    directory = open_dir(path.parent)
    try:
        return os.open(path.name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory, mode=0o600)
    finally:
        os.close(directory)


def link_target(path):
    try:
        directory = open_dir(path.parent)
        try:
            return os.readlink(path.name, dir_fd=directory)
        finally:
            os.close(directory)
    except OSError:
        return None


def prepare(path):
    os.close(open_dir(path, create=True))


def read(path, limit, parser=lambda data: data):
    try:
        with os.fdopen(opened(path, os.O_RDONLY), 'rb') as file:
            if stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                data = file.read(limit + 1)
                if len(data) <= limit:
                    return parser(data)
    except (OSError, ValueError, RecursionError):
        pass
    return None


def entries(path, limit=81):
    try:
        fd = opened(path, os.O_DIRECTORY)
        try:
            with os.scandir(fd) as listing:
                return sorted(entry.name for entry in itertools.islice(listing, limit))
        finally:
            os.close(fd)
    except OSError:
        return []


def size(path, budget, deadline):
    try:
        fd = opened(path, os.O_DIRECTORY)
    except FileNotFoundError:
        return 0
    try:
        return size_dir(fd, budget, deadline)
    finally:
        os.close(fd)


def size_dir(fd, budget, deadline):
    total = os.fstat(fd).st_blocks * 512
    with os.scandir(fd) as listing:
        for entry in listing:
            budget[0] -= 1
            if budget[0] < 0 or time.monotonic() > deadline:
                raise Refused('space-unknown')
            item = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(item.st_mode):
                child = os.open(entry.name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    total += size_dir(child, budget, deadline)
                finally:
                    os.close(child)
            else:
                total += item.st_blocks * 512
    return total


def disk():
    try:
        budget, deadline = [200_000], time.monotonic() + 3
        used = sum(size(path, budget, deadline) for path in (STORE, UV / 'tools', UV / 'python', BREW, BREW_STAGE))
        free = min(item.f_bavail * item.f_frsize for item in map(os.statvfs, (HOME, BREW.parent, '/tmp')))
        return {'used': used, 'free': free, 'limit': LIMIT, 'floor': FLOOR}
    except (OSError, Refused, RecursionError):
        return {'used': None, 'free': None, 'limit': LIMIT, 'floor': FLOOR}


def admit(space):
    if space['used'] is None:
        raise Refused('space-unknown')
    if space['used'] >= LIMIT:
        raise Refused('store-full')
    if space['free'] < FLOOR:
        raise Refused('low-space')


def run(stage, deadline, lock, argv, extra=None, capture=False):
    # timeout owns the child group independently of this helper. Its inherited lock also holds
    # admission if the caller is killed before it can wait. Detached package code is not sandboxed.
    env = {'PATH': PATH, 'HOME': str(stage), 'TMPDIR': str(stage), 'LANG': 'C.UTF-8',
           'GIT_CONFIG_NOSYSTEM': '1', **(extra or {})}
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise Refused('timeout')
    command = ['/usr/bin/timeout', '-k', '3s', f'{remaining:.3f}s', *map(str, argv)]
    with subprocess.Popen(command, cwd=stage, env=env, pass_fds=(lock,), stdin=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL, stdout=subprocess.PIPE if capture else subprocess.DEVNULL) as child:
        try:
            output = child.stdout.read(131073) if capture else b''
            if len(output) > 131072:
                raise Refused('invalid-state')
            code = child.wait()
        except BaseException:
            child.terminate()  # GNU timeout forwards TERM and escalates its entire process group.
            child.wait()
            raise
    if code in (124, 137, -signal.SIGKILL):
        raise Refused('timeout')
    if code != 0:
        raise Refused('failed')
    return output


def publish(source, target):
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(-100, os.fsencode(source), -100, os.fsencode(target), 1) != 0:  # AT_FDCWD, RENAME_NOREPLACE
        raise Refused('exists' if present(target) else 'invalid-state')


def npm_slot(name):
    return NPM / name.replace('/', '+')


def npm_meta(root, name):
    info = read(root / 'node_modules' / name / 'package.json', 131072, json.loads)
    return info if isinstance(info, dict) else {}


def npm_bins(info, name):
    if info.get('name') != name:
        return {}
    bins = info.get('bin')
    if isinstance(bins, dict):
        return bins
    return {name.rsplit('/', 1)[-1]: bins} if isinstance(bins, str) else {}


def npm_verified_bin(modules, name, cli, declared):
    if not matches(CLI, cli) or not isinstance(declared, str) or not declared or '\0' in declared:
        return False
    relative = Path(declared)
    if relative.is_absolute() or '..' in relative.parts:
        return False
    executable = modules / name / relative
    npm_link = modules / '.bin' / cli
    if link_target(npm_link) != os.path.relpath(executable, npm_link.parent):
        return False
    try:
        fd = opened(executable, os.O_RDONLY)
        try:
            mode = os.fstat(fd).st_mode
            return stat.S_ISREG(mode) and bool(mode & 0o111)
        finally:
            os.close(fd)
    except OSError:
        return False


def npm_commands(slot, name, declared, *, published):
    if len(declared) > 20:
        return []
    modules = slot / 'node_modules'
    return [cli for cli, path in declared.items() if npm_verified_bin(modules, name, cli, path)
            and (not published or link_target(NPM_BIN / cli) == str(modules / '.bin' / cli))]


def npm_remove(slot, name):
    if present(slot / LEGACY_PACKAGE_NAME) or read(slot / PACKAGE_NAME, 120, bytes.decode) != name:
        raise Refused('not-installed')
    for cli in npm_bins(npm_meta(slot, name), name):
        if matches(CLI, cli):
            path = NPM_BIN / cli
            if link_target(path) == str(slot / 'node_modules/.bin' / cli):
                path.unlink()
    shutil.rmtree(slot)


def check_npm_lock(stage):
    lock = read(stage / 'package-lock.json', 4 * 1024**2, json.loads)
    if not lock:
        raise Refused('unsupported-source')
    for path, item in lock['packages'].items():
        if not path or item.get('inBundle'):
            continue
        resolved = item.get('resolved')
        if (item.get('link') or not item.get('integrity') or not isinstance(resolved, str) or
                not resolved.startswith('https://registry.npmjs.org/')):
            raise Refused('unsupported-source')


def npm_tool(call, stage, action, name, spec):
    slot = npm_slot(name)
    if action == 'remove':
        return npm_remove(slot, name)
    if present(slot):
        raise Refused('exists')
    (stage / 'package.json').write_text('{"private":true}\n')
    (stage / 'npmrc').touch()
    npm = ['/usr/local/bin/npm', '--userconfig=/dev/null', f'--globalconfig={stage}/npmrc',
           f'--cache={STORE}/cache/npm', '--registry=https://registry.npmjs.org/', '--ignore-scripts',
           '--no-audit', '--no-fund', '--no-update-notifier', '--allow-git=none',
           '--allow-remote=none', '--allow-file=none', '--allow-directory=none']
    call([*npm, 'install', '--package-lock-only', '--', spec])
    check_npm_lock(stage)
    call([*npm, 'ci'])
    declared = npm_bins(npm_meta(stage, name), name)
    if not declared or len(declared) > 20:
        raise Refused('unsupported-source')
    commands = npm_commands(stage, name, declared, published=False)
    if len(commands) != len(declared):
        raise Refused('invalid-state')
    if any(present(NPM_BIN / cli) for cli in commands):
        raise Refused('bin-conflict')
    (stage / PACKAGE_NAME).write_text(name)
    publish(stage, slot)
    for cli in commands:
        (NPM_BIN / cli).symlink_to(slot / 'node_modules/.bin' / cli)


def check_wheel(wheel):
    with zipfile.ZipFile(wheel) as archive:
        metadata, = [entry for entry in archive.infolist() if entry.filename.endswith('.dist-info/METADATA')]
        if metadata.file_size > 65536:
            raise Refused('unsupported-source')
        requirements = BytesParser().parsebytes(archive.read(metadata)).get_all('Requires-Dist', [])
        if any('@' in requirement or '://' in requirement for requirement in requirements):
            raise Refused('unsupported-source')


def uv_tool(call, stage, action, name, spec):
    prepare(UV / 'tools')
    env = {'UV_TOOL_DIR': str(UV / 'tools'), 'UV_TOOL_BIN_DIR': str(UV_BIN)}
    uv = ['/usr/local/bin/uv', '--no-config', '--offline', '--no-cache', 'tool']
    if action == 'remove':
        if not uv_bins(name):
            raise Refused('not-installed')
        call([*uv, 'uninstall', '--', name], env)
        return
    if present(UV / 'tools' / name):
        raise Refused('exists')
    call(['/usr/bin/python3', '-I', '-m', 'venv', 'downloader'])
    call([stage / 'downloader/bin/python', '-I', '-m', 'pip', 'download', '--disable-pip-version-check',
          '--no-deps', '--only-binary=:all:', '--index-url', 'https://pypi.org/simple/',
          '--cache-dir', STORE / 'cache/pypi', '--', spec], {'PIP_CONFIG_FILE': '/dev/null'})
    wheel, = list(stage.glob('*.whl'))
    check_wheel(wheel)
    call([*uv, 'install', '--python', '/usr/bin/python3', '--no-python-downloads', '--no-index',
          '--no-build', '--', wheel], env)


def brew_state():
    release = read(SEED / RELEASE, 32)
    if release is None:
        return 'brew-unavailable'
    if not present(BREW):
        return 'seed-interrupted' if present(BREW_STAGE) else 'available'
    brew = read(BREW / 'bin/brew', 16384)
    if (read(BREW / RELEASE, 32) != release or not brew or brew != read(SEED / 'bin/brew', 16384) or
            present(BREW / 'etc/homebrew/brew.env') or present(BREW / 'Library/Taps') or
            present(Path('/etc/homebrew/brew.env'))):
        return 'brew-existing'
    return 'ready'


def core_keg(path):
    receipt = read(path / 'INSTALL_RECEIPT.json', 16384, json.loads)
    source = receipt.get('source') if isinstance(receipt, dict) else None
    return isinstance(source, dict) and source.get('tap') == 'homebrew/core'


def brew_remove(call, brew, env, name):
    rack = BREW / 'Cellar' / name
    versions = entries(rack)
    if not versions:
        raise Refused('not-installed')
    kegs = [rack / version for version in versions if matches(VERSION, version)]
    if len(versions) > 80 or len(kegs) != len(versions) or not all(core_keg(keg) for keg in kegs):
        raise Refused('invalid-state')
    # The pinned Brew resolves an exact rack first, but prefers an opt/linked keg if present.
    for parent in (BREW / 'opt', BREW / 'var/homebrew/linked'):
        if present(parent):
            os.close(open_dir(parent))
        target = link_target(parent / name)
        if target is not None and not any(target in (str(keg), os.path.relpath(keg, parent)) for keg in kegs):
            raise Refused('invalid-state')
    call([brew, 'uninstall', '--formula', name], {**env, 'HOMEBREW_NO_AUTOREMOVE': '1'})


def brew_tool(call, action, name):
    state = brew_state()
    if state == 'available' and action in ('install', 'setup'):
        BREW_STAGE.mkdir(mode=0o755)
        try:
            call(['/usr/bin/cp', '-R', f'{SEED}/.', BREW_STAGE])
            publish(BREW_STAGE, BREW)
        finally:
            if BREW_STAGE.is_dir():
                shutil.rmtree(BREW_STAGE)
        state = 'ready'
    if state != 'ready':
        raise Refused(state if state != 'available' else 'not-installed')
    if action == 'setup':
        return
    env = {f'HOMEBREW_{key}': '1' for key in ('NO_AUTO_UPDATE', 'NO_ANALYTICS', 'NO_INSTALL_CLEANUP',
           'NO_INSTALL_UPGRADE', 'NO_INSTALLED_DEPENDENTS_CHECK', 'FORBID_CASKS', 'FORBID_PACKAGES_FROM_PATHS')}
    env['HOMEBREW_CACHE'] = str(STORE / 'cache/brew')
    brew = BREW / 'bin/brew'
    if action == 'remove':
        return brew_remove(call, brew, env, name)
    formula = f'homebrew/core/{name}'
    if present(BREW / 'Cellar' / name):
        raise Refused('exists')
    data = json.loads(call([brew, 'info', '--json=v2', '--formula', formula], env, capture=True))
    item, = data['formulae']
    bottle = item.get('bottle', {}).get('stable', {}).get('files', {}).get('x86_64_linux', {})
    if (item.get('name') != name or item.get('tap') != 'homebrew/core' or
            any(item.get(key) for key in ('dependencies', 'recommended_dependencies', 'uses_from_macos')) or
            not re.fullmatch(r'https://ghcr\.io/v2/homebrew/core/[^/]+/blobs/sha256:[a-f0-9]{64}', bottle.get('url', ''))):
        raise Refused('unsupported-source')
    # --force-bottle alone does not constrain dependencies. Refuse those formulae and disable
    # dependency installation and indirect upgrades in the pinned native installer as well.
    call([brew, 'install', '--formula', '--force-bottle', '--ignore-dependencies', formula], env)


def python_version(root, name):
    site = root / f'lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages'
    prefix = name.replace('-', '_') + '-'
    for entry in entries(site):
        if entry.lower().startswith(prefix) and entry.endswith('.dist-info'):
            return entry[len(prefix):-len('.dist-info')]
    return None


def uv_bins(name):
    receipt = read(UV / 'tools' / name / 'uv-receipt.toml', 16384, lambda data: tomllib.loads(data.decode()))
    tool = receipt.get('tool') if isinstance(receipt, dict) else None
    points = tool.get('entrypoints') if isinstance(tool, dict) else None
    if not isinstance(points, list) or len(points) > 20:
        return []
    names = []
    for point in points:
        cli = point.get('name') if isinstance(point, dict) else None
        if not matches(CLI, cli) or point.get('install-path') != str(UV_BIN / cli):
            return []
        names.append(cli)
    return names


def npm_inventory_name(folder):
    """Lookup only: a present canonical marker masks the old one, even if unreadable."""
    marker = folder / PACKAGE_NAME
    if not present(marker):
        marker = folder / LEGACY_PACKAGE_NAME
    return read(marker, 120, bytes.decode)


def tools(manager):
    if manager == 'npm':
        for slot in entries(NPM):
            folder = NPM / slot
            name = npm_inventory_name(folder)
            if matches(MANAGERS[manager], name) and npm_slot(name) == folder:
                meta = npm_meta(folder, name)
                declared = npm_bins(meta, name)
                commands = npm_commands(folder, name, declared, published=True)
                version = meta.get('version')
                yield name, version, NPM_BIN, commands, not declared or len(commands) != len(declared) or not matches(VERSION, version)
    elif manager == 'uv':
        for name in entries(UV / 'tools'):
            if matches(NAME, name) and (commands := uv_bins(name)):
                yield name, python_version(UV / 'tools' / name, name), UV_BIN, commands, False
    else:
        for name in entries(BREW / 'Cellar'):
            for version in entries(BREW / 'Cellar' / name, 8):
                keg = BREW / 'Cellar' / name / version
                receipt = read(keg / 'INSTALL_RECEIPT.json', 16384, json.loads)
                if isinstance(receipt, dict) and receipt.get('installed_on_request') is True:
                    yield name, version, keg / 'bin', entries(keg / 'bin', 20), False


def command_paths(bin_dir, commands):
    for cli in commands:
        if not matches(CLI, cli):
            continue
        path = bin_dir / cli
        if bin_dir.is_relative_to(BREW / 'Cellar'):
            linked = BREW / 'bin' / cli
            if linked.is_symlink() and os.path.normpath(linked.parent / os.readlink(linked)) == str(path):
                path = linked
        first = shutil.which(cli, path=PATH)
        if first is None:
            first = next((str(root / cli) for root in BINS if present(root / cli)), None)
        yield {'path': str(path), **({'shadowedBy': first} if first and first != str(path) else {})}


def result_parts(stamp, action, manager, name, code):
    return (type(stamp) is int and 0 < stamp < 4102444800 and action in ('install', 'remove', 'setup') and
            isinstance(manager, str) and manager in MANAGERS and matches(MANAGERS[manager], name) and
            isinstance(code, str) and code in CODES)


def valid_result(row):
    return (isinstance(row, list) and len(row) == 7 and result_parts(*row[:5]) and
            all(value is None or type(value) is int and 0 <= value < 2**53 for value in row[5:]))


def history():
    rows = read(HISTORY, 32768, json.loads)
    return [row for row in rows[-40:] if valid_result(row)] if isinstance(rows, list) else []


def applied_tools(versions):
    manifest = Path('/opt/nadi/image-packages')
    apt = (read(manifest / 'apt', 4096, bytes.decode) or '').splitlines()
    for name in sorted({spec.split('=', 1)[0] for spec in apt}):
        yield 'apt', name, versions.get(name)
    for lane, manager in (('npm', 'npm'), ('python', 'uv')):
        for spec in (read(manifest / lane, 4096, bytes.decode) or '').splitlines():
            request = parse(['install', manager, spec])
            if request:
                name = request[2]
                version = npm_meta(IMAGE / 'npm', name).get('version') if lane == 'npm' else python_version(IMAGE / 'python', name)
                yield lane, name, version


def image_inventory():
    status = read(Path('/var/lib/dpkg/status'), 4 * 1024**2, bytes.decode) or ''
    versions = dict(re.findall(r'^Package: ([a-z0-9.+-]+)\nStatus: install ok installed\n(?:[^\n]+\n)*?Version: (\S+)', status, re.M))
    base = [('apt', name, versions.get(name)) for name in BASE_APT]
    toolchain = read(Path('/opt/nadi/toolchain'), 512, bytes.decode) or ''
    base.extend(('base', *line.split()) for line in toolchain.splitlines())
    base.append(('base', 'npm', npm_meta(Path('/usr/local/lib'), 'npm').get('version')))
    return {scope: [{'manager': manager, 'name': name, 'version': version if matches(VERSION, version) else None}
                    for manager, name, version in rows]
            for scope, rows in (('base', base), ('image', applied_tools(versions)))}


def inventory():
    shared = []
    for manager, pattern in MANAGERS.items():
        for name, version, bin_dir, commands, incomplete in tools(manager):
            known_version = matches(VERSION, version)
            if matches(pattern, name) and (known_version or incomplete):
                shared.append({'manager': manager, 'name': name, 'version': version if known_version else None,
                               'commands': list(itertools.islice(command_paths(bin_dir, commands), 4)),
                               **({'incomplete': True} if incomplete else {})})
                if len(shared) > 40:
                    break
        if len(shared) > 40:
            break
    truncated = len(shared) > 40 or any(len(entries(path)) == 81 for path in (NPM, UV / 'tools', BREW / 'Cellar'))
    return {'state': 'ready', 'brew': brew_state(), 'disk': disk(), 'tools': shared[:40],
            'results': history(), 'truncated': truncated, **image_inventory()}


def parse(args):
    if args == ['setup', 'brew']:
        return 'setup', 'brew', 'brew', 'brew'
    if len(args) != 3 or args[0] not in ('install', 'remove') or args[1] not in MANAGERS:
        return None
    action, manager, spec = args
    sep = {'uv': '==', 'npm': '@', 'brew': ''}[manager]
    name, version = spec, ''
    if sep and sep in spec[1:]:
        name, version = spec.rsplit(sep, 1)
        version_pattern = r'\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?' if manager == 'npm' else r'\d[A-Za-z0-9.+!_-]*'
        if action == 'remove' or not matches(version_pattern, version):
            return None
    if not matches(MANAGERS[manager], name) or len(spec) > 120:
        return None
    if manager == 'uv':
        name = re.sub(r'[-_.]+', '-', name)
    return action, manager, name, spec


def change(action, manager, name, spec):
    before = disk()
    deadline = time.monotonic() + 297
    code = 'ok'
    prepare(STORE)
    try:
        if action in ('install', 'setup'):
            admit(before)
        if action == 'install':
            prepare(STORE / 'cache' / {'npm': 'npm', 'uv': 'pypi', 'brew': 'brew'}[manager])
        if manager == 'npm':
            prepare(NPM)
            prepare(NPM_BIN)
        if manager == 'uv':
            prepare(UV_BIN)
        with tempfile.TemporaryDirectory(prefix='.work-', dir=STORE) as work:
            stage = Path(work)
            def call(argv, env=None, capture=False):
                return run(stage, deadline, LOCK, argv, env, capture)
            if manager == 'npm':
                npm_tool(call, stage, action, name, spec)
            elif manager == 'uv':
                uv_tool(call, stage, action, name, spec)
            else:
                brew_tool(call, action, name)
    except Refused as error:
        code = str(error)
    except KeyboardInterrupt:
        code = 'interrupted'
    except (OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile):
        code = 'invalid-state'
    after = disk()
    rows = [*history(), [int(time.time()), action, manager, name, code, before['used'], after['used']]][-40:]
    with tempfile.NamedTemporaryFile(dir=STORE, delete=False) as file:
        file.write(json.dumps(rows).encode())
    os.replace(file.name, HISTORY)
    print(json.dumps({'result': code, 'before': before['used'], 'disk': after}))
    return 0 if code == 'ok' else 1


def interrupt(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == '__main__':
    args = sys.argv[1:]
    if args == ['list']:
        print(json.dumps(inventory(), separators=(',', ':')))
        sys.exit()
    request = parse(args)
    if os.getuid() != 1000 or request is None:
        sys.exit('Usage (Computer UID 1000): nadi-packages install|remove npm|uv|brew NAME; setup brew; list')
    os.umask(0o022)
    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, interrupt)
    try:
        LOCK = opened(Path('/tmp/nadi-packages.lock'), os.O_RDWR | os.O_CREAT)
        fcntl.flock(LOCK, fcntl.LOCK_EX | fcntl.LOCK_NB)
        sys.exit(change(*request))
    except BlockingIOError:
        sys.exit('busy')
    except Refused as error:
        sys.exit(str(error))
    except OSError:
        sys.exit('invalid-state')
    except KeyboardInterrupt:
        sys.exit('interrupted')
