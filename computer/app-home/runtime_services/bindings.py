"""Explicit execution enrollment, separate from the Markdown occupancy registry."""
from dataclasses import dataclass
import json
from pathlib import Path

from runtime_services.registry import PORTS, timestamp
from runtime_services.storage import Refusal, read_text

HOME = Path('/home/nadi')


@dataclass(frozen=True)
class Binding:
    port: int
    root: Path
    command: tuple
    directory: Path
    registration: tuple

    @property
    def interpreter(self):
        return Path(self.command[0]).resolve(strict=True)

    def admits(self, entry):
        return (entry.port == self.port and entry.root == str(self.root)
                and self.registration == (entry.pointer, entry.created))


def launch_document(path):
    if path.parent.resolve() != path.parent:
        raise Refusal('unsafe-launch-directory')
    value = json.loads(read_text(path, 8192))
    if not isinstance(value, dict) or set(value) != {'cwd', 'argv', 'pointer', 'created'}:
        raise Refusal('launch-shape')
    if not all(isinstance(value[key], str) for key in ('cwd', 'pointer', 'created')):
        raise Refusal('invalid-launch-registration')
    command = value['argv']
    if not isinstance(command, list) or not 1 <= len(command) <= 32:
        raise Refusal('launch-shape')
    if not all(isinstance(arg, str) and '\0' not in arg for arg in command):
        raise Refusal('invalid-argv')
    if not Path(command[0]).is_absolute():
        raise Refusal('absolute-executable-required')
    return value


def binding(state, port, home=HOME):
    if port not in PORTS:
        raise Refusal('invalid-port')
    value = launch_document(state / 'launch' / f'{port}.json')
    root = Path(value['cwd'])
    if not root.is_relative_to(home) or str(root) != value['cwd'] or root.resolve(strict=True) != root or not root.is_dir():
        raise Refusal('unsafe-launch-root')
    registration = (value['pointer'], timestamp(value['created']))
    return Binding(port, root, tuple(value['argv']), state / 'run' / str(port), registration)
