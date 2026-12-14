"""A jam's cover image (hosted): the picture on its link preview and on its card in the feed.

The owner uploads one from the Publish dialog and can replace or remove it at any time. The
server redraws whatever was uploaded as one JPEG in the card's shape, which also drops the
photo's metadata. The image lives in the Jam bucket; the jam's settings only record that there
is one and when it last changed.
"""
import base64
import io
import logging
import re
import time
from typing import Optional

from app.models import Workspace
from app.services import guest_links as svc
from app.services.jam_cloud import storage

logger = logging.getLogger(__name__)

WIDTH, HEIGHT = 1200, 630
MAX_UPLOAD = 8 * 1024 * 1024          # of the picture as uploaded, before it is redrawn
_DATA_URL = re.compile(r"data:image/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=\s]+)")


def _share(workspace) -> dict:
    return ((workspace.settings or {}).get("openagents_share") or {}) if workspace is not None else {}


def _key(workspace_id) -> str:
    return f"covers/{workspace_id}.jpg"


def _api_base() -> str:
    import app.config as app_config  # read at call time: settings can be reloaded
    return (app_config.config.PUBLIC_API_BASE or "").rstrip("/")


def url(workspace, token: Optional[str]) -> Optional[str]:
    """Where the jam's cover is served, or None when it has none. The version in the address
    changes with every upload, so a replaced cover is never served from a cache."""
    version = (_share(workspace).get("cover") or {}).get("v")
    return f"{_api_base()}/v1/jam/public/cover/{token}?v={version}" if version and token else None


def _redraw(raw: bytes) -> bytes:
    """The upload as a JPEG of the card's shape: scaled to cover it, cut from the middle."""
    from PIL import Image, ImageOps
    try:
        image = Image.open(io.BytesIO(raw))
        image.load()
        image = ImageOps.exif_transpose(image)
        if image.mode in ("RGBA", "LA", "P"):
            image = image.convert("RGBA")
            ground = Image.new("RGB", image.size, "#ffffff")
            ground.paste(image, mask=image.split()[-1])
            image = ground
        image = ImageOps.fit(image.convert("RGB"), (WIDTH, HEIGHT), Image.LANCZOS, centering=(0.5, 0.5))
    except Exception:
        raise svc.LinkError(400, "That file isn't a picture we can read. Use a JPEG, PNG or WebP image.")
    out = io.BytesIO()
    image.save(out, "JPEG", quality=86, optimize=True)
    return out.getvalue()


def set_cover(db, workspace: Workspace, data_url: str) -> None:
    if not storage.configured():
        raise svc.LinkError(409, "Cover images aren't available on this server.")
    match = _DATA_URL.fullmatch((data_url or "").strip())
    if not match:
        raise svc.LinkError(400, "Use a JPEG, PNG or WebP image.")
    try:
        raw = base64.b64decode(match.group(1), validate=False)
    except Exception:
        raise svc.LinkError(400, "That picture didn't arrive whole. Try again.")
    if len(raw) > MAX_UPLOAD:
        raise svc.LinkError(413, "That picture is too large. Use one under 8 MB.")
    storage.bucket().put(_key(workspace.id), _redraw(raw), "image/jpeg")
    svc._set_share_flag(db, workspace, cover={"v": int(time.time())})
    db.commit()


def clear_cover(db, workspace: Workspace) -> None:
    if not _share(workspace).get("cover"):
        return
    svc._set_share_flag(db, workspace, cover=None)
    db.commit()
    forget(workspace.id)


def forget(workspace_id) -> None:
    """Delete the stored picture (the cover was removed, or the jam was deleted)."""
    try:
        if storage.configured():
            storage.bucket().delete([_key(workspace_id)])
    except Exception:
        logger.exception("jam cover: could not delete the cover of %s", workspace_id)


def read(db, token: str) -> Optional[bytes]:
    """The cover of the jam this link opens, or None. Whoever holds a jam's link can already
    read the jam, so its cover is served to them whether or not the jam is published."""
    try:
        _link, workspace, _channel = svc.live_link(db, token)
    except svc.LinkError:
        return None
    if not _share(workspace).get("cover") or not storage.configured():
        return None
    try:
        return storage.bucket().open(_key(workspace.id)).read()
    except Exception:
        logger.exception("jam cover: could not read the cover of %s", workspace.id)
        return None
