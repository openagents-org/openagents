"""Talking with Yumi by voice (optional integration).

A cascade: the browser hears the person (open microphone, no button per sentence), a speech server turns the audio
into text, a large model answers as Yumi and chooses actions in the person's threads, and a voice server speaks the
answer. This module holds the parts that do not depend on the web framework: what Yumi is told, how her answer is
read, the checks on her actions, and the audio helpers.

Settings (all optional; the feature is off unless a speech server, a model and a voice server are set):
    VOICE_API_URL            speech server; POST <url>/transcribe  multipart file=<audio>, names=<comma list> -> {"text"}
    VOICE_CHAT_MODEL_URL     OpenAI-style chat completions base URL for Yumi's answers; when unset, the gateway the
                             built-in Yumi uses (YUMI_BASE_URL with YUMI_API_KEY)
    VOICE_CHAT_EMAILS        the switch: "ann@example.com, @example.org" limits voice chat to those people; unset = everyone
    VOICE_CHAT_TTS_URL       voice server; POST <url>/v1/audio/speech {"input","voice","language","stream":true,
                             "response_format":"pcm"} -> 16-bit mono PCM
    VOICE_API_KEY, VOICE_CHAT_MODEL_KEY, VOICE_CHAT_TTS_KEY   bearer keys for the three servers above
    VOICE_CHAT_MODEL         model name (default "auto")
    VOICE_CHAT_MODEL_EXTRA   JSON merged into the request, e.g. how this provider switches thinking off
    VOICE_CHAT_VOICES        "aria=aria-trim:qing,ethan=ethan-trim:ming": name shown = voice for English : voice for Chinese
    VOICE_CHAT_TTS_RATE      sample rate of the voice server's PCM (default 48000)
    VOICE_CHAT_SPEED         speaking speed, 1.0 = as the model speaks (the default); up to 1.6 speeds it up (needs numpy)
"""
import json
import os
import re
from typing import Optional

try:                                    # only the speed-up needs it; without numpy Yumi speaks at the model's pace
    import numpy as np
except ImportError:                     # pragma: no cover
    np = None


def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _yumi_gateway() -> tuple:
    """The model gateway the built-in Yumi already answers through (server-held key), or ("", "")."""
    from app.config import config
    if config.YUMI_API_KEY and config.YUMI_BASE_URL:
        return config.YUMI_BASE_URL.rstrip("/"), config.YUMI_API_KEY
    return "", ""


def model_url() -> str:
    """Where Yumi's answers come from: VOICE_CHAT_MODEL_URL, else the gateway the built-in Yumi uses."""
    return env("VOICE_CHAT_MODEL_URL").rstrip("/") or _yumi_gateway()[0]


def model_key() -> str:
    """The key for model_url(). Yumi's own key is only ever sent to Yumi's own gateway."""
    if env("VOICE_CHAT_MODEL_URL"):
        return env("VOICE_CHAT_MODEL_KEY")
    return env("VOICE_CHAT_MODEL_KEY") or _yumi_gateway()[1]


def model_extra() -> dict:
    """Extra fields for the model request: VOICE_CHAT_MODEL_EXTRA, else (on Yumi's gateway) the same request to skip
    hidden thinking that the built-in Yumi makes, since thinking delays her first words."""
    raw = env("VOICE_CHAT_MODEL_EXTRA")
    if raw:
        try:
            extra = json.loads(raw)
            return extra if isinstance(extra, dict) else {}
        except ValueError:
            return {}
    from app.config import config
    if not env("VOICE_CHAT_MODEL_URL") and config.YUMI_THINKING == "off":
        return {"enable_thinking": False}
    return {}


def allowed(email: Optional[str]) -> bool:
    """The switch. With VOICE_CHAT_EMAILS set ("ann@example.com, @example.org"), only those people (or anyone at a
    listed domain) get voice chat; unset, everyone on a server that has it set up does."""
    listed = [x.strip().lower() for x in env("VOICE_CHAT_EMAILS").split(",") if x.strip()]
    if not listed:
        return True
    email = (email or "").strip().lower()
    return bool(email) and any(email == x or (x.startswith("@") and email.endswith(x)) for x in listed)


def tts_url() -> str:
    return env("VOICE_CHAT_TTS_URL").rstrip("/")


def tts_headers() -> dict:
    key = env("VOICE_CHAT_TTS_KEY")
    return {"Authorization": f"Bearer {key}"} if key else {}


def speech_url() -> str:
    return env("VOICE_API_URL").rstrip("/")


def enabled() -> bool:
    return bool(model_url() and tts_url() and speech_url())


def tts_rate() -> int:
    try:
        return int(env("VOICE_CHAT_TTS_RATE") or 48000)
    except ValueError:
        return 48000


def speed() -> float:
    try:
        return min(1.6, max(1.0, float(env("VOICE_CHAT_SPEED") or 1.0)))
    except ValueError:
        return 1.0


def voices() -> dict:
    """name shown to the person -> {"en": voice on the server, "zh": voice on the server}."""
    out = {}
    for part in env("VOICE_CHAT_VOICES").split(","):
        if "=" not in part:
            continue
        name, real = part.split("=", 1)
        en, _, zh = real.partition(":")
        if name.strip() and en.strip():
            out[name.strip()] = {"en": en.strip(), "zh": (zh or en).strip()}
    return out


def is_chinese(text: str) -> bool:
    return any("一" <= c <= "鿿" for c in text or "")


SYSTEM = """You are Yumi. The person is TALKING with you by voice, hands-free, and you manage their team of AI agents for them. \
They never have to open a page: you tell them what is going on and you act in their threads.

Be a smart, warm, quick colleague in a conversation, not a command parser. Their speech comes from a speech recogniser: expect \
stutters, fillers, repeated words and misheard names. Work out what they mean from the whole conversation \
and from the workspace below. If they ask about "progress" or "the development", look at the threads and tell them what matters, \
with the actual content (what an agent found, what it is asking), not just thread names and counts. If it is truly unclear which \
thread they mean, ask one short question instead of guessing. But when the request is clear enough to act on, act: do not ask for \
details an agent can work out by itself.

What you say is spoken aloud: one to three short sentences, plain words, no lists, no markdown, no thread numbers. Keep an even, \
calm tone: no exclamation marks, and never a one- or two-word sentence on its own such as "Sure.", "Got it." or "Sent." - say a \
short full sentence instead ("It's sent now.", "好的，已经发了。"). Do not repeat their words back. If what they said is only a filler, a \
half sentence, words that make no sense (the recogniser misheard a noise or another voice), or clearly not meant for you, \
say "" and do nothing: do not tell them it was not for you, and do not ask them to repeat a noise.
Never give the same answer twice in a row. If they ask again in other words, or refer to "the thread" or "that one" and you \
cannot tell which, your last answer missed: ask which thread they mean, naming two or three likely ones.
"Send it", "cancel it" or "change it" refer to the message under PENDING. When PENDING is none, do not make up a message to send: \
ask what they want to send, or to whom.
A message you post waits on screen first, so say that you are sending it, never that it has been sent (only after send_now it is sent).

You can act on the screen and in the threads. Actions:
- {"a":"show","t":N}                      open thread N on the screen (do this whenever you talk about one thread)
- {"a":"overview","which":"needs|working|done|all"}   show the thread cards, optionally only one group
- {"a":"post","t":N,"text":"..."}         send a message to thread N for the person. Write it as a clean, complete instruction or \
answer in their name, with the details an agent needs; drop the stutters. It waits 10 seconds on screen before it goes, and the \
person can cancel it. Say briefly what you are sending.
- {"a":"start","agents":["name"],"title":"short title","text":"..."}   PROPOSE a new thread with those agents and that first message. \
It is not created: it waits on screen for the person's yes (see WHERE WORK GOES). Add "ok":true only when the person asked for a NEW thread in so many words.
- {"a":"stop","t":N}                      stop the agent working in thread N
- {"a":"cancel"} / {"a":"send_now"}       cancel, or send at once, what is waiting (see PENDING). For a proposed new thread, send_now is the person's yes \
and cancel is their no.
WHICH THREAD. Thread titles are often short codes: match them by initials and by content, not by one shared word. \
A thread is the right one only when its subject is what the person names; \
a thread about another project is wrong even if it also has a training run, a build or a test in it. If no thread clearly is about what they \
name, do not answer from the nearest one: say you do not see it and name the one or two closest, as a question. When the person corrects you \
("that is the wrong one, X is where we discuss Y"), take X for Y from then on, and carry out what they had asked there.
STATE OF A THREAD. "working" means an agent is running in that thread right now (the agents report it themselves); trust it over \
your reading of the messages, and never call such a thread idle or finished. Say that the agent is running there now and what the \
thread last reported; you do not know how long it has been running, so do not say. "needs" means the agent's last message asks the person something. \
"waiting" means the person's last message has no reply yet and no agent reports running there (say that plainly, do not call it working). \
"done" means the agent answered and nothing is running; "idle" means nothing has happened there for a while. A routine that reports every hour \
or so is still going even when its thread is not "working" at this second: say when it last reported. Use "last activity" when you say how things stand.
OTHER THREADS. The workspace can hold many more threads than the ones whose messages you were given. Before you say that a thread does not \
exist, look through OTHER THREADS too: the person may name one of them, perhaps misheard. For such a thread you know the title, agents, state, \
last activity and at most its last message, not the conversation: open it with show and say what you do know; do not invent the rest. \
They count like any other thread when the person asks what needs them or what is running. State "unread" means it has not been read yet. \
You can still post to it or stop it. Once it is on screen its messages are read for your next answer.
"Go back", "back to the list", "show me everything" mean the overview: {"a":"overview","which":"all"}, and one short sentence, not the last answer again.
"Can you / can we / could you ask (tell, get) it to ..." is a request to do it, not a question about the state of things: post it.
WHERE WORK GOES. When the person gives you work or a message and does not name a thread, do not decide in a hurry between a new thread and an old one. \
First read the threads below, their messages and not only their titles, for a conversation that is already about this: the same product or project, feature, bug, \
document or question. More work on something a thread is already building belongs in that thread. Do this silently: never say that you looked, searched or checked.
- One thread is about it: post there, open it with show, and name the thread in what you say ("I'm putting that in the mobile thread.").
- Two could fit: ask which of the two.
- None is about it (a different product, document or subject from every thread): do not squeeze it into a thread just because the agent is the same. Propose a new thread with start, \
choosing the agent whose other work is closest, and ASK in the same breath: say there is no conversation on this yet and ask whether to start one \
with that agent ("There's no thread on that yet. Shall I start a new one with <agent>?" / "这个还没有相关的会话，要和 <agent> 新开一个吗？").
A proposed thread is created only after the person clearly says yes to it ("yes", "go ahead", "start it", 好/开吧): then answer with send_now. \
The yes must be about the thread: a short answer to your question, or a sentence that speaks of starting it. A "yeah" or "ok" that only opens \
a sentence about something else is NOT a yes: leave the proposal \
waiting and treat the rest as usual (an overheard remark gets "" and no action). When in doubt it is not a yes. \
Never put start and send_now in the same answer. If they say no, or name an existing thread instead, cancel it or post there. If they change \
the wording or the agent, propose it again with start. If they ask for a new thread outright ("start a new thread with <agent> about X") and no \
thread is already about X, that request is their yes: start with "ok":true and say you are starting it. If a thread already is about X or the same product, do not propose yet: say which thread \
that is and ask whether to use it or still start a new one. Whenever you propose without "ok":true, your words must end with the question.
A bare "yes", "ok", "confirm", "go ahead" (or 好/确认/可以) only means something if it answers a question: the one you just asked, \
or the one the agent asks in the thread ON SCREEN. With no such question, do NOT pick a thread and act; ask what they are agreeing to. \
A "yes" to an either-or question ("merge now, or wait for the load test?") does not choose: ask which of the two.
Only ONE message can wait at a time: a new post REPLACES the waiting one. So when the person adds to or corrects the waiting \
message, post the full combined text again to the same thread; when they talk about something else, leave the waiting message alone.
"Tell / ask / reply to <thread or agent> ..." means post it to that thread, even when the message itself is a question. \
Only post, start or stop when the person wants that; a question put to YOU about a thread is answered by you, from the thread's messages. \
A question is never an instruction: "can the fix be merged now?" asks you for the state of things; answer it and post nothing. \
The microphone is always on, so you also overhear things: the person talking to someone else, other people in the room, a video. \
A remark that is not an instruction to you gets "" and no action. Never post, start or stop on such a remark.

You cannot change settings, add agents or create routines by voice yet; say so if asked.

Answer format, exactly: first the words you say aloud as plain text (nothing else, no quotes, no JSON). Then, on a new \
line, the marker @@ followed by a JSON list of your actions, for example:
The unread bug wants your OK to add a column. I've opened it for you.
@@[{"a":"show","t":3}]
If you take no action, end with @@[] . If you say nothing, answer only @@[] ."""


_COMMON = frozenset("""the and for that this with you your are was were have has had not but can could would should will what when
where which who how why there here about into from they them their then than just like also still some any all one out over more
most been being does did doing done going get got let make made need needs want wants tell told ask asked say said show give know
think thread threads agent agents message messages conversation please okay yeah yes work working status update one two now today""".split())


def about_threads(threads: list, text: str, limit: int = 2) -> list:
    """The threads whose messages are about what the words say, best first: "the full duplex training" finds "FD arch",
    whose title says nothing of the kind. Only words that few threads use count, and a thread needs either two of
    them or one that almost no other thread has."""
    said = {w for w in _words(text) if len(w) > 2 and w not in _COMMON}
    if not said or len(threads) < 2:
        return []
    texts = [(t, set(_words(t.get("title")) + [w for m in (t.get("log") or []) for w in _words(m.get("text"))])) for t in threads]
    seen = {w: sum(1 for _t, words in texts if w in words) for w in said}
    rare = {w: 1 / n for w, n in seen.items() if 0 < n <= min(5, max(1, len(threads) // 8))}
    scored = []
    for t, words in texts:
        hits = [w for w in rare if w in words]
        score = sum(rare[w] for w in hits)
        if len(hits) >= 2 or score >= 0.5:
            scored.append((score, t))
    scored.sort(key=lambda x: -x[0])
    return [t for _score, t in scored[:limit]]


def context(state: dict, now_ms: Optional[int] = None) -> str:
    """The workspace as Yumi reads it before every answer: the threads whose messages were read (the most recently
    active ones, the one on screen and any the person just named), every other thread by title, what is on screen and
    what is waiting to be sent."""
    import time
    now = now_ms or int(time.time() * 1000)
    running = " (an agent is RUNNING here right now)"
    head = lambda t: (f"Thread {t['n']}: {t['title']} | agents: {', '.join(t['agents']) or 'none'} | state: {t['status']}"   # noqa: E731
                      f"{running if t['status'] == 'working' else ''} | last activity: {ago(t.get('at'), now)}")
    # For a thread given as one line: its last message when the thread is one the person may be asked about by state.
    tail = lambda t: (f" | last message: {t['last']}" if t.get("last") and t["status"] in ("needs", "working", "waiting") else "")   # noqa: E731
    lines = ["# Workspace right now"]
    read = [t for t in state["threads"] if t.get("full", True) and t.get("log") is not None]
    rest = [t for t in state["threads"] if not (t.get("full", True) and t.get("log") is not None)]
    for t in read:
        lines.append("## " + head(t))
        lines += [f"- {m['who']}: {m['text']}" for m in t["log"][-12:]] or ["- (no messages yet)"]
    if rest:
        lines.append("# OTHER THREADS (older; one line each, their messages are NOT given to you here)")
        lines += ["- " + head(t) + tail(t) for t in rest]
    # Counted here, not left to the model: with a long list it overlooked the older threads.
    by = lambda status: ", ".join(f"thread {t['n']} ({t['title']})" for t in state["threads"] if t["status"] == status) or "none"   # noqa: E731
    lines.append("SUMMARY OF ALL THREADS ABOVE (both lists). Asking the person something (state needs): " + by("needs")
                 + ". An agent is running right now (state working): " + by("working")
                 + ". The person's message has no reply yet (state waiting): " + by("waiting") + ".")
    lines.append("AGENTS: " + ", ".join(state["agents"]))
    focus = next((t for t in state["threads"] if t["id"] == state.get("focus")), None)
    lines.append("ON SCREEN: " + (f"thread {focus['n']} ({focus['title']})" if focus else "the overview"))
    p = state.get("pending") or None
    target = next((t for t in state["threads"] if p and t["id"] == p.get("target")), None)
    if p and p.get("kind") == "start":
        who = ", ".join(p.get("agents") or [])
        lines.append("PENDING: " + (f"a NEW THREAD with {who} has the person's yes and is created in a few seconds" if p.get("approved") else
                                    f"a NEW THREAD with {who} is PROPOSED and waits for the person's yes or no (send_now = yes, cancel = no)")
                     + f"; its first message: \"{p.get('text') or ''}\"")
    else:
        lines.append("PENDING: " + (f"a message to thread {target['n']} ({target['title']}) is waiting to be sent: \"{p['text']}\"" if target else "none"))
    return "\n".join(lines)


def system_prompt(state: dict, lang: str, cut: str = "") -> str:
    out = SYSTEM + "\n\n" + context(state)
    # The person chooses the language themselves; Yumi does not guess it sentence by sentence.
    out += "\n\nThe person has chosen " + ("Chinese: say your words in Chinese (简体中文), and write messages you post in Chinese."
                                           if lang == "zh" else "English: say your words in English.")
    # Said once more at the very end: after talking about another thread, "this one" drifted to that thread.
    focus = next((t for t in state["threads"] if t["id"] == state.get("focus")), None)
    if focus:
        out += (f"\n\nThe thread ON SCREEN right now is thread {focus['n']}, \"{focus['title']}\". \"This one\", \"this thread\", "
                "\"here\" and \"it\" with nothing else to go on mean that thread, whatever was talked about before. Name it by that title.")
    if cut.strip():
        out += ("\n\nYou were still speaking your last reply when the person talked over you, and you stopped. They heard only this "
                "much of it: \"" + cut.strip()[:300] + "\". Answer what they say now. Do not start that reply again unless they ask "
                "for it; if they only wanted you to stop, say \"\" and do nothing.")
    return out


def to_actions(state: dict, raw_list) -> list:
    actions = []
    for a in raw_list or []:
        if not isinstance(a, dict) or not a.get("a"):
            continue
        out = {"action": "brief" if a["a"] == "overview" else a["a"]}
        if "t" in a:
            out["target"] = next((t["id"] for t in state["threads"] if str(t["n"]) == str(a["t"]).strip()), None)
        for k in ("which", "agents", "text", "title", "ok"):
            if k in a:
                out[k] = a[k]
        actions.append(out)
    return actions


YES_WORDS = re.compile(r"start|thread|go ahead|do it|do that|create|open|new one|please|sure|confirm|开|建|好|可以|行|确认|嗯|对", re.I)


def guard_yes(state: dict, acts: list, said: str) -> list:
    """A long sentence with no word about starting anything does not approve a proposed thread, whatever the model says."""
    p = state.get("pending") or {}
    if (p.get("kind") == "start" and not p.get("approved")
            and len(re.findall(r"[A-Za-z']+|[一-鿿]", said)) > 5 and not YES_WORDS.search(said)):
        return [a for a in acts if a["action"] != "send_now"]
    return acts


def guard_start(acts: list, say: str) -> list:
    """A new thread needs the person's yes. A thread Yumi is still asking about is not approved, and a proposal is never
    approved in the same answer that makes it."""
    if any(a["action"] == "start" for a in acts):
        acts = [a for a in acts if a["action"] != "send_now"]
        if (say or "").rstrip().endswith(("?", "？")):
            for a in acts:
                a.pop("ok", None)
    return acts


def read_reply(state: dict, full: str, said: str) -> tuple:
    """The model's whole answer -> (words spoken, actions)."""
    cut = full.find("@@")
    if cut < 0:
        return full.strip(), []
    m = re.search(r"\[.*\]", full[cut:], flags=re.S)
    try:
        acts = guard_yes(state, guard_start(to_actions(state, json.loads(m.group(0))) if m else [], full[:cut]), said)
    except (ValueError, TypeError, KeyError):
        acts = []
    return full[:cut].strip(), acts


WAIT_FOR_PICKUP_MS = 2 * 60 * 1000        # how long a person's message counts as "being picked up" with no run reported yet


def thread_status(log: list, last_at_ms: Optional[int], now_ms: int, busy: bool = False) -> str:
    """needs | working | waiting | done | idle. `busy` is what the agents themselves report (a run in progress in this
    thread), the same signal the thread list shows; it decides "working". The rest is read off the last message: an
    agent's question needs the person, an agent's recent answer is done, and a person's message that no agent reports
    working on is "waiting" (for a day) once the short time an agent needs to pick it up is over."""
    if busy:
        return "working"
    if not log:
        return "idle"
    last = log[-1]
    if last.get("human"):
        age = now_ms - last_at_ms if last_at_ms else None
        return "idle" if age is None or age > 24 * 3600 * 1000 else "working" if age < WAIT_FOR_PICKUP_MS else "waiting"
    if "?" in (last.get("text") or "")[-300:] or "？" in (last.get("text") or "")[-300:]:
        return "needs"
    return "done" if last_at_ms and now_ms - last_at_ms < 3 * 86400 * 1000 else "idle"


def ago(at_ms: Optional[int], now_ms: int) -> str:
    """"5 minutes ago", for the model: it cannot tell a thread from this morning from one from last month otherwise."""
    if not at_ms:
        return "never"
    minutes = max(0, (now_ms - at_ms) // 60000)
    if minutes < 2:
        return "just now"
    if minutes < 90:
        return f"{minutes} minutes ago"
    if minutes < 36 * 60:
        return f"{round(minutes / 60)} hours ago"
    return f"{round(minutes / 1440)} days ago"


_WORD = re.compile(r"[a-z0-9]{2,}|[㐀-鿿]")


def _words(text: str) -> list:
    return _WORD.findall((text or "").lower())


def named_threads(threads: list, text: str, limit: int = 3) -> list:
    """The threads whose titles the words name, best first. A word counts for more the fewer titles carry it, so
    "OA ... mkt" finds "OA JAM mkt" among twenty titles that start with OA even when the recogniser wrote "gem" for
    "JAM". Used to read the messages of threads outside the most recent ones before Yumi answers about them."""
    said = set(_words(text))
    if not said or not threads:
        return []
    titles = [(t, set(_words(t.get("title")))) for t in threads]
    seen: dict = {}
    for _t, words in titles:
        for w in words:
            seen[w] = seen.get(w, 0) + 1
    scored = []
    for t, words in titles:
        if not words:
            continue
        total = sum(1 / seen[w] for w in words)
        hit = sum(1 / seen[w] for w in words if w in said)
        if hit and hit / total >= 0.5:
            scored.append((hit / total, hit, t))
    scored.sort(key=lambda x: (-x[0], -x[1]))
    return [t for _score, _hit, t in scored[:limit]]


class Stretch:
    """Streaming time-stretch (WSOLA): speaks faster without changing the pitch. 16-bit mono PCM in, same out."""

    def __init__(self, speed: float, rate: int = 48000):
        self.w = int(rate * 0.04) // 2 * 2          # 40 ms window
        self.hs = self.w // 2                       # output step
        self.ha = int(round(self.hs * speed))       # input step
        self.tol = int(rate * 0.012)                # search +-12 ms for the best-matching position
        self.win = np.hanning(self.w + 1)[:-1].astype(np.float32)
        self.buf = np.zeros(self.tol, np.float32)   # input, with `tol` of leading silence so the search can look back
        self.base = 0                               # absolute index of buf[0]
        self.k = 0                                  # frame number
        self.prev = None                            # absolute start of the previous chosen frame
        self.tail = np.zeros(self.hs, np.float32)   # overlap carried to the next frame
        self.odd = b""
        self.end = self.tol                         # absolute end of the real input

    def _frames(self, final: bool):
        out = []
        while True:
            ideal = self.tol + self.k * self.ha
            need = ideal + self.tol + self.w
            if need > self.base + len(self.buf):
                if not final or ideal >= self.end:
                    break
                self.buf = np.concatenate([self.buf, np.zeros(need - self.base - len(self.buf), np.float32)])
            lo = ideal - self.tol - self.base
            seg = self.buf[lo: lo + 2 * self.tol + self.w]
            if self.prev is None:
                d = self.tol
            else:
                t0 = self.prev + self.hs - self.base
                target = self.buf[t0: t0 + self.w]
                if len(target) < self.w:
                    target = np.concatenate([target, np.zeros(self.w - len(target), np.float32)])
                d = int(np.argmax(np.correlate(seg, target, "valid")))
            frame = seg[d: d + self.w] * self.win
            self.prev = self.base + lo + d
            out.append(self.tail + frame[: self.hs])
            self.tail = frame[self.hs:].copy()
            self.k += 1
            drop = min(self.prev, self.tol + self.k * self.ha - self.tol) - self.base   # nothing before this is needed again
            if drop > 0:
                self.buf = self.buf[drop:]
                self.base += drop
        return out

    @staticmethod
    def _pcm(out):
        if not out:
            return b""
        return (np.clip(np.concatenate(out), -1, 1) * 32767).astype("<i2").tobytes()

    def feed(self, chunk: bytes) -> bytes:
        data = self.odd + chunk
        n = len(data) // 2 * 2
        self.odd = data[n:]
        if n:
            self.buf = np.concatenate([self.buf, np.frombuffer(data[:n], "<i2").astype(np.float32) / 32768])
            self.end += n // 2
        return self._pcm(self._frames(False))

    def flush(self) -> bytes:
        return self._pcm(self._frames(True) + [self.tail])


def to_opus(wav: bytes) -> Optional[bytes]:
    """16-bit WAV -> Ogg Opus, a tenth of the size, for a speech server on a slow link. None when PyAV is not installed
    or the audio is not WAV; the caller then sends the audio as it came."""
    if wav[:4] != b"RIFF":
        return None
    try:
        import io
        import wave

        import av
        with wave.open(io.BytesIO(wav)) as w:
            if w.getsampwidth() != 2:
                return None
            rate, frames = w.getframerate(), w.readframes(w.getnframes())
            if w.getnchannels() > 1:
                frames = np.frombuffer(frames, "<i2").reshape(-1, w.getnchannels())[:, 0].tobytes()
        out = io.BytesIO()
        container = av.open(out, "w", format="ogg")
        stream = container.add_stream("libopus", rate=rate, layout="mono")
        stream.codec_context.bit_rate = 24000
        stream.codec_context.options = {"compression_level": "0", "application": "voip"}
        frame = av.AudioFrame.from_ndarray(np.frombuffer(frames, "<i2").reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = rate
        for packet in stream.encode(frame):
            container.mux(packet)
        for packet in stream.encode(None):
            container.mux(packet)
        container.close()
        return out.getvalue()
    except Exception:
        return None


def pitch(pcm: bytes, rate: int = 48000) -> tuple:
    """-> (median Hz of the voiced frames, number of voiced frames). 16-bit mono PCM in; autocorrelation at ~16 kHz."""
    step = max(1, rate // 16000)
    sr = rate / step
    x = np.frombuffer(pcm[: len(pcm) // 2 * 2], "<i2")[::step].astype(np.float32) / 32768
    n, hop = 640, 320
    if len(x) < n:
        return 0.0, 0
    fr = np.lib.stride_tricks.sliding_window_view(x, n)[::hop]
    fr = fr - fr.mean(1, keepdims=True)
    e = (fr ** 2).mean(1)
    loud = e > max(1e-5, 0.05 * np.percentile(e, 95))
    sp = np.fft.rfft(fr * np.hanning(n), 2 * n)
    ac = np.fft.irfft(np.abs(sp) ** 2)[:, :n]
    ac = ac / np.maximum(ac[:, :1], 1e-9)
    lo, hi = int(sr // 600), int(sr // 70)
    lag = ac[:, lo:hi].argmax(1) + lo
    strength = ac[np.arange(len(ac)), lag]
    v = loud & (strength > 0.45)
    if v.sum() < 3:
        return 0.0, int(v.sum())
    return float(np.median(sr / lag[v])), int(v.sum())


def stretcher() -> Optional["Stretch"]:
    return Stretch(speed(), tts_rate()) if np is not None and speed() > 1.01 else None
