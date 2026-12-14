"""Registry is occupancy data, never executable enrollment or commands."""
from dataclasses import dataclass
from datetime import datetime
import hashlib
from pathlib import Path
import re
from runtime_services.storage import Refusal, read_text, replace_text

DIRECTORY = Path('/home/nadi/.local/share/nadi-apps')
LEGACY_DIRECTORY = Path('/home/noid/.local/share/noid-apps')
PORTS = tuple(range(12100, 12110))
LIVE = 'runtime_services_live.md'
HISTORY = 'runtime_services_history.md'
HEAD = re.compile(r'^## (1210[0-9]) — ([^\r\n]+)$')
FIELD = re.compile(r'^- \*\*([^*\r\n]+):\*\*\s+(.+)$')
REQUIRED = {'Pointer', 'Proyecto', 'Por qué', 'Ruta completa', 'Lifecycle', 'Creado', 'Fecha límite', 'Estado', 'URL'}


def read_live():
    try:
        return read_text(DIRECTORY / LIVE)
    except FileNotFoundError:
        return read_text(LEGACY_DIRECTORY / LIVE)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def timestamp(text):
    result = datetime.fromisoformat(text)
    if result.tzinfo is None or result.utcoffset() is None:
        raise Refusal('naive-timestamp')
    return result.timestamp()


def literal(text):
    match = re.match(r'^`([^`\r\n]+)`(?:[^\r\n]*)$', text)
    if not match:
        raise Refusal('field-literal')
    return match[1]


@dataclass(frozen=True)
class Entry:
    port: int
    title: str
    pointer: str
    root: str
    lifecycle: str
    created: float
    deadline: float | None
    identity: str
    raw: str
    start: int
    end: int

    def expired(self, now):
        return self.deadline is not None and now >= self.deadline


def headings(text):
    """Only unfenced level-two blocks; offsets preserve ALL original bytes."""
    out, offset, fence = [], 0, None
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        marker = re.match(r'^(`{3,}|~{3,})', stripped)
        if marker:
            token = marker[1]
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
        elif fence is None and line.startswith('## '):
            out.append((offset, line.rstrip('\r\n')))
        offset += len(line)
    if fence is not None:
        raise Refusal('unclosed-registry-fence')
    return out


def parse(text):
    blocks = headings(text)
    entries = []
    for index, (start, title) in enumerate(blocks):
        match = HEAD.fullmatch(title)
        if not match:
            if re.match(r'^## 121\d', title):
                raise Refusal('invalid-local-heading')
            continue
        end = blocks[index + 1][0] if index + 1 < len(blocks) else len(text)
        entries.append(parse_entry(int(match[1]), match[2], text[start:end], start, end))
    if len({e.port for e in entries}) != len(entries):
        raise Refusal('duplicate-port')
    return entries


def parse_entry(port, title, raw, start, end):
    if re.search(r'^[ \t]*(`{3,}|~{3,})', raw, re.M):
        raise Refusal('fenced-registration')
    fields = {}
    for line in raw.splitlines()[1:]:
        match = FIELD.match(line)
        if match:
            key, value = match.groups()
            if key in fields:
                raise Refusal('duplicate-field')
            fields[key] = value
    if not REQUIRED <= fields.keys():
        raise Refusal('missing-registry-field')
    root = literal(fields['Ruta completa'])
    path = Path(root)
    if not path.is_absolute() or '..' in path.parts or str(path) != root:
        raise Refusal('unsafe-root')
    lifecycle = literal(fields['Lifecycle'])
    created = timestamp(literal(fields['Creado']))
    deadline_text = literal(fields['Fecha límite'])
    if lifecycle not in ('persistent', 'temporary'):
        raise Refusal('invalid-lifecycle')
    if (lifecycle == 'persistent') != (deadline_text == 'null'):
        raise Refusal('invalid-deadline')
    deadline = None if deadline_text == 'null' else timestamp(deadline_text)
    if deadline is not None and deadline < created:
        raise Refusal('deadline-before-creation')
    identity = digest(f'{port}\n{root}\n{lifecycle}\n{created}\n{fields["Pointer"]}')
    return Entry(port, title, fields['Pointer'], root, lifecycle, created, deadline, identity, raw, start, end)


def current(path, entry, now, expired=True):
    text = read_text(path)
    found = next((e for e in parse(text) if e.port == entry.port), None)
    if found is None or found.raw != entry.raw or (expired and not found.expired(now)):
        raise Refusal('registration-changed')
    return text, found


def replay_matches(history, begin, end, raw):
    if history.count(begin) != 1 or history.count(end) != 1:
        return False
    stored = history.split(begin, 1)[1].split(end, 1)[0]
    if not stored.startswith(raw):
        return False
    evidence = stored[len(raw):]
    match = re.fullmatch(r'\n- \*\*Liberado:\*\* `([^`]+)`; expired; freshly verified no listener\.\n', evidence)
    if match is None:
        return False
    try:
        timestamp(match[1])
        return True
    except (ValueError, Refusal):
        return False


def archive(live, history, entry, now, absent):
    """Caller holds watchdog writer lock. Append before remove, replay-safe.

    Cooperative preimage checks cannot exclude a final arbitrary-editor race.
    """
    before, fresh = current(live, entry, now)
    if not absent(entry.port):
        raise Refusal('listener-before-archive')
    old_history = read_text(history, 4_194_304)
    release_id = digest(entry.identity + '\n' + entry.raw)
    begin = f'<!-- watchdog-release:{release_id} -->\n'
    end = f'<!-- /watchdog-release:{release_id} -->\n'
    stamp = datetime.fromtimestamp(now).astimezone().isoformat()
    record = begin + entry.raw + f'\n- **Liberado:** `{stamp}`; expired; freshly verified no listener.\n' + end
    if begin in old_history:
        if not replay_matches(old_history, begin, end, entry.raw):
            raise Refusal('archive-replay-mismatch')
        appended = old_history
    else:
        appended = old_history + '\n' + record
        if len(appended.encode()) > 4_194_304:
            raise Refusal('history-size-limit')
        # Both preimages checked before each file write.
        if read_text(live) != before or read_text(history, 4_194_304) != old_history:
            raise Refusal('archive-preimage-drift')
        replace_text(history, appended, expected=old_history)
    again, fresh = current(live, entry, now)
    if again != before or read_text(history, 4_194_304) != appended or not absent(entry.port):
        raise Refusal('archive-reconcile-drift')
    replace_text(live, before[:fresh.start] + before[fresh.end:], expected=before)
    return release_id
