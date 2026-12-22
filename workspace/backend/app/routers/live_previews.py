"""Live previews: a running web server (usually an agent's dev server behind a
tunnel) shown in the artifact panel at full resolution.

A preview is a small workspace file holding the URL, so it inherits the
thread's access rules, artifact listing, pinning and sharing like any other
file. The viewer's own browser loads the URL in a sandboxed frame; nothing is
proxied. The status probe is the only server-side request, and it goes through
the SSRF-safe fetcher.
"""
import json
import logging
import uuid
from typing import Literal, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.database import get_db
from app.models import BrowserTab, FileRecord
from app.net_security import UnsafeURLError, safe_fetch
from app.response import success_response
from app.routers.files import _owner_for, _viewer_for
from app.routers.network import _emit_event_blocking
from app.routers.sharing import _load
from app.routers.web_projects import target_channel
from app.services.access_model import allowed, can_read_file, resource_for_file
from app.storage import get_file_store
from openagents.core.onm_events import Event

logger = logging.getLogger(__name__)
router = APIRouter(prefix='/v1', tags=['live-previews'])
LIVE_PREVIEW_TYPE = 'application/vnd.openagents.live-preview+json'
SUFFIX = '.livepreview.json'
MAX_URL = 2048
LOOPBACK = {'localhost', '127.0.0.1', '::1', '[::1]'}
# Statuses a tunnel or proxy returns when the server behind it is gone.
DOWN_STATUSES = {502, 503, 504, 521, 522, 523, 530}


def check_url(url: str) -> str:
    """https anywhere, or http on this machine (browsers allow both in a frame)."""
    url = (url or '').strip()
    if not url or len(url) > MAX_URL or any(ord(c) < 33 for c in url):
        raise HTTPException(400, 'Enter the full preview address, for example https://name.trycloudflare.com.')
    try:
        parts = urlsplit(url)
        parts.port
    except ValueError:
        raise HTTPException(400, 'The preview address is not a valid URL.')
    host = (parts.hostname or '').lower()
    if not host:
        raise HTTPException(400, 'The preview address has no host.')
    if parts.username or parts.password:
        raise HTTPException(400, 'Remove the user name or password from the preview address.')
    if parts.scheme == 'https' or (parts.scheme == 'http' and host in LOOPBACK):
        return url
    if parts.scheme == 'http':
        raise HTTPException(400, 'Use an https address. Browsers block plain http pages inside the workspace; '
                                 'a tunnel such as cloudflared gives your local server an https address.')
    raise HTTPException(400, 'Only https addresses can be previewed.')


class PublishLivePreview(BaseModel):
    network: str
    url: str = Field(max_length=MAX_URL)
    title: Optional[str] = Field(None, max_length=120)
    channel_name: Optional[str] = None
    source: Optional[str] = None
    visibility: Literal['private', 'public', 'inherit'] = 'inherit'


def readable(db, ctx, preview_id, lock=False):
    query = select(FileRecord).where(FileRecord.id == preview_id)
    row = db.execute(query.with_for_update() if lock else query).scalar_one_or_none()
    if (not row or str(row.workspace_id) != ctx.wid or row.status != 'active'
            or row.content_type != LIVE_PREVIEW_TYPE or not can_read_file(db, ctx.wid, ctx.viewer, row)):
        raise HTTPException(404, 'Live preview not available.')
    return row


def read_preview(row) -> dict:
    try:
        data = json.loads(get_file_store().read(row.storage_key))
        return {'url': check_url(data['url']), 'title': str(data.get('title') or '')[:120]}
    except (HTTPException, ValueError, KeyError, TypeError, RuntimeError, OSError):
        raise HTTPException(404, 'Live preview not available.')


def origin_of(url: str) -> Optional[str]:
    try:
        parts = urlsplit((url or '').strip())
        return f"{parts.scheme.lower()}://{(parts.hostname or '').lower()}:{parts.port or (443 if parts.scheme == 'https' else 80)}" if parts.hostname else None
    except ValueError:
        return None


def preview_for_url(db, workspace_id: str, url: str):
    """An agent's live preview of the site `url` is on, if any: (id, title) or None.

    Only agents' previews count: a page a person opened in the panel (any
    public site) must not stop agents using a browser tab there."""
    origin = origin_of(url)
    if not origin or not origin.startswith(('https://', 'http://')):
        return None
    rows = db.execute(select(FileRecord).where(FileRecord.workspace_id == workspace_id,
        FileRecord.content_type == LIVE_PREVIEW_TYPE, FileRecord.status == 'active',
        FileRecord.uploaded_by.like('openagents:%'))
        .order_by(FileRecord.created_at.desc()).limit(200)).scalars().all()
    for row in rows:
        try:
            data = read_preview(row)
        except HTTPException:
            continue
        if origin_of(data['url']) == origin:
            return row.id, data['title']
    return None


def default_title(url: str) -> str:
    return urlsplit(url).hostname or 'Live preview'


def publish(body: PublishLivePreview, preview_id, db, token, authorization):
    ctx, error = _load(db, body.network, token, authorization)
    if error: return error
    ctx.viewer = _viewer_for(db, ctx.workspace, token, authorization, body.source)
    url = check_url(body.url)
    row = readable(db, ctx, preview_id, lock=True) if preview_id else None
    if row:
        if not allowed(db, ctx.viewer, resource_for_file(row), 'act', workspace_id=ctx.wid):
            raise HTTPException(403, 'You cannot update this live preview.')
        title = (body.title or '').strip() or read_preview(row)['title'] or default_title(url)
    else:
        if body.channel_name:
            body.channel_name = target_channel(db, ctx, body.channel_name)
        if body.visibility == 'inherit' and not body.channel_name:
            raise HTTPException(400, 'Select a thread to inherit its sharing.')
        title = (body.title or '').strip() or default_title(url)
    data = json.dumps({'url': url, 'title': title}).encode()
    store = get_file_store()
    key = store.save(ctx.wid, str(uuid.uuid4()), 'live-preview.json', data)
    old_key = row.storage_key if row else None
    if not row:
        row = FileRecord(id=str(uuid.uuid4()), workspace_id=ctx.wid, uploaded_by=ctx.viewer.label,
            owner=_owner_for(ctx.viewer, body.source), channel_name=body.channel_name,
            visibility=None if body.visibility == 'inherit' else body.visibility)
        db.add(row)
    row.filename = title + SUFFIX
    row.content_type = LIVE_PREVIEW_TYPE; row.size = len(data); row.storage_key = key
    try:
        db.commit()
    except Exception:
        db.rollback(); store.delete(key); raise
    if old_key:
        try: store.delete(old_key)
        except Exception: pass
    _emit_event_blocking(Event(type='workspace.file.uploaded', source=ctx.viewer.label,
        target=f'channel/{row.channel_name}' if row.channel_name else 'core',
        payload={'file_id': row.id, 'filename': row.filename, 'content_type': LIVE_PREVIEW_TYPE, 'size': row.size}),
        ctx.workspace, db, token=token or ctx.workspace.password_hash)
    return ctx.workspace, ctx.viewer.is_agent, {'id': row.id, 'title': title, 'url': url}


async def close_duplicate_tabs(db, workspace, url: str, token) -> list:
    """Close agents' browser tabs on the previewed site: the preview replaces
    them, and each one holds one of the workspace's few awake tabs."""
    from app.routers.browser import close_tab_now
    origin = origin_of(url)
    tabs = db.execute(select(BrowserTab).where(BrowserTab.workspace_id == str(workspace.id),
        BrowserTab.status == 'active', BrowserTab.created_by.like('openagents:%'))).scalars().all()
    closed = []
    for tab in tabs:
        if origin_of(tab.url) != origin:
            continue
        try:
            if await close_tab_now(db, workspace, tab.id, token) is not None:
                closed.append(tab.id)
        except Exception as exc:  # the preview is already saved; a stuck tab is swept later
            logger.warning('Could not close browser tab %s duplicating a live preview: %s', tab.id, exc)
    return closed


async def publish_and_tidy(body, preview_id, db, token, authorization):
    # publish emits its event with asyncio.run, which needs a thread without a loop.
    result = await run_in_threadpool(publish, body, preview_id, db, token, authorization)
    if not isinstance(result, tuple):
        return result
    workspace, by_agent, data = result
    # An agent's preview replaces its tabs on that site; a page a person opens
    # in the panel leaves agents' tabs alone.
    data['closed_browser_tabs'] = await close_duplicate_tabs(db, workspace, data['url'], token) if by_agent else []
    return success_response(data)


@router.post('/live-previews')
async def create_live_preview(body: PublishLivePreview, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return await publish_and_tidy(body, None, db, x_workspace_token, authorization)


@router.put('/live-previews/{preview_id}')
async def update_live_preview(preview_id: str, body: PublishLivePreview, db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    return await publish_and_tidy(body, preview_id, db, x_workspace_token, authorization)


@router.get('/live-previews/{preview_id}')
def get_live_preview(preview_id: str, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    ctx, error = _load(db, network, x_workspace_token, authorization)
    if error: return error
    row = readable(db, ctx, preview_id)
    return success_response({'id': row.id, **read_preview(row),
        'can_update': allowed(db, ctx.viewer, resource_for_file(row), 'act', workspace_id=ctx.wid)})


def frame_blocked(headers) -> bool:
    """True when the page refuses to be shown inside another site."""
    xfo = (headers.get('x-frame-options') or '').strip().lower()
    if xfo in ('deny', 'sameorigin'):
        return True
    for directive in (headers.get('content-security-policy') or '').split(';'):
        name, _, value = directive.strip().partition(' ')
        if name.lower() == 'frame-ancestors':
            sources = value.split()
            return '*' not in sources and 'https:' not in sources
    return False


async def probe(url: str) -> dict:
    """Is the server answering, and will it render in a frame?"""
    if (urlsplit(url).hostname or '').lower() in LOOPBACK:
        return {'state': 'local', 'status_code': None, 'embeddable': None}
    try:
        result = await safe_fetch(url, max_bytes=16384, timeout=8.0, truncate=True,
                                  headers={'Accept': 'text/html,*/*'})
    except UnsafeURLError as exc:
        # A private address is reachable only from its own network: we cannot
        # tell, so do not claim it is down.
        if exc.code in ('BLOCKED_PRIVATE_ADDRESS', 'BLOCKED_PORT'):
            return {'state': 'unknown', 'status_code': None, 'embeddable': None}
        return {'state': 'down', 'status_code': None, 'embeddable': None}
    except (httpx.HTTPError, OSError):
        return {'state': 'down', 'status_code': None, 'embeddable': None}
    code = result.status_code
    return {'state': 'down' if code in DOWN_STATUSES else 'up', 'status_code': code,
            'embeddable': not frame_blocked(result.headers)}


@router.get('/live-previews/{preview_id}/status')
async def live_preview_status(preview_id: str, network: str = Query(...), db: Session = Depends(get_db), x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    ctx, error = _load(db, network, x_workspace_token, authorization)
    if error: return error
    url = read_preview(readable(db, ctx, preview_id))['url']
    db.close()
    return success_response({'url': url, **(await probe(url))})
