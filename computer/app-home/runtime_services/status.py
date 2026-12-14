"""Read-only inventory of the Computer's fixed app ports."""
from concurrent.futures import ThreadPoolExecutor
import html
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
import re
from urllib.parse import urljoin, urlsplit

from runtime_services import bindings
from runtime_services.registry import DIRECTORY, FIELD, LIVE, PORTS, parse
from runtime_services.storage import Refusal, read_text

BODY_CAP = 131072
ROUTE_CAP = 24
METADATA = {'Proyecto': 'project', 'Por qué': 'purpose', 'Datos': 'dataPath'}
TITLE = re.compile(r'<title\b[^>]*>(.*?)</title>', re.I | re.S)
LOC = re.compile(r'<loc\b[^>]*>(.*?)</loc>', re.I | re.S)


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.hrefs.extend(value for key, value in attrs if key == 'href' and value)


def fetch(port, path):
    # Direct loopback only: no proxy environment and no redirect handling.
    connection = HTTPConnection('127.0.0.1', port, timeout=1.2)
    try:
        connection.request('GET', path)
        with connection.getresponse() as response:
            if not 200 <= response.status < 300:
                return ''
            try:
                return response.read(BODY_CAP).decode('utf-8', 'replace')
            except (OSError, HTTPException, ValueError):
                return ''
    finally:
        connection.close()


def route_from(base, href):
    href = href.strip()
    if not href or href.startswith('#') or re.search(r'[\\\x00-\x1f\x7f]', href):
        return None
    try:
        url = urlsplit(urljoin(base, href))
    except ValueError:
        return None
    if (url.scheme, url.netloc) != ('http', urlsplit(base).netloc):
        return None
    path = url.path or '/'
    # The client will resolve this against a public origin, never as a network-path reference.
    if path.startswith('//'):
        return None
    return (path + ('?' + url.query if url.query else ''))[:512]


def routes(base, hrefs):
    found = {}
    for href in hrefs:
        route = route_from(base, href)
        if route is not None:
            found[route] = None
        if len(found) == ROUTE_CAP:
            break
    return list(found)


def probe_routes(port, body):
    base = f'http://127.0.0.1:{port}/'
    try:
        sitemap = fetch(port, '/sitemap.xml')
        found = routes(base, (html.unescape(match[1]) for match in LOC.finditer(sitemap)))
        if found:
            return found
    except (OSError, HTTPException, ValueError):
        pass
    links = Links()
    try:
        links.feed(body)
    except (AssertionError, ValueError):
        # HTMLParser can reject malformed declarations; keep links already parsed.
        pass
    return routes(base, links.hrefs)


def probe(port, title):
    try:
        body = fetch(port, '/')
    except (OSError, HTTPException, ValueError):
        return 'closed', title, []
    match = TITLE.search(body)
    if match:
        title = ' '.join(html.unescape(match[1]).split())[:120] or title
    return 'open', title, probe_routes(port, body)


def metadata(entry):
    result = dict.fromkeys(METADATA.values())
    if entry is not None:
        for line in entry.raw.splitlines():
            match = FIELD.match(line)
            if match and match[1] in METADATA:
                value = match[2].strip()
                if value.startswith('`') and value.endswith('`'):
                    value = value[1:-1].strip()
                result[METADATA[match[1]]] = value or None
    return result


def slot(port, entry):
    try:
        selected = bindings.binding(DIRECTORY, port)
        enrolled = bool(selected is not None and entry is not None and selected.admits(entry))
    except (OSError, ValueError, Refusal):
        enrolled = False
    state, title, found = probe(port, entry.title if entry else f'Service on {port}')
    return dict(port=port, status=state, registered=entry is not None, enrolled=enrolled,
                title=title, lifecycle=entry.lifecycle if entry else None,
                deadline=entry.deadline if entry else None, routes=found,
                internalUrl=f'http://nadi-computer:{port}/', **metadata(entry))


def snapshot():
    try:
        entries = {entry.port: entry for entry in parse(read_text(DIRECTORY / LIVE))}
    except (OSError, ValueError, Refusal):
        entries = {}
    with ThreadPoolExecutor(max_workers=len(PORTS)) as pool:
        return {'ports': list(pool.map(lambda port: slot(port, entries.get(port)), PORTS))}
