from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'computer/app-home'))

from app_runtime import main
from runtime_services import lifecycle, registry, status
from runtime_services.bindings import Binding, binding
from runtime_services.registry import parse
from runtime_services.storage import Refusal, save_json, validate_process_record
from runtime_services.watchdog import REMINDER, Watchdog

CREATED = '2026-11-29T00:00:00Z'
REGISTRY_HEADER = b'# Nadi runtime services\n'
TCP_APP = '''from pathlib import Path
from socketserver import BaseRequestHandler, TCPServer
import sys
endpoint = Path(sys.argv[1])
with TCPServer(('127.0.0.1', 0), BaseRequestHandler) as server:
    temp = endpoint.with_suffix('.tmp')
    temp.write_text(str(server.server_address[1]))
    temp.replace(endpoint)
    server.serve_forever()
'''


def registration(port, root, title='Test app', pointer='test-app', expiry='null'):
    lifecycle = 'persistent' if expiry == 'null' else 'temporary'
    return f'''## {port} — {title}
- **Pointer:** `{pointer}`
- **Proyecto:** Test
- **Por qué:** Fixture
- **Ruta completa:** `{root}`
- **Lifecycle:** `{lifecycle}`
- **Creado:** `{CREATED}`
- **Fecha límite:** `{expiry}`
- **Estado:** managed
- **URL:** http://localhost:{port}
'''


def reap(child):
    if child.poll() is None:
        child.kill()
    child.wait(timeout=1)


def cli_status(directory, connection):
    out = io.StringIO()
    with (patch.object(status, 'DIRECTORY', directory), patch.object(status, 'HTTPConnection', connection),
          patch('app_runtime.Watchdog', side_effect=AssertionError('status touched the watchdog')),
          patch.object(sys, 'argv', ['app_runtime.py', '--status']), redirect_stdout(out)):
        if main() != 0:
            raise AssertionError('status did not finish')
    return json.loads(out.getvalue())['ports']


class StatusPage(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != '/':
            self.send_error(404)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"<title> Demo &amp; routes </title><a href='/one'>One</a>"
                         b"<a href='https://outside.test/'>Outside</a>")

    def log_message(self, *_):
        pass


class AppPortStatusTests(unittest.TestCase):
    def test_missing_registry_does_not_create_any_files(self):
        with tempfile.TemporaryDirectory() as name:
            home = Path(name)

            def closed(*_args, **_kwargs):
                raise ConnectionRefusedError()

            slots = cli_status(home / 'absent', closed)
            self.assertEqual(list(home.iterdir()), [])
            self.assertEqual([row['port'] for row in slots], list(registry.PORTS))
            self.assertTrue(all(row['status'] == 'closed' and not row['registered'] for row in slots))

    def test_live_titles_routes_and_enrollment_with_one_bad_binding(self):
        with tempfile.TemporaryDirectory() as name:
            server = self.enterContext(HTTPServer(('127.0.0.1', 0), StatusPage))
            worker = Thread(target=server.serve_forever)
            worker.start()
            self.addCleanup(worker.join)
            self.addCleanup(server.shutdown)
            home = Path(name).resolve()
            (home / 'launch').mkdir()
            (home / registry.LIVE).write_text(registration(12100, home).replace('Proyecto:** Test', 'Proyecto:** `Test`')
                                               + '- **Datos:** `/tmp/dataset`\n' + registration(12101, home))
            (home / 'launch/12100.json').write_text(json.dumps(dict(cwd=str(home), argv=[sys.executable],
                                                                  pointer='`test-app`', created=CREATED)))
            (home / 'launch/12101.json').write_text('not json')
            connect = status.HTTPConnection

            def connection(host, port, **kwargs):
                if port not in (12100, 12102):
                    raise ConnectionRefusedError()
                return connect(host, server.server_port, **kwargs)

            with patch.object(status.bindings, 'binding', side_effect=lambda state, port: binding(state, port, home)):
                admitted, broken, unregistered, *_ = cli_status(home, connection)
            self.assertEqual((admitted['status'], admitted['enrolled'], admitted['title'], admitted['routes']),
                             ('open', True, 'Demo & routes', ['/one']))
            self.assertEqual((admitted['project'], admitted['purpose'], admitted['dataPath']),
                             ('Test', 'Fixture', '/tmp/dataset'))
            self.assertTrue(broken['registered'])
            self.assertFalse(broken['enrolled'])
            self.assertEqual((unregistered['status'], unregistered['registered'], unregistered['enrolled']),
                             ('open', False, False))


class AppPortTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.home = Path(directory.name).resolve()
        self.clock = 1795986000
        self.root = self.home / 'project'
        self.root.mkdir()
        self.state = self.home / 'state'
        self.watchdog = Watchdog(self.state, lambda state, port: binding(state, port, self.home),
                                 lambda: self.clock)
        self.watchdog.bootstrap()
        self.registry = self.watchdog.live

    def enroll(self, entry, *args):
        launch = self.state / 'launch' / f'{entry.port}.json'
        launch.write_text(json.dumps(dict(cwd=entry.root, argv=[str(Path(sys.executable).resolve()), *args],
                                          pointer=entry.pointer, created=CREATED)))

    def test_fresh_bootstrap_has_no_apps(self):
        self.assertEqual(self.registry.read_bytes(), REGISTRY_HEADER)
        self.assertEqual(parse(self.registry.read_text()), [])
        self.assertEqual(self.watchdog.tick(), '')

    def test_occupancy_is_not_enrollment_or_permission_to_reuse_an_old_binding(self):
        entry, = parse(registration(12109, self.root))
        self.assertIsNone(self.watchdog.admitted(entry))
        self.enroll(entry, '-V')
        self.assertIsNotNone(self.watchdog.admitted(entry))
        replacement, = parse(entry.raw.replace('test-app', 'new-project'))
        self.assertIsNone(self.watchdog.admitted(replacement))
        with self.assertRaisesRegex(Refusal, 'duplicate-port'):
            parse(entry.raw + entry.raw)

    @patch('runtime_services.watchdog.listener_inodes', return_value=set())
    def test_expiry_archive_is_replay_safe_and_never_reinitializes_damaged_state(self, _listeners):
        temporary = registration(12109, self.root, expiry='2026-11-29T01:00:00Z').replace('\n', '\r\n')
        entry, = parse(temporary)
        self.enroll(entry, '-V')
        original = REGISTRY_HEADER + temporary.encode()
        self.registry.write_bytes(original)
        self.assertIn('12109 expired registration archived', self.watchdog.tick())
        self.assertEqual(self.registry.read_bytes(), REGISTRY_HEADER)
        history = self.watchdog.history.read_bytes()
        self.assertIn(temporary.encode(), history)
        self.registry.write_bytes(original)
        self.watchdog.tick()
        self.assertEqual(self.watchdog.history.read_bytes(), history)
        self.assertEqual(self.registry.read_bytes(), REGISTRY_HEADER)
        self.watchdog.store.path.unlink()
        self.registry.write_bytes(original)
        self.assertIn('state-damage', self.watchdog.tick())
        self.assertEqual(self.registry.read_bytes(), original)
        self.assertFalse(self.watchdog.store.path.exists())

    @patch('runtime_services.watchdog.listener_inodes')
    def test_unadmitted_12100_stays_observed_without_control_or_notice_spam(self, listeners):
        original = REGISTRY_HEADER + registration(12100, '/opt/nadi/app-home', 'Nadi App Home',
                                                  'nadi-app-home').encode()
        self.registry.write_bytes(original)
        history = self.watchdog.history.read_bytes()
        with patch.object(self.watchdog, 'lifecycle', side_effect=AssertionError('unexpected process control')):
            listeners.return_value = {'observed'}
            self.assertEqual(self.watchdog.tick(), '')
            listeners.return_value = set()
            self.assertIn('12100 unadmitted', self.watchdog.tick())
            self.assertEqual(self.watchdog.tick(), '')
            self.clock += REMINDER - 1
            self.assertEqual(self.watchdog.tick(), '')
            self.clock += 1
            self.assertIn('12100 unadmitted', self.watchdog.tick())
            self.assertEqual(self.registry.read_bytes(), original)
        listeners.assert_called_with(12100)
        self.assertEqual(self.watchdog.history.read_bytes(), history)
        self.assertFalse((self.state / 'run/12100').exists())
        self.assertEqual(self.watchdog.store.load()['services'], {})

    @patch('runtime_services.watchdog.listener_inodes')
    def test_expired_unenrolled_row_keeps_the_ordinary_expiry_path(self, listeners):
        listeners.return_value = set()
        expired = REGISTRY_HEADER + registration(12100, '/opt/nadi/app-home', 'Old row', 'old-row',
                                                 '2026-11-29T01:00:00Z').encode()
        self.registry.write_bytes(expired)
        with patch.object(self.watchdog, 'lifecycle', side_effect=AssertionError('unexpected process control')):
            self.watchdog.tick()
        self.assertEqual(self.registry.read_bytes(), REGISTRY_HEADER)
        self.assertIn(b'Old row', self.watchdog.history.read_bytes())

    def test_enrolled_tcp_app_starts_stops_and_recovers(self):
        for port in (12100, 12101):
            with self.subTest(port=port):
                self._exercise_tcp_app(port)

    def _exercise_tcp_app(self, port):
        endpoint = self.root / str(port)
        real_listeners = lifecycle.listener_inodes
        connect = socket.create_connection
        popen = subprocess.Popen

        # Translate just the network lookups; never bind or connect to a real app port on the host.
        def listeners(requested):
            self.assertEqual(requested, port)
            return real_listeners(int(endpoint.read_text())) if endpoint.exists() else set()

        def connect_fixture(address, **kwargs):
            self.assertEqual(address, ('127.0.0.1', port))
            return connect(('127.0.0.1', int(endpoint.read_text())), **kwargs)

        def spawn(*args, **kwargs):
            child = popen(*args, **kwargs)
            self.addCleanup(reap, child)
            return child

        raw = registration(port, self.root)
        self.registry.write_bytes(REGISTRY_HEADER + raw.encode())
        entry, = parse(raw)
        self.enroll(entry, '-c', TCP_APP, endpoint.name)
        selected = self.watchdog.admitted(entry)
        self.assertIsNotNone(selected)
        with (patch.object(lifecycle, 'listener_inodes', listeners),
              patch.object(socket, 'create_connection', connect_fixture),
              patch.object(subprocess, 'Popen', spawn),
              patch('app_runtime.Watchdog', return_value=self.watchdog),
              patch.object(sys, 'argv', ['app_runtime.py', '--stop', str(port)])):
            self.watchdog.tick()
            watcher = self.watchdog.lifecycle(entry, selected, expiry=False)
            self.assertEqual(watcher.observe(), 'healthy')
            started = watcher.record()
            self.assertEqual(main(), 0)
            self.assertFalse(watcher.pid_path.exists())
            self.assertEqual(watcher.observe(), 'absent')
            endpoint.unlink()
            self.watchdog.tick()
            self.assertEqual(watcher.observe(), 'healthy')
            self.assertNotEqual(watcher.record(), started)
            # Damaged recovery state must refuse --stop instead of killing a working app.
            state_file = self.state / 'run/watchdog.json'
            saved_state = state_file.read_bytes()
            state_file.write_text('{broken')
            self.assertEqual(main(), 1)
            self.assertEqual(watcher.observe(), 'healthy')
            state_file.write_bytes(saved_state)
            self.assertEqual(main(), 0)
            endpoint.unlink()

    def test_registry_discovery_reads_legacy_without_writing_and_prefers_canonical(self):
        legacy = self.home / 'legacy'
        legacy.mkdir()
        old = legacy / registry.LIVE
        previous = registration(12109, self.root, 'Legacy directory').replace('\n', '\r\n')
        old.write_bytes(previous.encode())
        with patch.object(registry, 'DIRECTORY', self.state), patch.object(registry, 'LEGACY_DIRECTORY', legacy):
            self.registry.unlink()
            self.assertEqual(registry.read_live(), previous)
            self.assertFalse(self.registry.exists())
            self.registry.write_text(previous.replace('Legacy directory', 'New directory'))
            self.assertIn('New directory', registry.read_live())
            self.assertEqual(old.read_bytes(), previous.encode())

    def test_app_port_range_and_pid_record_bytes(self):
        self.assertEqual(registry.PORTS, tuple(range(12100, 12110)))
        pid_file = self.home / 'service.pid'
        record = dict(pid=42, start='123', uid=1000, scope='00000000-0000-0000-0000-000000000000:12:34', port=12100)
        validate_process_record(record)
        save_json(pid_file, record)
        self.assertEqual(pid_file.read_bytes(), b'{"pid": 42, "port": 12100, "scope": '
                         b'"00000000-0000-0000-0000-000000000000:12:34", "start": "123", "uid": 1000}\n')
        for port in (12099, 12110):
            with self.assertRaisesRegex(Refusal, 'pid-record-port'):
                validate_process_record({**record, 'port': port})

    def test_stop_record_waits_for_dying_inode_but_refuses_replacement(self):
        selected = Binding(12103, self.root, ('/usr/bin/python3',), self.state / 'run/12103', ('`app`', 0.0))
        watcher = lifecycle.Lifecycle(selected)
        record = dict(pid=42, start='123', uid=1000, scope='scope', port=12103)
        calls = iter([{999}, {999}, set()])
        with (patch.object(os, 'pidfd_open', return_value=7), patch.object(os, 'close'),
              patch.object(lifecycle.signal, 'pidfd_send_signal'), patch.object(watcher, 'verify'),
              patch.object(lifecycle, 'owns_listener', return_value=True),
              patch.object(lifecycle, 'same_process', return_value=False),
              patch.object(lifecycle, 'listener_inodes', side_effect=lambda _: next(calls)),
              patch.object(lifecycle.time, 'sleep')):
            watcher.stop_record(record)
        replaced = iter([{999}, {1000}])
        with (patch.object(os, 'pidfd_open', return_value=7), patch.object(os, 'close'),
              patch.object(lifecycle.signal, 'pidfd_send_signal'), patch.object(watcher, 'verify'),
              patch.object(lifecycle, 'owns_listener', return_value=True),
              patch.object(lifecycle, 'same_process', return_value=False),
              patch.object(lifecycle, 'listener_inodes', side_effect=lambda _: next(replaced))):
            with self.assertRaisesRegex(Refusal, 'replacement-listener'):
                watcher.stop_record(record)


if __name__ == '__main__':
    unittest.main()
