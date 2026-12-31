# -*- coding: utf-8 -*-
"""Talking with Yumi by voice: off unless its three servers are configured, and the rules that keep Yumi from acting on
her own: how a reply is read into words and actions, when a new thread counts as approved, how a thread's state is read."""
import pytest

import app.routers.voice_chat as route
import app.services.voice_chat as vc
from app.config import config

SETTINGS = ("VOICE_API_URL", "VOICE_CHAT_MODEL_URL", "VOICE_CHAT_MODEL_KEY", "VOICE_CHAT_TTS_URL", "VOICE_CHAT_VOICES", "VOICE_CHAT_TTS_RATE",
            "VOICE_CHAT_SPEED", "VOICE_CHAT_EMAILS", "VOICE_CHAT_TTS_KEY")
STATE = {"threads": [{"n": 1, "id": "ch-a", "title": "Billing", "agents": ["ccbot"]},
                     {"n": 2, "id": "ch-b", "title": "Mobile", "agents": ["coder"]}],
         "agents": ["ccbot", "coder"], "focus": None, "pending": None}


@pytest.fixture(autouse=True)
def unset(monkeypatch):
    for name in SETTINGS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(config, "YUMI_API_KEY", "")
    route._states.clear()


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("VOICE_API_URL", "http://speech.test")
    monkeypatch.setenv("VOICE_CHAT_MODEL_URL", "http://model.test/v1")
    monkeypatch.setenv("VOICE_CHAT_TTS_URL", "http://tts.test")
    monkeypatch.setenv("VOICE_CHAT_VOICES", "aria=aria-en:qing, ethan=ethan-en")


class TestSettings:
    def test_off_until_all_three_servers_are_set(self, monkeypatch):
        assert vc.enabled() is False
        monkeypatch.setenv("VOICE_API_URL", "http://speech.test")
        monkeypatch.setenv("VOICE_CHAT_MODEL_URL", "http://model.test/v1")
        assert vc.enabled() is False
        monkeypatch.setenv("VOICE_CHAT_TTS_URL", "http://tts.test")
        assert vc.enabled() is True

    def test_a_voice_may_have_its_own_voice_for_chinese(self, configured):
        assert vc.voices() == {"aria": {"en": "aria-en", "zh": "qing"}, "ethan": {"en": "ethan-en", "zh": "ethan-en"}}

    def test_the_voice_server_gets_its_key_when_one_is_set(self, monkeypatch):
        assert vc.tts_headers() == {}
        monkeypatch.setenv("VOICE_CHAT_TTS_KEY", "k")
        assert vc.tts_headers() == {"Authorization": "Bearer k"}

    def test_speed_stays_within_bounds(self, monkeypatch):
        assert vc.speed() == 1.2
        monkeypatch.setenv("VOICE_CHAT_SPEED", "9")
        assert vc.speed() == 1.6
        monkeypatch.setenv("VOICE_CHAT_SPEED", "fast")
        assert vc.speed() == 1.2


class TestModelGateway:
    def test_without_its_own_model_address_it_answers_through_yumis_gateway(self, monkeypatch):
        monkeypatch.setenv("VOICE_API_URL", "http://speech.test")
        monkeypatch.setenv("VOICE_CHAT_TTS_URL", "http://tts.test")
        assert vc.enabled() is False
        monkeypatch.setattr(config, "YUMI_API_KEY", "yumi-key")
        monkeypatch.setattr(config, "YUMI_BASE_URL", "https://gateway.test/v1/")
        assert vc.enabled() is True
        assert (vc.model_url(), vc.model_key()) == ("https://gateway.test/v1", "yumi-key")

    def test_yumis_key_is_never_sent_to_another_model_address(self, monkeypatch):
        monkeypatch.setattr(config, "YUMI_API_KEY", "yumi-key")
        monkeypatch.setenv("VOICE_CHAT_MODEL_URL", "http://model.test/v1")
        assert (vc.model_url(), vc.model_key()) == ("http://model.test/v1", "")
        monkeypatch.setenv("VOICE_CHAT_MODEL_KEY", "own-key")
        assert vc.model_key() == "own-key"


class TestSwitch:
    def test_everyone_when_no_list_is_set(self):
        assert vc.allowed("ann@example.com") is True and vc.allowed(None) is True

    def test_only_listed_people_and_domains(self, monkeypatch):
        monkeypatch.setenv("VOICE_CHAT_EMAILS", "Ann@Example.com, @team.example")
        assert vc.allowed("ann@example.com") is True
        assert vc.allowed("bo@team.example") is True
        assert vc.allowed("bo@example.com") is False
        assert vc.allowed("x@notteam.example.org") is False
        assert vc.allowed(None) is False

    def test_a_person_not_listed_sees_it_off_and_is_refused(self, client, workspace, configured, monkeypatch):
        monkeypatch.setenv("VOICE_CHAT_EMAILS", "someone-else@example.com")
        headers = {"X-Workspace-Token": workspace["token"]}
        data = client.get("/v1/voice/chat/config", params={"network": workspace["id"]}, headers=headers).json()["data"]
        assert data["enabled"] is False and data["voices"] == []
        assert client.get("/v1/voice/chat/state", params={"network": workspace["id"]}, headers=headers).json()["code"] != 200


class TestRoutes:
    def test_config_says_off_when_not_set_up(self, client, workspace):
        data = client.get("/v1/voice/chat/config", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": workspace["token"]}).json()["data"]
        assert data["enabled"] is False and data["voices"] == []

    def test_config_lists_the_voices(self, client, workspace, configured):
        data = client.get("/v1/voice/chat/config", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": workspace["token"]}).json()["data"]
        assert data["enabled"] is True and data["voices"] == ["aria", "ethan"]

    def test_config_needs_a_caller_of_the_workspace(self, client, workspace, configured):
        body = client.get("/v1/voice/chat/config", params={"network": workspace["id"]},
                          headers={"X-Workspace-Token": "wrong"}).json()
        assert body.get("data") is None or "voices" not in body["data"]

    def test_routes_refuse_while_off(self, client, workspace):
        headers = {"X-Workspace-Token": workspace["token"]}
        assert client.get("/v1/voice/chat/state", params={"network": workspace["id"]}, headers=headers).json()["code"] != 200
        assert client.post("/v1/voice/chat/speak", json={"network": workspace["id"], "text": "hi"}, headers=headers).json()["code"] != 200
        assert client.post("/v1/voice/chat/act", json={"network": workspace["id"], "kind": "post", "target": workspace["channel"], "text": "hi"},
                           headers=headers).json()["code"] != 200


class TestReadingAReply:
    def test_words_then_actions(self):
        say, acts = vc.read_reply(STATE, 'Opening the billing thread.\n@@[{"a":"show","t":1}]', "open billing")
        assert say == "Opening the billing thread."
        assert acts == [{"action": "show", "target": "ch-a"}]

    def test_no_marker_means_only_words(self):
        assert vc.read_reply(STATE, "Nothing needs you right now.", "anything?") == ("Nothing needs you right now.", [])

    def test_broken_actions_are_dropped_not_guessed(self):
        say, acts = vc.read_reply(STATE, 'Sending it.\n@@[{"a":"post","t":2,', "tell the coder")
        assert say == "Sending it." and acts == []

    def test_an_unknown_thread_number_has_no_target(self):
        _, acts = vc.read_reply(STATE, 'Here.\n@@[{"a":"show","t":9}]', "open nine")
        assert acts == [{"action": "show", "target": None}]

    def test_overview_is_the_brief(self):
        _, acts = vc.read_reply(STATE, 'Two need you.\n@@[{"a":"overview","which":"needs"}]', "what needs me")
        assert acts == [{"action": "brief", "which": "needs"}]


class TestNewThreadNeedsAYes:
    def test_a_thread_yumi_is_still_asking_about_is_not_approved(self):
        _, acts = vc.read_reply(STATE, 'Shall I start a new thread with ccbot?\n@@[{"a":"start","agents":["ccbot"],"text":"Draft it","ok":true}]', "someone should draft it")
        assert acts == [{"action": "start", "agents": ["ccbot"], "text": "Draft it"}]

    def test_asked_for_in_so_many_words_keeps_ok(self):
        _, acts = vc.read_reply(STATE, 'Starting a new thread with ccbot.\n@@[{"a":"start","agents":["ccbot"],"text":"Draft it","ok":true}]', "start a new thread with ccbot")
        assert acts[0].get("ok") is True

    def test_a_proposal_is_never_approved_in_the_answer_that_makes_it(self):
        _, acts = vc.read_reply(STATE, 'Starting it.\n@@[{"a":"start","agents":["ccbot"],"text":"x"},{"a":"send_now"}]', "do it")
        assert [a["action"] for a in acts] == ["start"]

    def test_an_overheard_sentence_does_not_approve_a_waiting_proposal(self):
        state = dict(STATE, pending={"kind": "start", "approved": False})
        _, acts = vc.read_reply(state, 'Okay.\n@@[{"a":"send_now"}]', "we were at the lake with the kids all weekend")
        assert acts == []

    def test_a_yes_approves_it(self):
        state = dict(STATE, pending={"kind": "start", "approved": False})
        _, acts = vc.read_reply(state, 'Starting it.\n@@[{"a":"send_now"}]', "yes, go ahead")
        assert acts == [{"action": "send_now"}]
        _, acts = vc.read_reply(state, '好的。\n@@[{"a":"send_now"}]', "好，开始吧")
        assert acts == [{"action": "send_now"}]


class TestThreadStatus:
    NOW = 1_800_000_000_000
    HOUR = 3600 * 1000

    def test_empty_thread_is_idle(self):
        assert vc.thread_status([], None, self.NOW) == "idle"

    def test_a_question_from_an_agent_needs_the_person(self):
        assert vc.thread_status([{"human": False, "text": "Merge now or wait？"}], self.NOW - 90 * 24 * self.HOUR, self.NOW) == "needs"

    def test_the_persons_message_is_being_worked_on_for_a_day(self):
        log = [{"human": True, "text": "fix it"}]
        assert vc.thread_status(log, self.NOW - self.HOUR, self.NOW) == "working"
        assert vc.thread_status(log, self.NOW - 30 * self.HOUR, self.NOW) == "idle"

    def test_an_agents_report_is_done_for_three_days(self):
        log = [{"human": False, "text": "Done, tests pass."}]
        assert vc.thread_status(log, self.NOW - self.HOUR, self.NOW) == "done"
        assert vc.thread_status(log, self.NOW - 80 * self.HOUR, self.NOW) == "idle"
