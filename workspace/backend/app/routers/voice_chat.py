"""Talking with Yumi by voice: the routes behind the full-screen voice view (optional integration).

    GET  /v1/voice/chat/config   is it set up here; the voices on offer
    GET  /v1/voice/chat/state    the person's threads as Yumi sees them (for the cards on screen)
    POST /v1/voice/chat/hear     speech -> text; called as soon as the person pauses
    POST /v1/voice/chat/live     one turn, streamed: {"said"} -> {"delta"}... -> {"actions","say"}
    POST /v1/voice/chat/speak    text -> the voice, streamed as 16-bit mono PCM
    POST /v1/voice/chat/act      carries out what Yumi decided once its wait is over: post, start a thread, stop

Off unless the speech server, the model and the voice server are configured (see services/voice_chat.py). Yumi reads
and writes threads through the workspace's own API with the caller's credentials, so she can see and do exactly what
the person talking to her can. Keys for the three servers stay on this side.
"""
import asyncio
import json
import logging
import time
from typing import Optional

import httpx
from fastapi import APIRouter, File, Form, Header, UploadFile
from fastapi.responses import StreamingResponse

from app.database import SessionLocal
from app.response import ResponseCode, json_response, success_response
from app.routers.voice import MAX_AUDIO_BYTES, _caller, _too_many
from app.services import voice_chat as vc

router = APIRouter(prefix="/v1/voice/chat", tags=["Voice"])
logger = logging.getLogger(__name__)

MAX_THREADS = 14            # the most recently active threads have their messages read before each answer
MAX_KNOWN = 300             # every other thread is known to Yumi by title, agents and state (most recent first)
MAX_NAMED = 3               # older threads the person names in a sentence get their messages read for that answer
MESSAGES_PER_THREAD = 12
STATE_SECONDS = 8           # the same person's threads are not read again within this time; the open card asks every 5 s,
                            # so a spoken turn finds them already read instead of waiting for the read
_http = httpx.AsyncClient(timeout=httpx.Timeout(40, connect=8),
                          limits=httpx.Limits(max_keepalive_connections=10, keepalive_expiry=90))
_states: dict = {}          # caller -> (read at, state)
# A streamed answer must reach the browser piece by piece. Compression holds pieces back until it has enough to pack
# (this app's own gzip layer kept a whole reply until it was complete), so these responses are marked as not to be
# compressed or buffered on the way.
STREAMED = {"Content-Encoding": "identity", "X-Accel-Buffering": "no", "Cache-Control": "no-cache, no-transform"}


def _who(network, token, authorization):
    """→ ({"key", "wid", "email", "headers"}, None) or (None, error response). The database session is given back at
    once: a turn is streamed for seconds and must not hold a connection."""
    db = SessionLocal()
    try:
        from app.routers.sharing import _load
        key, err = _caller(db, network, token, authorization)
        if err:
            return None, err
        ctx, _ = _load(db, network, token, authorization)
        headers = {}
        if token:
            headers["X-Workspace-Token"] = token
        if authorization:
            headers["Authorization"] = authorization
        return {"key": key, "wid": ctx.wid, "email": ctx.viewer.email, "headers": headers}, None
    finally:
        db.close()


def _on(who) -> bool:
    """Set up on this server, and switched on for this person."""
    return vc.enabled() and vc.allowed(who["email"])


def _off():
    return json_response(ResponseCode.NOT_FOUND, "Talking with Yumi is not set up on this server")


async def _inner(who, method, path, *, params=None, body=None):
    """The workspace's own API, in-process, as the caller. → (data, None) or (None, message)."""
    from app.main import app
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://voice.internal", timeout=30) as client:
            resp = await client.request(method, path, params=params, json=body, headers=who["headers"])
        data = resp.json()
    except Exception as exc:                     # never let a thread read break a spoken turn
        return None, f"internal request failed: {exc}"[:200]
    if resp.status_code != 200 or data.get("code") not in (0, 200):
        return None, str(data.get("message") or resp.status_code)
    return data.get("data"), None


async def _thread_log(who, name):
    from app.services.cloud_agent import speaker_label
    data, _ = await _inner(who, "GET", "/v1/events", params={
        "network": who["wid"], "channel": name, "type": "workspace.message.posted", "sort": "desc",
        "limit": MESSAGES_PER_THREAD * 2})
    events = data if isinstance(data, list) else (data or {}).get("events") or []
    log = []
    for e in events:
        payload = e.get("payload") or {}
        text = (payload.get("content") or "").strip()
        if payload.get("message_type", "chat") != "chat" or not text:
            continue
        source = e.get("source") or ""
        human = source.startswith("human:")
        mine = human and (not who["email"] or source == f"human:{who['email']}")
        log.append({"who": "you" if mine else speaker_label(source, payload), "text": text[:500], "human": human, "at": e.get("timestamp")})
        if len(log) >= MESSAGES_PER_THREAD:
            break
    log.reverse()
    return log


_logs: dict = {}            # (caller, thread) -> (the thread's last_event_at when read, its latest messages)
_reading: set = set()       # callers whose older threads are being read in the background
_read_slots = asyncio.Semaphore(6)


def _thread(i, name, c, log, full, busy, now):
    agents = [p for p in (c.get("participants") or []) if p != "__no_response__"]
    at = (log[-1]["at"] if log else None) or c.get("last_event_at") or None
    return {
        "n": i + 1, "id": name, "title": c.get("title") or name, "agents": agents,
        # "unread" = its messages have not been read yet (a large workspace is read in the background)
        "status": "working" if name in busy else "unread" if log is None else vc.thread_status(log, at, now),
        "last": log[-1]["text"][:160] if log else "",
        "at": at,
        "log": log,
        "full": full,           # its messages are given to Yumi in full; the others only as a line each
    }


async def _read_rest(who, todo):
    """Read the older threads' latest messages into the cache, a few at a time."""
    async def one(at, name):
        async with _read_slots:
            _logs[(who["key"], name)] = (at, await _thread_log(who, name))
    try:
        await asyncio.gather(*(one(at, name) for at, name in todo))
    except Exception:                           # the next look at the threads tries again
        logger.debug("voice chat: reading older threads failed", exc_info=True)
    finally:
        _reading.discard(who["key"])
        _states.pop(who["key"], None)


async def _state(who, fresh=False):
    """The person's threads, newest activity first, each with its latest messages. A thread is read again only when
    something happened in it. The most recent ones are read at once; in a large workspace the rest follow in the
    background, and until then such a thread is listed as "unread"."""
    kept = _states.get(who["key"])
    if kept and time.monotonic() - kept[0] < (2 if fresh else STATE_SECONDS):
        return kept[1]
    data, err = await _inner(who, "GET", "/v1/discover", params={"network": who["wid"]})
    if err:
        return {"threads": [], "agents": [], "error": err}
    channels = []
    for c in (data or {}).get("channels") or []:
        name = (c.get("address") or "").removeprefix("channel/")
        if not name or name.startswith("routines:") or (c.get("status") or "active") != "active":
            continue
        channels.append((c.get("last_event_at") or c.get("created_at") or 0, name, c))
    channels.sort(key=lambda x: -x[0])
    channels = channels[:MAX_KNOWN]
    # A run in progress, as the agents report it: the signal behind the thread list's own "working" mark.
    busy = set()
    for a in (data or {}).get("agents") or []:
        if (a.get("status") or "online") != "offline":
            busy.update(a.get("busy_channels") or [])
    key = who["key"]
    stale = [(at, name) for at, name, _c in channels if (_logs.get((key, name)) or (None,))[0] != at]
    recent = {name for _at, name, _c in channels[:MAX_THREADS]}
    now_names = [(at, name) for at, name in stale if name in recent]
    for (at, name), log in zip(now_names, await asyncio.gather(*(_thread_log(who, name) for _at, name in now_names))):
        _logs[(key, name)] = (at, log)
    later = [(at, name) for at, name in stale if name not in recent]
    if later and key not in _reading:
        _reading.add(key)
        asyncio.create_task(_read_rest(who, later))
    known = {name for _at, name, _c in channels}
    for k in [k for k in _logs if k[0] == key and k[1] not in known]:
        del _logs[k]
    now = int(time.time() * 1000)
    threads = [_thread(i, name, c, (_logs.get((key, name)) or (None, None))[1], name in recent, busy, now)
               for i, (_at, name, c) in enumerate(channels)]
    agents = [(a.get("address") or "").removeprefix("openagents:") for a in (data or {}).get("agents") or []]
    state = {"threads": threads, "agents": [a for a in agents if a and a != "yumi"], "busy": sorted(busy)}
    _states[key] = (time.monotonic(), state)
    if len(_states) > 400:                      # people who closed the card long ago
        for old in sorted(_states, key=lambda k: _states[k][0])[:100]:
            _states.pop(old, None)
            for k in [k for k in _logs if k[0] == old]:
                del _logs[k]
    return state


async def _with_named(who, state, texts, also=()):
    """A copy of the state in which the older threads this turn is about are given in full too: the one on screen,
    the one a waiting message goes to, the ones the person names (vc.named_threads) and the ones that are about what
    was just said (vc.about_threads)."""
    brief = [t for t in state["threads"] if not t["full"]]
    if not brief:
        return state
    want = [t for t in brief if t["id"] in also]
    for t in vc.named_threads(state["threads"], " ".join(x for x in texts if x), limit=MAX_NAMED + 2):
        if not t["full"] and t not in want and len(want) < MAX_NAMED + len(also):
            want.append(t)
    # ... and the ones whose messages are about what the person just said, when no title says it
    for t in vc.about_threads(state["threads"], texts[0] if texts else "", limit=2):
        if not t["full"] and t not in want:
            want.append(t)
    if not want:
        return state
    unread = [t for t in want if t["log"] is None]
    logs = dict(zip((t["id"] for t in unread), await asyncio.gather(*(_thread_log(who, t["id"]) for t in unread))))
    now, busy, filled = int(time.time() * 1000), set(state.get("busy") or []), {}
    for t in want:
        log = t["log"] if t["log"] is not None else logs[t["id"]]
        at = (log[-1]["at"] if log else None) or t.get("at")
        filled[t["id"]] = {**t, "log": log, "full": True, "at": at, "last": log[-1]["text"][:160] if log else "",
                           "status": vc.thread_status(log, at, now, busy=t["id"] in busy)}
    return {**state, "threads": [filled.get(t["id"], t) for t in state["threads"]]}


@router.get("/config")
def chat_config(network: str, x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    who, err = _who(network, x_workspace_token, authorization)
    if err:
        return err
    on = _on(who)
    return success_response({"enabled": on, "voices": list(vc.voices()) if on else [], "languages": ["en", "zh"],
                             "rate": vc.tts_rate()})


@router.get("/state")
async def chat_state(network: str, x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    who, err = _who(network, x_workspace_token, authorization)
    if err:
        return err
    if not _on(who):
        return _off()
    state = await _state(who, fresh=True)
    # The card needs the threads' names and state, not their messages.
    return success_response({"threads": [{k: v for k, v in t.items() if k not in ("log", "full")} for t in state["threads"]],
                             "agents": state["agents"]})


async def _hear(who, file: UploadFile, state: dict):
    """→ (text, None) or (None, error response)."""
    audio = await file.read(MAX_AUDIO_BYTES + 1)
    if not audio or len(audio) > MAX_AUDIO_BYTES:
        return None, json_response(ResponseCode.BAD_REQUEST, "audio is empty or too long")
    if _too_many(who["key"]):
        return None, json_response(ResponseCode.TOO_MANY_REQUESTS, "Too many voice requests; wait a moment")
    # Names on screen help the recogniser with thread titles and agent names.
    names = state["agents"] + [t["title"] for t in state["threads"]]
    key = vc.env("VOICE_API_KEY")
    upload = (file.filename or "speech.ogg", audio, file.content_type or "audio/ogg")
    small = await asyncio.to_thread(vc.to_opus, audio)
    if small:
        upload = ("speech.ogg", small, "audio/ogg")
    try:
        r = await _http.post(vc.speech_url() + "/transcribe", headers={"Authorization": f"Bearer {key}"} if key else {},
                             files={"file": upload},
                             data={"names": ",".join(names)[:4000]})
    except httpx.HTTPError:
        return None, json_response(ResponseCode.INTERNAL_ERROR, "The speech server did not answer")
    if r.status_code != 200:
        return None, json_response(ResponseCode.INTERNAL_ERROR, f"The speech server answered {r.status_code}")
    return (r.json().get("text") or "").strip(), None


@router.post("/hear")
async def chat_hear(file: UploadFile = File(...), network: str = Form(...),
                    x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    who, err = _who(network, x_workspace_token, authorization)
    if err:
        return err
    if not _on(who):
        return _off()
    t0 = time.monotonic()
    text, err = await _hear(who, file, await _state(who))
    if err:
        return err
    return success_response({"text": text, "ms": round((time.monotonic() - t0) * 1000)})


@router.post("/live")
async def chat_live(network: str = Form(...), screen: str = Form("{}"), history: str = Form("[]"), text: str = Form(""),
                    before: str = Form(""), cut: str = Form(""), lang: str = Form("en"), file: UploadFile = File(None),
                    x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """One turn of the conversation, one JSON event per line. `screen` is what only the page knows: the thread on
    screen and what is waiting to be sent. The threads themselves are read here, not taken from the page."""
    who, err = _who(network, x_workspace_token, authorization)
    if err:
        return err
    if not _on(who):
        return _off()
    try:
        seen = json.loads(screen)
        past = json.loads(history)
        if not isinstance(seen, dict) or not isinstance(past, list):
            raise ValueError
    except ValueError:
        return json_response(ResponseCode.BAD_REQUEST, "screen must be a JSON object and history a JSON list")
    await _state(who)
    for _ in range(20):                          # the card was only just opened: give the first read of a large
        if who["key"] not in _reading:           # workspace up to two seconds, so the answer covers every thread
            break
        await asyncio.sleep(0.1)
    state = dict(await _state(who))
    state["focus"], state["pending"] = seen.get("focus"), seen.get("pending")
    on_screen = [x for x in (state["focus"], (state["pending"] or {}).get("target") if isinstance(state["pending"], dict) else None) if x]
    ms = {}
    said = text.strip()[:2000]
    if file is not None and not said:
        t0 = time.monotonic()
        said, err = await _hear(who, file, state)
        if err:
            return err
        ms["hear"] = round((time.monotonic() - t0) * 1000)
        if before.strip():                       # the person paused and went on: both parts are one sentence
            said = (before.strip() + " " + said).strip()
    elif _too_many(who["key"]):
        return json_response(ResponseCode.TOO_MANY_REQUESTS, "Too many voice requests; wait a moment")

    # Older threads this turn is about are read now: the one on screen, and the ones named in this sentence or the last
    # (her own last answer counts: "that's the OA JAM mkt thread" names it for the follow-up question)
    earlier = [str(h.get("content") or "") for h in past[-2:] if isinstance(h, dict)]
    state = await _with_named(who, state, [said] + earlier, also=on_screen)
    messages = [{"role": "system", "content": vc.system_prompt(state, "zh" if lang == "zh" else "en", cut)}]
    for h in past[-16:]:
        if isinstance(h, dict) and h.get("role") in ("user", "assistant") and h.get("content"):
            messages.append({"role": h["role"], "content": str(h["content"])[:1200]})
    messages.append({"role": "user", "content": said})
    extra = vc.model_extra()
    body = {"model": vc.env("VOICE_CHAT_MODEL") or "auto", "temperature": 0.3, "max_tokens": 500, "messages": messages,
            "stream": True, **extra}
    key = vc.model_key()

    async def one(q, tag):
        """One streamed request; puts (tag, text piece) and finally (tag, None) on the queue."""
        try:
            async with _http.stream("POST", vc.model_url() + "/chat/completions",
                                    headers={"Authorization": f"Bearer {key}"} if key else {}, json=body) as r:
                if r.status_code != 200:
                    await r.aread()
                    raise RuntimeError(f"model answered {r.status_code}")
                async for line in r.aiter_lines():
                    if not line.startswith("data: ") or line.endswith("[DONE]"):
                        continue
                    piece = (json.loads(line[6:]).get("choices") or [{}])[0].get("delta", {}).get("content")
                    if piece:
                        await q.put((tag, piece))
            await q.put((tag, None))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("voice chat: the model request failed: %r", exc)
            await q.put((tag, exc))

    async def events():
        ev = lambda d: json.dumps(d, ensure_ascii=False) + "\n"   # noqa: E731
        yield ev({"said": said, "ms": ms})
        if not said:
            yield ev({"actions": [], "say": "", "ms": ms})
            return
        t0 = time.monotonic()
        q = asyncio.Queue()
        tasks = {0: asyncio.create_task(one(q, 0))}
        winner, full, sent, dead = None, "", 0, 0
        try:
            while True:
                # A provider is now and then seconds late. Until one request has produced text, a late one gets a rival
                # (after 2.5 s, then once more); the first to speak wins.
                wait = 2.5 if winner is None and len(tasks) < 3 else 25
                try:
                    tag, item = await asyncio.wait_for(q.get(), wait)
                except asyncio.TimeoutError:
                    if winner is None and len(tasks) < 3:
                        tasks[len(tasks)] = asyncio.create_task(one(q, len(tasks)))
                        continue
                    break
                if winner is None:
                    if isinstance(item, Exception) or item is None:
                        dead += 1
                        if dead >= len(tasks):
                            if len(tasks) < 3:
                                tasks[len(tasks)] = asyncio.create_task(one(q, len(tasks)))
                                continue
                            break
                        continue
                    winner = tag
                    ms["first"] = round((time.monotonic() - t0) * 1000)
                    for k, t in tasks.items():
                        if k != winner:
                            t.cancel()
                if tag != winner:
                    continue
                if item is None or isinstance(item, Exception):
                    break
                full += item
                # Speak everything before the marker; hold back a tail that might be the start of "@@".
                mark = full.find("@@")
                upto = mark if mark >= 0 else len(full) - (2 if full.endswith("\n@") else 1 if full.endswith(("\n", "@")) else 0)
                if upto > sent:
                    yield ev({"delta": full[sent:upto]})
                    sent = upto
        finally:
            for t in tasks.values():
                t.cancel()
        ms["think"] = round((time.monotonic() - t0) * 1000)
        if full.find("@@") < 0 and len(full) > sent:
            yield ev({"delta": full[sent:]})
        say, acts = vc.read_reply(state, full, said)
        if not full:
            yield ev({"error": "The model did not answer in time"})
        yield ev({"actions": acts, "say": say, "raw": full.strip(), "ms": ms})

    return StreamingResponse(events(), media_type="application/x-ndjson",
                             headers=STREAMED)


GUARD_SEEDS = (3, 1)                      # the two takes that opened calmly most often when measured on the two voices
GUARD_SECONDS, GUARD_RATIO = 0.35, 1.55   # how much of a take is heard before deciding; how far above usual counts as high
_usual: dict = {}                         # voice on the server -> its usual pitch in Hz, None while unknown
_PLAIN = {False: "The billing fix is ready to merge, and the load test is scheduled for this afternoon, so I will keep an eye on it for you.",
          True: "账单修复已经做完了，压测安排在今天下午，我会帮你盯着，有结果马上告诉你。"}


async def _usual_pitch(voice: str, zh: bool):
    """The usual pitch of a voice: the median over one long, plain sentence (long sentences come out even). Measured in
    the background the first time a voice speaks; until then, and without numpy, pieces are played as they come."""
    if vc.np is None:
        return None
    if voice not in _usual:
        _usual[voice] = None

        async def measure():
            try:
                r = await _http.post(vc.tts_url() + "/v1/audio/speech", headers=vc.tts_headers(), json={
                    "input": _PLAIN[zh], "voice": voice, "language": "Chinese" if zh else "English", "response_format": "pcm"})
                hz, voiced = vc.pitch(r.content, vc.tts_rate())
                if r.status_code == 200 and voiced:
                    _usual[voice] = hz
                else:
                    _usual.pop(voice, None)
            except Exception:
                _usual.pop(voice, None)
        asyncio.create_task(measure())
    return _usual[voice]


@router.post("/speak")
async def chat_speak(payload: dict, x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """Text to speech, streamed as raw 16-bit mono PCM (rate in /config) while it is being generated."""
    who, err = _who(str(payload.get("network") or ""), x_workspace_token, authorization)
    if err:
        return err
    if not _on(who):
        return _off()
    text = str(payload.get("text") or "").strip()[:600]
    if not text:
        return json_response(ResponseCode.BAD_REQUEST, "no text")
    known = vc.voices()
    voice = known.get(str(payload.get("voice") or "")) or next(iter(known.values()), None)
    if voice is None:
        return _off()
    # An exclamation mark makes the voice model jump in pitch; Yumi speaks evenly.
    text = text.replace("!", ".").replace("！", "。")
    # The person's chosen language picks the voice; a sentence with Chinese in it is still read by the Chinese voice,
    # since an English voice reads Chinese with an accent.
    zh = payload.get("lang") == "zh" or vc.is_chinese(text)
    body = {"input": text, "voice": voice["zh" if zh else "en"], "language": "Chinese" if zh else "English",
            "stream": True, "stream_format": "audio", "response_format": "pcm"}

    real = body["voice"]
    usual = await _usual_pitch(real, zh)
    # Short pieces are the ones the voice model says in a high, excited voice now and then.
    guard = usual is not None and len(text) <= (20 if zh else 60)
    rate = vc.tts_rate()

    async def take(seed, q):
        """One take from the voice server, chunk by chunk into q; None when it ends."""
        try:
            async with _http.stream("POST", vc.tts_url() + "/v1/audio/speech", headers=vc.tts_headers(),
                                    json={**body, **({"seed": seed} if seed else {})}) as r:
                if r.status_code == 200:
                    async for chunk in r.aiter_bytes():
                        if chunk:
                            await q.put(chunk)
                else:
                    await r.aread()
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        await q.put(None)

    async def head(q, got, secs=GUARD_SECONDS):
        """Collect the opening of a take. → True when the take has ended."""
        while sum(map(len, got)) < int(secs * rate) * 2:
            c = await q.get()
            if c is None:
                return True
            got.append(c)
        return False

    async def source():
        if not guard:
            q = asyncio.Queue()
            t = asyncio.create_task(take(None, q))
            try:
                while (c := await q.get()) is not None:
                    yield c
            finally:
                t.cancel()
            return
        # Two takes are started together. The first is played unless it opens well above the voice's usual pitch (or
        # with no clear voice) and the second opens lower.
        qa, qb = asyncio.Queue(), asyncio.Queue()
        ta, tb = asyncio.create_task(take(GUARD_SEEDS[0], qa)), asyncio.create_task(take(GUARD_SEEDS[1], qb))
        try:
            ga, gb = [], []
            ended = await head(qa, ga)
            pa, va = vc.pitch(b"".join(ga), rate)
            if not va and not ended:              # the take opens with a moment of silence: listen a little further
                ended = await head(qa, ga, GUARD_SECONDS * 2)
                pa, va = vc.pitch(b"".join(ga), rate)
            q, got = qa, ga
            if not va or pa > usual * GUARD_RATIO:
                ended_b = await head(qb, gb)
                pb, vb = vc.pitch(b"".join(gb), rate)
                if vb and (not va or pb < pa):
                    q, got, ended = qb, gb, ended_b
            (tb if q is qa else ta).cancel()
            for c in got:
                yield c
            while not ended:
                c = await q.get()
                if c is None:
                    break
                yield c
        finally:
            ta.cancel()
            tb.cancel()

    async def pcm():
        st = vc.stretcher()
        async for chunk in source():
            if st:
                chunk = st.feed(chunk)
            if chunk:
                yield chunk
        if st:
            tail = st.flush()
            if tail:
                yield tail

    return StreamingResponse(pcm(), media_type="application/octet-stream",
                             headers=STREAMED)


@router.post("/act")
async def chat_act(payload: dict, x_workspace_token: Optional[str] = Header(None), authorization: Optional[str] = Header(None)):
    """What Yumi decided, carried out when its wait on screen is over: a message into a thread, a new thread with its
    first message, or a stop. Sent as the person, through the same route the web app uses, so the thread's own rules apply."""
    who, err = _who(str(payload.get("network") or ""), x_workspace_token, authorization)
    if err:
        return err
    if not _on(who):
        return _off()
    source = f"human:{who['email']}" if who["email"] else "human:user"
    kind, text = payload.get("kind"), str(payload.get("text") or "").strip()[:8000]

    async def post(channel, content, mention=None):
        if mention and f"@{mention}" not in content:
            content = f"@{mention} {content}"
        return await _inner(who, "POST", "/v1/events", body={
            "type": "workspace.message.posted", "source": source, "target": f"channel/{channel}",
            "payload": {"content": content, "message_type": "chat"}, "metadata": {"sent_via": "yumi-voice"},
            "network": who["wid"]})

    _states.pop(who["key"], None)
    if kind == "post":
        channel = str(payload.get("target") or "")
        if not channel or not text:
            return json_response(ResponseCode.BAD_REQUEST, "target and text are required")
        _, err = await post(channel, text)
        return json_response(ResponseCode.BAD_REQUEST, err) if err else success_response({"channel": channel})
    if kind == "start":
        agents = [a for a in (payload.get("agents") or []) if isinstance(a, str) and a][:5]
        if not agents or not text:
            return json_response(ResponseCode.BAD_REQUEST, "agents and text are required")
        made, err = await _inner(who, "POST", "/v1/events", body={
            "type": "network.channel.create", "source": source, "target": "core",
            "payload": {"title": str(payload.get("title") or "").strip()[:80] or text[:40], "participants": agents},
            "metadata": {}, "network": who["wid"]})
        channel = ((made or {}).get("metadata") or {}).get("channel_name")
        if err or not channel:
            return json_response(ResponseCode.BAD_REQUEST, err or "The thread could not be created")
        _, err = await post(channel, text, mention=agents[0])
        return json_response(ResponseCode.BAD_REQUEST, err) if err else success_response({"channel": channel})
    if kind == "stop":
        channel = str(payload.get("target") or "")
        state = await _state(who)
        thread = next((t for t in state["threads"] if t["id"] == channel), None)
        if thread is None:
            return json_response(ResponseCode.NOT_FOUND, "Thread not found")
        for agent in thread["agents"]:
            await _inner(who, "POST", "/v1/events", body={
                "type": "workspace.agent.control", "source": source, "target": f"openagents:{agent}",
                "payload": {"action": "stop", "channel": channel}, "visibility": "direct", "network": who["wid"]})
        return success_response({"channel": channel, "agents": thread["agents"]})
    return json_response(ResponseCode.BAD_REQUEST, "unknown kind")
