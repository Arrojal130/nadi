"""One deterministic runtime-port watchdog tick. Ported from Runtime Port Home."""
import json
from pathlib import Path
import time

from runtime_services.bindings import binding
from runtime_services.lifecycle import Lifecycle, listener_inodes, live_pid, same_process
from runtime_services.registry import DIRECTORY, HISTORY, LIVE, archive, current, parse
from runtime_services.storage import Refusal, State, locked, read_text, replace_text, validate_process_record

WAITS = (120, 300, 900, 1800, 3600)
REMINDER = 21600


def reserve_attempt(incident, now):
    count = min(incident['attempts'] + 1, 1_000_000)
    incident.update(attempts=count, due=now + WAITS[min(count - 1, len(WAITS) - 1)])


def open_incident(state, identity):
    if identity not in state['services']:
        if len(state['services']) >= 128:
            raise Refusal('incident-capacity')
        state['services'][identity] = dict(attempts=0, due=0, alerted=False, notice_due=0)
    return state['services'][identity]


def pending_records(state, port):
    return [item['pending_stop'] for item in state['services'].values()
            if item.get('pending_stop', {}).get('port') == port]


def fixed_directory(directory):
    if directory.resolve() != directory or (directory / 'run').resolve() != directory / 'run':
        raise Refusal('unsafe-state-directory')


def live_record(directory, port):
    path = directory / 'run' / str(port) / 'service.pid'
    try:
        record = json.loads(read_text(path, 1024))
    except FileNotFoundError:
        return False
    validate_process_record(record)
    return live_pid(record)


class Watchdog:
    def __init__(self, directory=DIRECTORY, bind=binding, clock=time.time):
        self.directory = directory
        fixed_directory(directory)
        self.live = directory / LIVE
        self.history = directory / HISTORY
        self.store = State(directory / 'run')
        self.bind = bind
        self.clock = clock
        self.notices = []

    def bootstrap(self):
        # Never reconstruct a missing file in an existing state directory.
        fixed_directory(self.directory)
        try:
            self.directory.mkdir(mode=0o700, parents=True)
        except FileExistsError:
            return
        (self.directory / 'launch').mkdir()
        replace_text(self.live, '# Nadi runtime services\n')
        replace_text(self.history, '# Nadi runtime services — history\n')
        self.store.initialize()

    def admitted(self, entry):
        try:
            selected = self.bind(self.directory, entry.port)
            return selected if selected.admits(entry) else None
        except (OSError, ValueError, Refusal):
            return None

    def lifecycle(self, entry, selected, expiry):
        def precondition():
            now = self.clock()
            current(self.live, entry, now, expired=expiry)
            if entry.expired(now) != expiry or self.admitted(entry) != selected:
                raise Refusal('registration-or-launch-changed')
        return Lifecycle(selected, precondition)

    def notice(self, state, category, text, identity=''):
        now = self.clock()
        key = f'{category}:{identity}' if identity else category
        if now >= state['notices'].get(key, 0):
            state['notices'][key] = now + REMINDER
            self.store.save(state)
            self.notices.append(text)

    def failed(self, state, entry, opened):
        now = self.clock()
        if opened['attempts'] >= 3 and now >= opened['notice_due']:
            opened.update(alerted=True, notice_due=now + REMINDER)
            self.store.save(state)
            self.notices.append(f'{entry.port} control-failure; inspect its service log and occupancy')

    def recover(self, state, entry):
        if any(same_process(record) for record in pending_records(state, entry.port)):
            return
        previous = state['services'].pop(entry.identity, None)
        if previous is not None:
            self.store.save(state)
            if previous['alerted']:
                self.notices.append(f'{entry.port} recovered: exact owned listener')

    def ensure(self, state, entry, selected):
        watcher = self.lifecycle(entry, selected, expiry=False)
        if watcher.observe() == 'healthy':
            self.recover(state, entry)
            return
        if any(same_process(record) for record in pending_records(state, entry.port)):
            self.notice(state, 'reconcile', f'{entry.port} pending stop still alive', entry.identity)
            return
        opened = open_incident(state, entry.identity)
        now = self.clock()
        if now >= opened['due']:
            with locked(watcher.lock_path):
                watcher.precondition()
                reserve_attempt(opened, now)
                self.store.save(state)
                try:
                    watcher.ensure_locked()
                except (OSError, ValueError, Refusal):
                    pass  # Attempt was spent, including an uncertain failed start.
            if watcher.observe() == 'healthy':
                self.recover(state, entry)
                return
        self.failed(state, entry, opened)

    def finish_release(self, state, entry):
        if listener_inodes(entry.port) or live_record(self.directory, entry.port):
            return False
        pending = pending_records(state, entry.port)
        if any(same_process(record) for record in pending):
            return False
        archive(self.live, self.history, entry, self.clock(), lambda p: not listener_inodes(p))
        state['services'].pop(entry.identity, None)
        self.store.save(state)
        self.notices.append(f'{entry.port} expired registration archived')
        return True

    def stop_expired(self, state, entry, selected):
        opened = open_incident(state, entry.identity)
        now = self.clock()
        if now < opened['due']:
            self.failed(state, entry, opened)
            return False
        watcher = self.lifecycle(entry, selected, expiry=True)
        watcher.precondition()
        reserve_attempt(opened, now)
        try:
            record = watcher.record()
            watcher.verify(record)
            if any(old != record and same_process(old) for old in pending_records(state, entry.port)):
                raise Refusal('pending-stop-process-drift')
            opened['pending_stop'] = record
            self.store.save(state)
            watcher.stop_locked()
            return True
        except (OSError, ValueError, Refusal):
            self.store.save(state)
            self.failed(state, entry, opened)
            return False

    def release(self, state, entry, selected):
        lock = self.directory / 'run' / str(entry.port) / 'lifecycle.lock'
        with locked(lock):
            current(self.live, entry, self.clock())
            if self.finish_release(state, entry):
                return
            if selected is None:
                self.notice(state, 'expiry', f'{entry.port} expiry retained: unapproved listener', entry.identity)
            elif self.stop_expired(state, entry, selected):
                self.finish_release(state, entry)

    def run_locked(self):
        try:
            state = self.store.load()
        except (OSError, ValueError, Refusal):
            if self.store.damage_notice(self.clock()):
                self.notices.append('state-damage: control disabled; inspect retained state')
            return
        try:
            entries = parse(read_text(self.live))
        except (OSError, ValueError, Refusal):
            self.notice(state, 'registry', 'registry-invalid: no control or archival')
            return
        identities = {entry.identity for entry in entries}
        state['notices'] = {key: value for key, value in state['notices'].items()
                            if ':' not in key or key.rsplit(':', 1)[1] in identities}
        self.store.save(state)
        deadline = time.monotonic() + 40
        for entry in entries:
            if time.monotonic() >= deadline:
                self.notice(state, 'tick-budget', 'tick-budget: remaining observations deferred')
                break
            self.dispatch(state, entry)

    def dispatch(self, state, entry):
        try:
            selected = self.admitted(entry)
            if entry.expired(self.clock()):
                self.release(state, entry, selected)
            elif selected is not None:
                self.ensure(state, entry, selected)
            elif not listener_inodes(entry.port):
                self.notice(state, 'unadmitted', f'{entry.port} unadmitted; observation only', entry.identity)
        except (OSError, ValueError, Refusal) as error:
            if str(error) != 'lock-busy':
                self.notice(state, 'reconcile', f'{entry.port} reconciliation deferred', entry.identity)

    def tick(self):
        self.notices = []
        self.bootstrap()
        try:
            with locked(self.directory / 'run/watchdog.lock'):
                self.run_locked()
        except Refusal as error:
            if str(error) != 'lock-busy':
                raise
        return '\n'.join(['Runtime watchdog', *self.notices, 'WATCHDOG NOTICE END']) if self.notices else ''


def managed_pids(directory=DIRECTORY):
    # A missing registration or damaged recovery state means the process is ordinary work.
    try:
        watchdog = Watchdog(directory)
        entries = parse(read_text(watchdog.live))
        state = watchdog.store.load()
    except (OSError, ValueError, Refusal):
        return
    for entry in entries:
        if entry.expired(watchdog.clock()) or any(same_process(record) for record in pending_records(state, entry.port)):
            continue
        selected = watchdog.admitted(entry)
        if selected is None:
            continue
        try:
            watcher = Lifecycle(selected)
            record = watcher.record()
            watcher.verify(record)
            yield record['pid']
        except (OSError, ValueError, Refusal):
            continue
