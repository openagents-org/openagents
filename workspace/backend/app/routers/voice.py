"""Voice commands for the monitor view (optional integration).

The browser records one spoken command and posts it here with a description of
what is on screen. This route forwards both to a speech server and returns the
transcript and one action for the browser to carry out. The speech server's key
stays on this side; the browser never sees it.

Off unless VOICE_API_URL is set. The speech server must offer
    POST <VOICE_API_URL>/command   multipart: file=<audio>, context=<JSON>
    -> {"transcript": "...", "action": {"action": "open_thread", "target": "<thread id>", ...}}
and is sent `Authorization: Bearer <VOICE_API_KEY>` when a key is set.

The audio is 16 kHz mono WAV. With VOICE_AUDIO=opus the browser sends Ogg Opus
instead where it can (a tenth of the size); set it only when the speech server
reads Ogg Opus. A long dictation arrives as several requests, one per piece,
while the person is still speaking. The speech server may add "language"
("English" or "Chinese") to its answer; it is passed on.
"""
import json
import os
import time
from collections import defaultdict, deque
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, File, Form, Header, UploadFile
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from app.database import get_db
from app.response import ResponseCode, json_response, success_response
from app.routers.sharing import _load

router = APIRouter(prefix="/v1/voice", tags=["Voice"])

MAX_AUDIO_BYTES = 12 * 1024 * 1024     # five minutes of dictation as 16 kHz WAV is 9.6 MB
UPSTREAM_TIMEOUT = 90                  # seconds; five minutes of speech took about 10 s to transcribe when measured
MAX_CONTEXT_BYTES = 64 * 1024
PER_MINUTE = 60                        # per caller
_recent: dict[str, deque] = defaultdict(deque)


def _unavailable(message: str) -> JSONResponse:
    return JSONResponse(status_code=503, content={"code": 503, "message": message, "data": None})


def _api_url() -> str:
    return os.environ.get("VOICE_API_URL", "").strip().rstrip("/")


def _too_many(key: str) -> bool:
    now = time.monotonic()
    calls = _recent[key]
    while calls and now - calls[0] > 60:
        calls.popleft()
    if len(calls) >= PER_MINUTE:
        return True
    calls.append(now)
    return False


def _caller(db, network, token, authorization):
    """→ (rate-limit key, None) or (None, error response). Anyone who may use the workspace, except anonymous visitors."""
    ctx, err = _load(db, network, token, authorization)
    if err:
        return None, err
    if not ctx.viewer.machine and not ctx.viewer.email:
        return None, json_response(ResponseCode.UNAUTHORIZED, "Sign in to use voice commands")
    return f"{ctx.wid}:{ctx.viewer.email or 'token'}", None


@router.get("/config")
def voice_config(network: str, db: Session = Depends(get_db),
                 x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    _, err = _caller(db, network, x_workspace_token, authorization)
    if err:
        return err
    audio = "opus" if os.environ.get("VOICE_AUDIO", "").strip().lower() == "opus" else "wav"
    return success_response({"enabled": bool(_api_url()), "audio": audio})


@router.post("/command")
async def voice_command(file: UploadFile = File(...), context: str = Form(...), network: str = Form(...),
                        db: Session = Depends(get_db),
                        x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    key, err = _caller(db, network, x_workspace_token, authorization)
    if err:
        return err
    base = _api_url()
    if not base:
        return json_response(ResponseCode.NOT_FOUND, "Voice commands are not set up on this server")
    if len(context.encode()) > MAX_CONTEXT_BYTES:
        return json_response(ResponseCode.BAD_REQUEST, "context is too large")
    try:
        if not isinstance(json.loads(context), dict):
            raise ValueError
    except ValueError:
        return json_response(ResponseCode.BAD_REQUEST, "context must be a JSON object")
    audio = await file.read(MAX_AUDIO_BYTES + 1)
    if not audio:
        return json_response(ResponseCode.BAD_REQUEST, "audio is empty")
    if len(audio) > MAX_AUDIO_BYTES:
        return json_response(ResponseCode.BAD_REQUEST, "audio is too long")
    if _too_many(key):
        return json_response(ResponseCode.TOO_MANY_REQUESTS, "Too many voice commands; wait a moment")

    api_key = os.environ.get("VOICE_API_KEY", "").strip()
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    try:
        async with httpx.AsyncClient(timeout=UPSTREAM_TIMEOUT) as client:
            upstream = await client.post(
                f"{base}/command", headers=headers,
                files={"file": (file.filename or "command.wav", audio, file.content_type or "audio/wav")},
                data={"context": context},
            )
    except httpx.HTTPError:
        return _unavailable("The speech server did not answer")
    if upstream.status_code != 200:
        return _unavailable(f"The speech server answered {upstream.status_code}")
    try:
        result = upstream.json()
        action = result["action"]
        if not isinstance(action, dict) or not isinstance(action.get("action"), str):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        return _unavailable("The speech server's answer could not be read")
    return success_response({
        "transcript": str(result.get("transcript") or ""),
        "language": result.get("language") if isinstance(result.get("language"), str) else None,
        "action": action,
        "ms": result.get("ms") if isinstance(result.get("ms"), dict) else None,
    })
