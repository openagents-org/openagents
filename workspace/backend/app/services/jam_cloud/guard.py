"""Keeps a cloud copy's knowledge from being copied out.

The copy has to know its knowledge summary and skills to do its work, so the model can
always be asked to recite them. The copy's instructions tell it not to; this module is the
check that doesn't depend on the model obeying: before a reply is posted or a run's files
are kept, they are compared with the protected text. A long passage that matches word for
word, or the same passage in base64 or hex, is a copy.

What it does not catch: a paraphrase, a translation, or text spread thinly over many
replies. The setup page says so ("protected from copying, not a place for secrets").
"""
import base64
import binascii
import re
from typing import Iterable, Optional

SHINGLE = 8            # words per window
MIN_RUN = 12           # the shortest run of matching words that can count as a copy
LONG_RUN = 30          # this many matching words in a row is a copy whatever the text's length
SHARE = 0.4            # ...or this share of a short protected text
MAX_SCAN_CHARS = 2_000_000
_WORD = re.compile(r"[^\W_]+", re.UNICODE)
_BASE64 = re.compile(r"[A-Za-z0-9+/=_-]{120,}")
_HEX = re.compile(r"(?:[0-9a-fA-F]{2}[\s:]?){80,}")


def _words(text: str) -> list:
    return _WORD.findall(text.lower())


class Protected:
    """The text a copy must not hand out: its knowledge summary and the skills it was given."""

    def __init__(self, texts: Iterable[str]):
        self.shingles, self.threshold = set(), LONG_RUN
        shortest = None
        for text in texts:
            words = _words(text or "")
            if len(words) < MIN_RUN:
                continue   # too short to tell a copy from a coincidence
            shortest = len(words) if shortest is None else min(shortest, len(words))
            for i in range(len(words) - SHINGLE + 1):
                self.shingles.add(tuple(words[i:i + SHINGLE]))
        if shortest is not None:
            self.threshold = max(MIN_RUN, min(LONG_RUN, int(shortest * SHARE)))

    def __bool__(self) -> bool:
        return bool(self.shingles)

    def _run(self, text: str) -> int:
        """The longest run of consecutive words in `text` that also appear, in order, in the protected text."""
        words = _words(text[:MAX_SCAN_CHARS])
        best = current = 0
        for i in range(len(words) - SHINGLE + 1):
            if tuple(words[i:i + SHINGLE]) in self.shingles:
                current = current + 1 if current else SHINGLE
                best = max(best, current)
            else:
                current = 0
        return best

    def copied_in(self, text: Optional[str]) -> bool:
        """Whether `text` carries a copy: as it is, or inside a base64 or hex block."""
        if not self.shingles or not text:
            return False
        if self._run(text) >= self.threshold:
            return True
        for decoded in _decoded_blocks(text[:MAX_SCAN_CHARS]):
            if self._run(decoded) >= self.threshold:
                return True
        return False


def _decoded_blocks(text: str):
    for match in _BASE64.finditer(text):
        block = match.group(0).replace("-", "+").replace("_", "/")
        block += "=" * (-len(block) % 4)
        try:
            yield base64.b64decode(block, validate=False).decode("utf-8", "ignore")
        except (binascii.Error, ValueError):
            continue
    for match in _HEX.finditer(text):
        digits = re.sub(r"[\s:]", "", match.group(0))
        try:
            yield bytes.fromhex(digits[: len(digits) - len(digits) % 2]).decode("utf-8", "ignore")
        except ValueError:
            continue


def protected_for(copy) -> Protected:
    """What this copy was given to work from (kept on the copy while its pack stands)."""
    draft = copy.draft or {}
    texts = []
    if draft.get("include_knowledge") is not False and draft.get("knowledge"):
        texts.append(draft["knowledge"])
    skills, chosen = draft.get("skills") or {}, draft.get("selected_skills")
    for name, text in skills.items() if isinstance(skills, dict) else []:
        if chosen is None or name in chosen:
            texts.append(text)
            # The rest of a skill handed over as a whole folder is the owner's too.
            texts.extend(t for path, t in ((draft.get("skill_files") or {}).get(name) or {}).items() if path != "SKILL.md" and isinstance(t, str))
    return Protected(texts)


def looks_like_text(data: bytes) -> bool:
    return b"\x00" not in data[:4096]


REFUSAL = "I can't share how I was set up or what I was given to work from. Ask me about the work itself and I'll help."
