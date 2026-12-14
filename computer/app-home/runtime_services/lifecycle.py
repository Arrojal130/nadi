"""Exact Linux process identity and shared manual/watchdog lifecycle locking."""
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import time
from runtime_services.storage import Refusal, locked, read_text, save_json, validate_process_record


def argv(pid):
    with Path(f'/proc/{pid}/cmdline').open('rb') as stream:
        data = stream.read(16385)
    if len(data) > 16384 or not data.endswith(b'\0'):
        raise Refusal('argv-boundary')
    return [part.decode() for part in data[:-1].split(b'\0')]


def process_identity(pid, binding):
    proc = Path(f'/proc/{pid}')
    stat = read_text(proc / 'stat', 4096).rsplit(')', 1)[1].split()
    if stat[0] == 'Z':
        raise ProcessLookupError(pid)
    if proc.stat().st_uid != os.getuid():
        raise Refusal('uid-mismatch')
    if tuple(argv(pid)) != binding.command:
        raise Refusal('argv-mismatch')
    if (proc / 'exe').resolve() != binding.interpreter or (proc / 'cwd').resolve() != binding.root:
        raise Refusal('executable-root-mismatch')
    return dict(pid=pid, start=stat[19], uid=os.getuid(), scope=process_scope(), port=binding.port)


def listener_inodes(port):
    inodes = set()
    for name in ('tcp', 'tcp6'):
        text = read_text(Path('/proc/net') / name, 2_097_152)
        for line in text.splitlines()[1:]:
            columns = line.split()
            if len(columns) < 10:
                raise Refusal('socket-table-shape')
            if columns[3] == '0A' and int(columns[1].rsplit(':', 1)[1], 16) == port:
                inodes.add(columns[9])
    return inodes


def owns_listener(pid, port):
    inodes = listener_inodes(port)
    descriptors = Path(f'/proc/{pid}/fd')
    owned = set()
    for index, fd in enumerate(descriptors.iterdir()):
        if index >= 4096:
            raise Refusal('descriptor-limit')
        try:
            target = os.readlink(fd)
        except FileNotFoundError:
            continue
        if target.startswith('socket:['):
            owned.add(target[8:-1])
    return bool(inodes) and inodes <= owned


def healthy(port, timeout=2):
    """An app need only accept TCP on loopback; HTTP auth is not a failure."""
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=timeout):
            return True
    except OSError:
        return False


class Lifecycle:
    def __init__(self, binding, precondition=lambda: None):
        self.binding = binding
        self.precondition = precondition
        self.child = None
        self.pid_path = binding.directory / 'service.pid'
        self.lock_path = binding.directory / 'lifecycle.lock'

    def record(self):
        value = json.loads(read_text(self.pid_path, 1024))
        validate_process_record(value)
        return value

    def verify(self, record):
        if process_identity(record['pid'], self.binding) != record:
            raise Refusal('process-start-mismatch')

    def observe(self):
        """Healthy foreign/unrecorded listeners are NEVER owned success."""
        try:
            listeners = listener_inodes(self.binding.port)
            if not listeners:
                return 'absent'
            record = self.record()
            self.verify(record)
            if not owns_listener(record['pid'], self.binding.port):
                return 'foreign-listener'
            if not healthy(self.binding.port):
                return 'unhealthy'
            self.verify(record)
            return 'healthy' if owns_listener(record['pid'], self.binding.port) else 'foreign-listener'
        except (OSError, ValueError, Refusal):
            return 'foreign-listener'

    def stop_record(self, record):
        """pidfd binds signal to process; identity revalidated after pidfd acquisition."""
        if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
            raise Refusal('pidfd-unavailable')
        descriptor = os.pidfd_open(record['pid'])
        try:
            self.precondition()
            self.verify(record)
            inodes_before = listener_inodes(self.binding.port)
            if inodes_before and not owns_listener(record['pid'], self.binding.port):
                raise Refusal('listener-attribution-mismatch')
            signal.pidfd_send_signal(descriptor, signal.SIGTERM)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if not same_process(record):
                    remaining = listener_inodes(self.binding.port)
                    if not remaining:
                        if self.child is not None and self.child.pid == record['pid']:
                            self.child.wait(timeout=1)
                        return
                    if remaining - inodes_before:
                        raise Refusal('replacement-listener')
                time.sleep(.05)
            raise Refusal(
                'replacement-listener'
                if not same_process(record) and listener_inodes(self.binding.port)
                else 'stop-unconfirmed'
            )
        finally:
            os.close(descriptor)

    def stopped(self, record):
        """Caller holds lifecycle lock. Absence alone never resolves a pending stop."""
        if same_process(record):
            return False
        if self.pid_path.exists() and live_pid(self.record()):
            return False
        return not listener_inodes(self.binding.port)

    def stop_locked(self):
        self.precondition()
        if not self.pid_path.exists():
            if listener_inodes(self.binding.port):
                raise Refusal('unrecorded-listener')
            return
        record = self.record()
        if same_process(record):
            self.stop_record(record)
        elif listener_inodes(self.binding.port):
            raise Refusal('stale-record-foreign-listener')
        elif live_pid(record):
            raise Refusal('stale-record-live-pid')
        self.pid_path.unlink()

    def ensure_locked(self):
        self.precondition()
        status = self.observe()
        if status == 'healthy':
            return
        if status == 'foreign-listener':
            raise Refusal(status)
        if self.pid_path.exists():
            record = self.record()
            if same_process(record):
                self.stop_record(record)
            elif live_pid(record):
                raise Refusal('stale-record-live-pid')
            self.pid_path.unlink()
        # Check again immediately before spawn; bind conflict never authorizes killing.
        if listener_inodes(self.binding.port):
            raise Refusal('listener-before-start')
        self.precondition()
        self.start()

    def start(self):
        if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
            raise Refusal('pidfd-unavailable')
        log = self.binding.directory / 'runtime-port-home.log'
        # One bounded retained log: service output never shares cron capture pipes.
        if log.exists() and log.stat().st_size > 1_048_576:
            log.replace(log.with_suffix('.previous.log'))
        with log.open('ab') as stream:
            child = subprocess.Popen(self.binding.command, cwd=self.binding.root,
                                     stdin=subprocess.DEVNULL, stdout=stream, stderr=stream,
                                     start_new_session=True, close_fds=True,
                                     env={**os.environ, 'HOME': '/home/nadi', 'PORT': str(self.binding.port)})
        self.child = child
        record = None
        try:
            record = self.capture(child)
            save_json(self.pid_path, record)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if child.poll() is not None:
                    raise Refusal('child-exited')
                if self.observe() == 'healthy':
                    return
                time.sleep(.05)
            raise Refusal('start-unhealthy')
        except BaseException:
            # Preserve record on uncertain cleanup; never replace it with guessed ownership.
            self.cleanup_failed_start(child, record)
            raise

    def capture(self, child):
        deadline = time.monotonic() + .5
        while time.monotonic() < deadline:
            try:
                return process_identity(child.pid, self.binding)
            except Refusal:
                if child.poll() is not None:
                    break
                time.sleep(.01)
        raise Refusal('child-identity-unconfirmed')

    def cleanup_failed_start(self, child, record):
        if child.poll() is not None:
            return
        try:
            record = record or process_identity(child.pid, self.binding)
            self.stop_record(record)
            child.wait(timeout=1)
        except (OSError, ValueError, Refusal, subprocess.TimeoutExpired):
            pass


def process_scope():
    boot = read_text(Path('/proc/sys/kernel/random/boot_id'), 64).strip()
    # Linux can reuse a PID namespace inode immediately after the predecessor stops.
    init_started = read_text(Path('/proc/1/stat'), 4096).rsplit(')', 1)[1].split()[19]
    return f'{boot}:{os.stat("/proc/self/ns/pid").st_ino}:{init_started}'


def same_process(record):
    if record['scope'] != process_scope():
        return False
    try:
        parts = read_text(Path(f'/proc/{record["pid"]}/stat'), 4096).rsplit(')', 1)[1].split()
        return parts[0] != 'Z' and parts[19] == record['start']
    except FileNotFoundError:
        return False


def live_pid(record):
    if record['scope'] != process_scope():
        return False
    pid = record['pid']
    try:
        return read_text(Path(f'/proc/{pid}/stat'), 4096).rsplit(')', 1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False
