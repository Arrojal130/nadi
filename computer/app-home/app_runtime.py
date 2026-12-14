#!/usr/bin/env python3
"""Run the Nadi port watchdog once, or stop one exact managed app."""
import argparse
import json
from pathlib import Path
import sys

# The caller uses Python -I; import only the image-owned program directory.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from runtime_services import status
from runtime_services.registry import PORTS, parse
from runtime_services.storage import Refusal, locked, read_text
from runtime_services.watchdog import Watchdog


def stop(watchdog, port):
    with locked(watchdog.directory / 'run/watchdog.lock'):
        # Verify watchdog recovery state is intact before stopping a running app.
        watchdog.store.load()
        entries = parse(read_text(watchdog.live))
        entry = next((entry for entry in entries if entry.port == port), None)
        selected = watchdog.admitted(entry) if entry is not None else None
        if selected is None:
            raise Refusal('no-admitted-app')
        lifecycle = watchdog.lifecycle(entry, selected, entry.expired(watchdog.clock()))
        with locked(lifecycle.lock_path):
            lifecycle.stop_locked()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--stop', type=int, choices=PORTS)
    mode.add_argument('--status', action='store_true')
    args = parser.parse_args()
    if args.status:
        print(json.dumps(status.snapshot()))
        return 0

    watchdog = Watchdog()
    try:
        if args.stop is not None:
            stop(watchdog, args.stop)
        else:
            notice = watchdog.tick()
            if notice:
                print(notice)
    except (OSError, ValueError, Refusal):
        print('App watchdog refused or could not finish; inspect registry, state and service logs.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
