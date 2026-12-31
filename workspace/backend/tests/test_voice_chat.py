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
        assert vc.speed() == 1.0          # the model's own pace unless a speed is set
        monkeypatch.setenv("VOICE_CHAT_SPEED", "1.2")
        assert vc.speed() == 1.2
        monkeypatch.setenv("VOICE_CHAT_SPEED", "9")
        assert vc.speed() == 1.6
        monkeypatch.setenv("VOICE_CHAT_SPEED", "fast")
        assert vc.speed() == 1.0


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

    def test_a_run_the_agents_report_is_working_whatever_the_last_message_says(self):
        done = [{"human": False, "text": "Done, tests pass."}]
        assert vc.thread_status(done, self.NOW - 80 * self.HOUR, self.NOW, busy=True) == "working"
        assert vc.thread_status([], None, self.NOW, busy=True) == "working"

    def test_the_persons_message_with_no_run_reported_is_waiting_not_working(self):
        log = [{"human": True, "text": "fix it"}]
        assert vc.thread_status(log, self.NOW - 60 * 1000, self.NOW) == "working"      # an agent is still picking it up
        assert vc.thread_status(log, self.NOW - self.HOUR, self.NOW) == "waiting"
        assert vc.thread_status(log, self.NOW - 30 * self.HOUR, self.NOW) == "idle"

    def test_a_question_before_the_closing_words_still_needs_the_person(self):
        log = [{"human": False, "text": "Keep this wording, soften it, or add a note? Next: the remaining pages."}]
        assert vc.thread_status(log, self.NOW - self.HOUR, self.NOW) == "needs"

    def test_an_agents_report_is_done_for_three_days(self):
        log = [{"human": False, "text": "Done, tests pass."}]
        assert vc.thread_status(log, self.NOW - self.HOUR, self.NOW) == "done"
        assert vc.thread_status(log, self.NOW - 80 * self.HOUR, self.NOW) == "idle"


class TestManyThreads:
    """A workspace with far more threads than Yumi reads in full."""
    TITLES = ["OA JAM", "OA JAM mkt", "OA mkt video", "OA PM", "OA JAM web", "OA new feature", "OA Dev Mobile", "OA routing",
              "OA product", "OA PR Review", "OA JAM UI", "ACENTA dev", "ACENTA dev2", "OA Bug 4", "deepfox", "CUA", "FD arch", "FD arch ft"]
    THREADS = [{"n": i + 1, "id": f"ch-{i}", "title": t, "agents": ["ccbot"], "status": "idle", "at": None, "log": None}
               for i, t in enumerate(TITLES)]

    def named(self, text):
        return [t["title"] for t in vc.named_threads(self.THREADS, text)]

    def test_a_misheard_title_is_found_by_its_rare_words(self):
        assert self.named("Um no, this uh like dedicated OA, uh gem mkt like conversation.") == ["OA JAM mkt"]

    def test_plain_names(self):
        assert self.named("what is deepfox doing") == ["deepfox"]
        assert self.named("How about the Acenta Dev?") == ["ACENTA dev"]
        assert self.named("the OA jam thread")[0] == "OA JAM"

    def test_small_talk_names_nothing(self):
        assert self.named("hello there, how are you") == []
        assert self.named("") == []

    def test_threads_without_messages_are_listed_by_title_with_their_state(self):
        now = 1_800_000_000_000
        state = {"agents": ["ccbot"], "threads": [
            {"n": 1, "id": "a", "title": "ACENTA dev", "agents": ["ccbot"], "status": "working", "at": now - 60_000,
             "log": [{"who": "you", "text": "benchmark the latency"}]},
            {"n": 2, "id": "b", "title": "OA JAM mkt", "agents": ["openagents-coder"], "status": "done", "at": now - 5 * 86400_000, "log": None}]}
        text = vc.context(state, now)
        assert "## Thread 1: ACENTA dev | agents: ccbot | state: working (an agent is RUNNING here right now) | last activity: just now" in text
        assert "- you: benchmark the latency" in text
        other = text.split("# OTHER THREADS")[1]
        assert "- Thread 2: OA JAM mkt | agents: openagents-coder | state: done | last activity: 5 days ago" in other

    def test_a_running_thread_is_marked_and_a_question_in_an_older_thread_is_quoted(self):
        now = 1_800_000_000_000
        state = {"agents": ["ccbot"], "threads": [
            {"n": 1, "id": "a", "title": "ACENTA dev", "agents": ["ccbot"], "status": "working", "at": now, "full": True,
             "log": [{"who": "ccbot", "text": "Done."}], "last": "Done."},
            {"n": 2, "id": "b", "title": "OA Bug 4", "agents": ["coder"], "status": "needs", "at": now - 3600_000, "full": False,
             "log": [{"who": "coder", "text": "Add the column?"}], "last": "Add the column?"},
            {"n": 3, "id": "c", "title": "Old notes", "agents": [], "status": "idle", "at": None, "full": False, "log": [], "last": ""}]}
        text = vc.context(state, now)
        assert "state: working (an agent is RUNNING here right now)" in text
        other = text.split("# OTHER THREADS")[1]
        assert "Thread 2: OA Bug 4 | agents: coder | state: needs | last activity: 60 minutes ago | last message: Add the column?" in other
        assert "- coder: Add the column?" not in text            # one line, not the conversation
        assert ("Asking the person something (state needs): thread 2 (OA Bug 4). An agent is running right now (state working): "
                "thread 1 (ACENTA dev). The person's message has no reply yet (state waiting): none.") in text
        assert "Thread 3: Old notes | agents: none | state: idle | last activity: never\n" in other + "\n"
        # she can still act on it
        assert vc.to_actions(state, [{"a": "show", "t": 2}]) == [{"action": "show", "target": "b"}]

    def test_ago(self):
        now = 1_800_000_000_000
        assert vc.ago(None, now) == "never"
        assert vc.ago(now - 30_000, now) == "just now"
        assert vc.ago(now - 55 * 60_000, now) == "55 minutes ago"
        assert vc.ago(now - 9 * 3600_000, now) == "9 hours ago"
        assert vc.ago(now - 5 * 86400_000, now) == "5 days ago"

    def test_the_thread_on_screen_is_named_again_at_the_end(self):
        state = {"agents": [], "focus": "b", "threads": [
            {"n": 1, "id": "a", "title": "OA Dev Mobile", "agents": [], "status": "done", "at": None, "full": True, "log": []},
            {"n": 2, "id": "b", "title": "OA Bug 4", "agents": [], "status": "needs", "at": None, "full": True, "log": []}]}
        text = vc.system_prompt(state, "en")
        assert text.rstrip().endswith("Name it by that title.")
        assert 'The thread ON SCREEN right now is thread 2, "OA Bug 4".' in text
        assert "ON SCREEN right now" not in vc.system_prompt({**state, "focus": None}, "en")

    def test_a_thread_is_found_by_what_its_messages_are_about(self):
        log = lambda text: [{"who": "ccbot", "text": text}]   # noqa: E731
        threads = [
            {"id": "a", "title": "FD arch", "log": log("The two-stream version of the full duplex model is training, epoch 3 of 5.")},
            {"id": "b", "title": "OA Bug 4", "log": log("Read state is stored per device. Add a last_read_at column?")},
            {"id": "c", "title": "Billing export", "log": log("Step 1 is finished and the notes are in the thread.")},
            {"id": "d", "title": "Docs refresh", "log": log("Step 2 is finished and the notes are in the thread.")},
            {"id": "e", "title": "Old", "log": None}]
        about = lambda text: [t["title"] for t in vc.about_threads(threads, text)]   # noqa: E731
        assert about("How is the full duplex model training going?") == ["FD arch"]
        assert about("did we decide about that read state column") == ["OA Bug 4"]
        assert about("what is the status of the thread, is it finished") == []      # words every thread uses
        assert about("") == []
