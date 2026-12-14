"""Small cooperative locks and durable bounded local documents (Linux)."""
import contextlib
import fcntl
import json
import math
import os
import re
import stat
from pathlib import Path
import tempfile


class Refusal(Exception):
    """Observed ambiguity: no destructive effect is authorized."""


def read_text(path, cap=1_048_576):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise Refusal('not-regular-document')
        data = stream.read(cap + 1)
    if len(data) > cap:
        raise Refusal('document-size-limit')
    return data.decode('utf-8')


@contextlib.contextmanager
def locked(path):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise Refusal('lock-busy') from error
        try:
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def replace_text(path, text, expected=None):
    """fsync + same-directory replacement; NOT a CAS against arbitrary editors."""
    path = Path(path)
    if path.is_symlink():
        raise Refusal('symlink-document')
    if expected is not None and read_text(path, max(len(expected.encode()) + 1, 1_048_576)) != expected:
        raise Refusal('document-drift')
    previous = path.stat() if path.exists() else None
    fd, name = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            if previous is not None:
                actual = os.fstat(stream.fileno())
                if (actual.st_uid, actual.st_gid) != (previous.st_uid, previous.st_gid):
                    raise Refusal('replacement-owner-mismatch')
                os.fchmod(stream.fileno(), stat.S_IMODE(previous.st_mode))
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(name).unlink(missing_ok=True)


def save_json(path, value):
    replace_text(path, json.dumps(value, sort_keys=True, allow_nan=False) + '\n')


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


class State:
    """Budgets are never reconstructed from missing/corrupt initialized state."""
    def __init__(self, directory):
        self.directory = Path(directory)
        self.path = self.directory / 'watchdog.json'
        self.marker = self.directory / 'initialized'

    def initialize(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        with locked(self.directory / 'watchdog.lock'):
            if self.path.exists() or self.marker.exists():
                raise Refusal('already-initialized-or-damaged')
            self.save(dict(version=1, diagnostic_due=0, services={}, notices={}))
            replace_text(self.marker, 'watchdog-state-v1\n')

    def load(self):
        if read_text(self.marker, 64) != 'watchdog-state-v1\n':
            raise Refusal('state-marker')
        value = json.loads(read_text(self.path))
        validate_state(value)
        return value

    def save(self, value):
        validate_state(value)
        save_json(self.path, value)

    def damage_notice(self, now):
        # Notification-only fallback; never recreates control/diagnostic budgets.
        path = self.directory / 'state-damage.notice'
        if path.exists() and now < path.stat().st_mtime + 21600:
            return False
        replace_text(path, 'state-damage; inspect preserved marker/state before recovery\n')
        os.utime(path, (now, now))
        return True


def validate_state(value):
    if not isinstance(value, dict) or set(value) != {'version', 'diagnostic_due', 'services', 'notices'}:
        raise Refusal('state-shape')
    if type(value['version']) is not int or value['version'] != 1 or not number(value['diagnostic_due']):
        raise Refusal('state-version-budget')
    services, notices = value['services'], value['notices']
    if not isinstance(services, dict) or len(services) > 128:
        raise Refusal('state-services')
    validate_notices(notices)
    for key, incident in services.items():
        if re.fullmatch(r'[0-9a-f]{64}', key) is None:
            raise Refusal('state-service-identity')
        validate_incident(incident)


def validate_notices(notices):
    if not isinstance(notices, dict) or len(notices) > 128:
        raise Refusal('state-notices')
    for key, due in notices.items():
        known = key in ('registry', 'tick-budget') or re.fullmatch(r'(unadmitted|expiry|reconcile):[0-9a-f]{64}', key)
        if not known or not number(due):
            raise Refusal('state-notice-key-budget')


def validate_process_record(value):
    if not isinstance(value, dict) or set(value) != {'pid', 'start', 'uid', 'scope', 'port'}:
        raise Refusal('pid-record-shape')
    if type(value['pid']) is not int or value['pid'] <= 1 or type(value['uid']) is not int or value['uid'] < 0:
        raise Refusal('pid-record-values')
    if not isinstance(value['start'], str) or not value['start'].isdigit() or len(value['start']) > 32:
        raise Refusal('pid-record-start')
    if not isinstance(value['scope'], str) or not re.fullmatch(r'[a-f0-9-]{36}:[0-9]{1,20}:[0-9]{1,20}', value['scope']):
        raise Refusal('pid-record-scope')
    if type(value['port']) is not int or not 12100 <= value['port'] <= 12109:
        raise Refusal('pid-record-port')


def validate_incident(incident):
    required = {'attempts', 'due', 'alerted', 'notice_due'}
    if not isinstance(incident, dict) or set(incident) not in (required, required | {'pending_stop'}):
        raise Refusal('incident-shape')
    if 'pending_stop' in incident:
        validate_process_record(incident['pending_stop'])
    if type(incident['attempts']) is not int or not 0 <= incident['attempts'] <= 1_000_000:
        raise Refusal('incident-attempts')
    if type(incident['alerted']) is not bool or not all(number(incident[k]) for k in ('due', 'notice_due')):
        raise Refusal('incident-budget')
