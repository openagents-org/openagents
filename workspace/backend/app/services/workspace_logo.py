# -*- coding: utf-8 -*-
"""
A workspace's own logo, shown in place of the OpenAgents mark.

The picture lives in the file store, not in the database: the workspace row
is read on nearly every request and stays small. `settings["logo"]` keeps
only where the picture is: {"key": storage key, "type": content type,
"v": version}. Clients get the version alone (settings.logo) and fetch
GET /v1/workspaces/{id}/logo/{v}.

The version is random and long, so the address works as the permission to
see the picture: an <img> tag cannot send credentials, and only someone who
could load the workspace knows the address. A new upload gets a new version,
so the address can be cached for good.
"""

import secrets
from typing import Optional

SETTING = "logo"
# The web app shrinks a picture to 256 px before sending; this leaves room for
# a detailed PNG and refuses an original that skipped that step.
MAX_BYTES = 512 * 1024

# By content, not by the name or type the client claims. No SVG: it can carry
# scripts, and this picture is served from the API's own address.
_KINDS = (
    (b"\x89PNG\r\n\x1a\n", "image/png", "logo.png"),
    (b"\xff\xd8\xff", "image/jpeg", "logo.jpg"),
    (b"GIF87a", "image/gif", "logo.gif"),
    (b"GIF89a", "image/gif", "logo.gif"),
)


def kind_of(data: bytes) -> Optional[tuple[str, str]]:
    """(content type, file name) of a picture we accept, else None."""
    for magic, content_type, name in _KINDS:
        if data.startswith(magic):
            return content_type, name
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp", "logo.webp"
    return None


def new_version() -> str:
    return secrets.token_hex(16)


def stored(settings: Optional[dict]) -> Optional[dict]:
    """The stored entry when it is complete, else None."""
    entry = (settings or {}).get(SETTING)
    if isinstance(entry, dict) and all(isinstance(entry.get(k), str) and entry.get(k) for k in ("key", "type", "v")):
        return entry
    return None


def version(settings: Optional[dict]) -> Optional[str]:
    entry = stored(settings)
    return entry["v"] if entry else None
