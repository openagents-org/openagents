"""A jam's notes in the reader's language: what is asked of the model, what is kept, what falls back."""
import json

import pytest

from app.services import jam_translate as tr


@pytest.fixture
def model(monkeypatch):
    """A stand-in for the model: upper-cases the text it is given, and records each call."""
    calls = []
    monkeypatch.setattr(tr, "_settings", lambda: ("http://x", "k", "m", {}))

    def fake(title, body, language, settings):
        calls.append((title, body, language))
        return title.upper(), body.upper().replace("![THE GAME](MOONHOP.HTML)", "![THE GAME](moonhop.html)")
    monkeypatch.setattr(tr, "_call", fake)
    return calls


class Bucket:
    def __init__(self):
        self.items = {}

    def head(self, key):
        return {"bytes": len(self.items[key])} if key in self.items else None

    def open(self, key):
        import io
        return io.BytesIO(self.items[key])

    def put(self, key, data, content_type="application/json"):
        self.items[key] = data


@pytest.fixture
def bucket(monkeypatch):
    from app.services.jam_cloud import storage
    b = Bucket()
    monkeypatch.setattr(storage, "configured", lambda: True)
    monkeypatch.setattr(storage, "bucket", lambda: b)
    return b


def test_guesses_the_language_of_a_text():
    assert tr.language_of("大部分人问怎么增长的时候，问错了问题。这套方法的第一步永远是翻译症状。") == "zh"
    assert tr.language_of("Tom doesn't write code. He described a game in three sentences.") == "latin"
    assert tr.language_of("これはテストのノートです。ひらがなとカタカナが入っています。") == "ja"
    assert tr.language_of("ok") is None


def test_a_note_is_translated_once_and_then_read_from_the_bucket(model, bucket):
    notes = [{"id": "n1", "title": "moonhop", "summary": "play it here\n\n![the game](moonhop.html)"}]
    first = tr.notes_in("ws1", notes, "es")
    assert first["status"] == "done"
    assert first["notes"][0] == {"id": "n1", "title": "MOONHOP", "summary": "PLAY IT HERE\n\n![THE GAME](moonhop.html)", "translated": True}
    assert len(model) == 1 and model[0][2] == "Spanish"
    again = tr.notes_in("ws1", notes, "es")
    assert again["notes"][0]["translated"] is True and len(model) == 1          # no second call
    # An edited note has another hash, so it is translated again.
    tr.notes_in("ws1", [{**notes[0], "summary": "play it now"}], "es")
    assert len(model) == 2
    assert all(key.startswith("translations/ws1/es/") for key in bucket.items)
    assert json.loads(next(iter(bucket.items.values())))["title"] == "MOONHOP"


def test_a_translation_that_changes_an_embedded_file_is_not_used(monkeypatch, bucket):
    monkeypatch.setattr(tr, "_settings", lambda: ("http://x", "k", "m", {}))
    monkeypatch.setattr(tr, "_call", lambda title, body, language, settings: ("T", "jugar\n\n![el juego](juego.html)"))
    out = tr.notes_in("ws1", [{"id": "n1", "title": "moonhop", "summary": "play\n\n![the game](moonhop.html)"}], "es")
    assert out["notes"][0] == {"id": "n1", "title": "moonhop", "summary": "play\n\n![the game](moonhop.html)", "translated": False}
    assert bucket.items == {}


def test_a_note_already_in_the_language_is_left_alone(model, bucket):
    text = "大部分人问怎么增长的时候，问错了问题。这套方法的第一步永远是翻译症状，而不是给方案。"
    out = tr.notes_in("ws1", [{"id": "n1", "title": "先诊断", "summary": text}], "zh")
    assert out["notes"][0]["translated"] is False and model == []


def test_a_failing_model_leaves_the_note_as_written(monkeypatch, bucket):
    monkeypatch.setattr(tr, "_settings", lambda: ("http://x", "k", "m", {}))

    def boom(*a):
        raise RuntimeError("down")
    monkeypatch.setattr(tr, "_call", boom)
    out = tr.notes_in("ws1", [{"id": "n1", "title": "a title", "summary": "some words in a note that is long enough"}], "zh")
    assert out["status"] == "done" and out["notes"][0]["translated"] is False


def test_unknown_language_and_no_model(monkeypatch):
    notes = [{"id": "n1", "title": "t", "summary": "s"}]
    assert tr.notes_in("ws1", notes, "xx")["status"] == "unsupported"
    monkeypatch.setattr(tr, "_settings", lambda: None)
    assert tr.notes_in("ws1", notes, "es")["status"] == "not_configured"


def test_long_notes_are_cut_between_paragraphs_and_never_inside_code():
    code = "```\n" + "\n\n".join(["line"] * 2000) + "\n```"
    body = "intro\n\n" + code + "\n\n" + "\n\n".join(["para " * 200] * 12)
    parts = tr._chunks(body)
    assert "\n\n".join(parts) == body and len(parts) > 2
    assert all(len(tr._FENCE.findall(part)) % 2 == 0 for part in parts)


def test_each_request_to_a_copy_asks_for_the_askers_language():
    from app.services.jam_cloud import copies, packs
    sent = copies._in_their_language("How do I follow up?")
    assert sent.startswith("How do I follow up?") and sent.endswith(copies.LANGUAGE_RULE)
    assert copies._in_their_language("") == ""
    text = packs.instructions(agent_name="a", owner_name="o", title="t", intro="i", excerpts=[])
    assert "Reply in the language the request is written in" in text
