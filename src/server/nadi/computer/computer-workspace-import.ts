/** Runs inside the Computer, as its normal user. Never follows source or destination symlinks. */
export const IMPORT_WORKSPACE = String.raw`
import datetime, errno, fcntl, json, os, secrets, shutil, stat, sys, time

root, relative, source = sys.argv[1:4]
flags = sys.argv[4:]
probe = 'probe' in flags
exclude_top = {arg.split('=', 1)[1] for arg in flags if arg.startswith('--exclude-top=') and arg.split('=', 1)[1]}
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
MARK = 'imported-from-computer'
LOCK = '.nadi-import.lock'
INFLIGHT = '.nadi-import-inflight'
LOCK_STALE_SECS = 300
NO_LINK_ERRNOS = {errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP, errno.ENOSYS}
NO_CHMOD_ERRNOS = {errno.EPERM, errno.EOPNOTSUPP, errno.ENOSYS}
NO_FLOCK_ERRNOS = {errno.EOPNOTSUPP, errno.ENOSYS}


def directory(parent, name, mode=0o700):
    try:
        os.mkdir(name, mode, dir_fd=parent)
    except FileExistsError:
        pass
    return os.open(name, DIR, dir_fd=parent)


def info(parent, name):
    try:
        return os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None


def safe_fchmod(fd, mode):
    try:
        os.fchmod(fd, mode & 0o777)
    except OSError as err:
        if err.errno not in NO_CHMOD_ERRNOS:
            raise


def write_inflight(marker, rel_path):
    tmp = '.nadi-import-' + secrets.token_hex(12)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=marker)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write((json.dumps(dict(path=rel_path)) + '\n').encode())
            out.flush()
        os.replace(tmp, INFLIGHT, src_dir_fd=marker, dst_dir_fd=marker)
    finally:
        try:
            os.unlink(tmp, dir_fd=marker)
        except FileNotFoundError:
            pass


def clear_inflight(marker):
    try:
        os.unlink(INFLIGHT, dir_fd=marker)
    except FileNotFoundError:
        pass


def unlink_relative_file(root_fd, rel_path):
    if not isinstance(rel_path, str) or not rel_path or rel_path.startswith('/'):
        return
    parts = rel_path.split('/')
    if any(part in ('', '.', '..') for part in parts):
        return
    cur = root_fd
    opened = []
    try:
        for part in parts[:-1]:
            nxt = os.open(part, DIR, dir_fd=cur)
            opened.append(nxt)
            cur = nxt
        leaf = parts[-1]
        st = info(cur, leaf)
        if st is not None and stat.S_ISREG(st.st_mode):
            os.unlink(leaf, dir_fd=cur)
    except OSError:
        pass
    finally:
        for fd in reversed(opened):
            os.close(fd)


def recover_inflight(dst, cache):
    try:
        marker = os.open('nadi', DIR, dir_fd=cache)
    except FileNotFoundError:
        return
    try:
        st = info(marker, INFLIGHT)
        if st is None or not stat.S_ISREG(st.st_mode):
            return
        try:
            fd = os.open(INFLIGHT, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=marker)
            with os.fdopen(fd, 'rb') as journal:
                if not stat.S_ISREG(os.fstat(journal.fileno()).st_mode):
                    return
                raw = journal.read(8193)
        except OSError:
            return
        if len(raw) <= 8192:
            try:
                data = json.loads(raw)
            except (ValueError, UnicodeError):
                data = None
            if isinstance(data, dict):
                unlink_relative_file(dst, data.get('path'))
        clear_inflight(marker)
    finally:
        os.close(marker)


def publish(dst, name, mode, fill, marker=None, rel_path=None):
    tmp = '.nadi-import-' + secrets.token_hex(12)
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dst)
    try:
        with os.fdopen(fd, 'wb') as out:
            fill(out)
            safe_fchmod(out.fileno(), mode)
        try:
            os.link(tmp, name, src_dir_fd=dst, dst_dir_fd=dst, follow_symlinks=False)
            return
        except OSError as err:
            if err.errno not in NO_LINK_ERRNOS:
                raise
        # Hard links unsupported on this filesystem: publish exclusively without ever replacing existing files.
        if info(dst, name) is not None:
            raise FileExistsError(name)
        with os.fdopen(os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dst), 'rb') as staged:
            recorded = False
            if marker is not None and rel_path is not None:
                write_inflight(marker, rel_path)
                recorded = True
            created = False
            failed = False
            try:
                dst_fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dst)
                created = True
                with os.fdopen(dst_fd, 'wb') as out:
                    shutil.copyfileobj(staged, out)
                    out.flush()
                    safe_fchmod(out.fileno(), mode)
            except BaseException:
                failed = True
                raise
            finally:
                if failed and created:
                    try:
                        os.unlink(name, dir_fd=dst)
                    except OSError:
                        pass
                if recorded:
                    clear_inflight(marker)
    finally:
        try:
            os.unlink(tmp, dir_fd=dst)
        except FileNotFoundError:
            pass


def excluded(name):
    low = name.lower()
    return (low.startswith('.env') or
        low.startswith('.nadi-import-') or
        low in ('auth.json', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.ssh', MARK, LOCK) or
        (low.startswith('id_') and not low.endswith('.pub')) or
        any(word in low for word in ('credential', 'secret', 'token')))


def copy_file(src, dst, name, mode, marker, rel_path):
    with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=src), 'rb') as data:
        if not stat.S_ISREG(os.fstat(data.fileno()).st_mode):
            raise ValueError('source changed while copying')
        publish(dst, name, mode, lambda out: shutil.copyfileobj(data, out), marker, rel_path)


def entry(src, dst, name, mode, current, counts, marker, rel_path):
    if stat.S_ISDIR(mode) and (current is None or stat.S_ISDIR(current.st_mode)):
        src_child = os.open(name, DIR, dir_fd=src)
        try:
            dst_child = directory(dst, name, (mode & 0o777) | 0o700)
            try:
                merge(src_child, dst_child, counts, marker, rel_path)
            finally:
                os.close(dst_child)
        finally:
            os.close(src_child)
    elif current is not None:
        counts['skippedConflicts'] += 1
    elif stat.S_ISREG(mode):
        copy_file(src, dst, name, mode, marker, rel_path)
    else:
        # Links and special files are not portable between a Docker volume and a Host workspace.
        counts['skippedExcluded'] += 1


def merge(src, dst, counts, marker, prefix='', top_level=False):
    for name in os.listdir(src):
        if excluded(name) or (top_level and name in exclude_top):
            counts['skippedExcluded'] += 1
            continue
        original = info(src, name)
        if original is None:
            continue
        rel_path = name if not prefix else f'{prefix}/{name}'
        try:
            entry(src, dst, name, original.st_mode, info(dst, name), counts, marker, rel_path)
        except FileExistsError:
            counts['skippedConflicts'] += 1


def target():
    parts = relative.split('/')
    if any(part in ('', '.', '..') for part in parts):
        raise ValueError('invalid workspace')
    fd = os.open(root, DIR)
    for part in parts:
        try:
            child = directory(fd, part, 0o755)
        finally:
            os.close(fd)
        fd = child
    return fd


def check_writable(dst):
    name = '.nadi-probe-' + secrets.token_hex(12)
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dst)
    try:
        os.close(fd)
    finally:
        os.unlink(name, dir_fd=dst)


def same_source(marker):
    fd = os.open(MARK, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=marker)
    with os.fdopen(fd, 'rb') as receipt:
        if not stat.S_ISREG(os.fstat(receipt.fileno()).st_mode):
            return False
        try:
            raw = receipt.read(8193)
            if len(raw) > 8192:
                return False
            old = json.loads(raw)
        except (ValueError, UnicodeError):
            return False
        return isinstance(old, dict) and old.get('source') == source


def receipt_at(cache, namespace):
    try:
        marker = os.open(namespace, DIR, dir_fd=cache)
    except FileNotFoundError:
        return None
    try:
        existing = info(marker, MARK)
        if existing is None:
            return None
        return stat.S_ISREG(existing.st_mode) and same_source(marker)
    finally:
        os.close(marker)


def lock_is_stale(dst):
    st = info(dst, LOCK)
    if st is None or not stat.S_ISREG(st.st_mode):
        return False
    now = time.time()
    try:
        fd = os.open(LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dst)
        with os.fdopen(fd, 'rb') as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                return False
            raw = handle.read(4096)
    except OSError:
        return False
    pid = None
    ts = None
    if raw:
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                if type(data.get('pid')) is int and data['pid'] > 0:
                    pid = data['pid']
                if type(data.get('ts')) in (int, float):
                    ts = float(data['ts'])
        except (ValueError, UnicodeError):
            pass
    age = now - (ts if ts is not None else st.st_mtime)
    if age > LOCK_STALE_SECS:
        return True
    if pid is not None and os.path.isdir('/proc') and not os.path.exists(f'/proc/{pid}'):
        return True
    return False


def acquire_lock(dst):
    try:
        fcntl.flock(dst, fcntl.LOCK_EX)
        return None
    except OSError as err:
        if err.errno not in NO_FLOCK_ERRNOS:
            raise
    for attempt in range(2):
        try:
            fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=dst)
        except FileExistsError:
            if attempt == 0 and lock_is_stale(dst):
                try:
                    os.unlink(LOCK, dir_fd=dst)
                except FileNotFoundError:
                    pass
                continue
            raise
        try:
            with os.fdopen(fd, 'wb') as out:
                out.write((json.dumps(dict(pid=os.getpid(), ts=time.time())) + '\n').encode())
                out.flush()
        except BaseException:
            try:
                os.unlink(LOCK, dir_fd=dst)
            except OSError:
                pass
            raise
        return LOCK
    raise FileExistsError(LOCK)


def run():
    dst = target()
    if probe:
        check_writable(dst)
        return
    if not source or not os.path.lexists(source):
        return
    lock_file = acquire_lock(dst)
    try:
        cache = directory(dst, '.cache')
        recover_inflight(dst, cache)
        receipt = receipt_at(cache, 'nadi')
        if receipt is not None:
            if not receipt:
                print(json.dumps(dict(markerConflict=True)))
            return
        marker = directory(cache, 'nadi')
        counts = dict(skippedConflicts=0, skippedExcluded=0)
        if os.path.realpath(source) != source:
            raise ValueError('source is not a real volume directory')
        src_fd = os.open(source, DIR)
        try:
            merge(src_fd, dst, counts, marker, top_level=True)
        finally:
            os.close(src_fd)
        record = dict(date=datetime.datetime.now(datetime.timezone.utc).isoformat(), source=source, **counts)
        publish(
            marker,
            MARK,
            0o600,
            lambda out: out.write((json.dumps(record) + '\n').encode()),
            marker,
            f'.cache/nadi/{MARK}',
        )
        print(json.dumps(counts))
    finally:
        if lock_file is not None:
            try:
                os.unlink(lock_file, dir_fd=dst)
            except FileNotFoundError:
                pass


try:
    run()
except (OSError, ValueError, RecursionError):
    sys.exit('Workspace import could not finish safely. The original files are still in the Computer volume.')
`;
