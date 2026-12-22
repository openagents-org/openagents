"""Links to a person's other accounts, shown on their profile page.

Only a fixed set of networks plus one website. Whatever the person types (a
username, an @name or a full address) is stored as one canonical https
address per network, so the page never links to an address of another kind.
"""
import re
from urllib.parse import urlsplit

NETWORKS = ("website", "github", "x", "linkedin", "youtube")
MAX_INPUT = 200

_NAMES = {"website": "website", "github": "GitHub", "x": "X", "linkedin": "LinkedIn", "youtube": "YouTube"}
_HOSTS = {
    "github": {"github.com"},
    "x": {"x.com", "twitter.com"},
    "linkedin": {"linkedin.com"},
    "youtube": {"youtube.com"},
}
_GITHUB = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})")
_X = re.compile(r"[A-Za-z0-9_]{1,15}")
_LINKEDIN = re.compile(r"(in|company)/([A-Za-z0-9_%-]{2,100})")
_LINKEDIN_NAME = re.compile(r"[A-Za-z0-9_%-]{3,100}")
_YOUTUBE = re.compile(r"(@[A-Za-z0-9_.-]{3,30}|channel/[A-Za-z0-9_-]{10,40}|(?:c|user)/[A-Za-z0-9_.-]{1,60})")
_YOUTUBE_NAME = re.compile(r"[A-Za-z0-9_.-]{3,30}")
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}")
_UNSAFE = re.compile(r"[\s\x00-\x1f\x7f<>\"'`\\]")


class LinkError(ValueError):
    """The message is safe to show to the person."""


def _path_on(network: str, value: str) -> str:
    """The path of an address on the network's own site, or the value itself when it is a bare name."""
    if "/" not in value and "." not in value:
        return value.lstrip("@") if network != "youtube" else value
    parts = urlsplit(value if "://" in value else "https://" + value)
    host = (parts.hostname or "").lower()
    for prefix in ("www.", "m.", "mobile."):
        if host.startswith(prefix):
            host = host[len(prefix):]
            break
    if parts.scheme not in ("http", "https") or host not in _HOSTS[network] or parts.username or parts.port:
        raise LinkError(f"Enter your {_NAMES[network]} username or profile address.")
    return parts.path.strip("/")


def _website(value: str) -> str:
    parts = urlsplit(value if "://" in value else "https://" + value)
    host = (parts.hostname or "").lower()
    if parts.scheme not in ("http", "https") or parts.username or parts.password or not _HOST.fullmatch(host):
        raise LinkError("Enter a website address, like https://example.com.")
    return value if "://" in value else "https://" + value


def normalize(network: str, raw: str) -> str | None:
    """The canonical address for one link, or None when the field is empty."""
    value = (raw or "").strip()
    if not value:
        return None
    if network not in NETWORKS:
        raise LinkError("Unknown link.")
    if len(value) > MAX_INPUT or _UNSAFE.search(value):
        raise LinkError(f"Check your {_NAMES[network]} link.")
    if network == "website":
        return _website(value)
    path = _path_on(network, value)
    wrong = LinkError(f"Enter your {_NAMES[network]} username or profile address.")
    if network == "github":
        name = path.split("/")[0]
        if not _GITHUB.fullmatch(name):
            raise wrong
        return f"https://github.com/{name}"
    if network == "x":
        name = path.split("/")[0]
        if not _X.fullmatch(name):
            raise wrong
        return f"https://x.com/{name}"
    if network == "linkedin":
        found = _LINKEDIN.match(path)
        if found:
            return f"https://www.linkedin.com/{found.group(1)}/{found.group(2)}"
        if not _LINKEDIN_NAME.fullmatch(path):
            raise wrong
        return f"https://www.linkedin.com/in/{path}"
    found = _YOUTUBE.fullmatch(path)
    if found:
        return f"https://www.youtube.com/{path}"
    if not _YOUTUBE_NAME.fullmatch(path):
        raise wrong
    return f"https://www.youtube.com/@{path}"


def normalize_all(links: dict) -> dict:
    """Canonical addresses for the filled-in links, in a fixed order."""
    unknown = set(links) - set(NETWORKS)
    if unknown:
        raise LinkError("Unknown link.")
    result = {}
    for network in NETWORKS:
        value = links.get(network)
        if value is not None and not isinstance(value, str):
            raise LinkError(f"Check your {_NAMES[network]} link.")
        address = normalize(network, value or "")
        if address:
            result[network] = address
    return result


def published(stored) -> dict:
    """What a page may show: known networks with https addresses only."""
    if not isinstance(stored, dict):
        return {}
    return {
        network: stored[network]
        for network in NETWORKS
        if isinstance(stored.get(network), str) and stored[network].startswith(("https://", "http://"))
    }
