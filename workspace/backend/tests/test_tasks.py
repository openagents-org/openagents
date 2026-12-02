import pytest
# -*- coding: utf-8 -*-
"""
Tests for the Kanban task board (/v1/tasks).

Covers the CRUD surface plus the assign flow (which spins up the hidden
`task:<id>` thread and kicks the agent off) and the human-unblock transition
in the workspace-mod progress hook.
"""

from sqlalchemy import select

from app.mods.workspace_mod import _handle_task_thread_progress
from app.models import Channel, KanbanTask, Workspace
from openagents.core.onm_events import Event


def _headers(workspace):
    return {"X-Workspace-Token": workspace["token"]}


def _create(client, workspace, **overrides):
    body = {"network": workspace["id"], "title": "Fix the login bug"}
    body.update(overrides)
    return client.post("/v1/tasks", json=body, headers=_headers(workspace))


class TestTaskCrud:
    def test_create_defaults_to_backlog(self, client, workspace):
        resp = _create(client, workspace)
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["status"] == "backlog"
        assert data["title"] == "Fix the login bug"
        assert data["assignee"] is None
        assert data["channel_name"] is None

    def test_create_requires_title_or_description(self, client, workspace):
        resp = _create(client, workspace, title="   ")
        assert resp.status_code != 200 or resp.json().get("code") != 0

    def test_untitled_task_derives_preview_from_description(self, client, workspace):
        resp = _create(
            client, workspace, title="",
            description="Fix the login redirect loop that users hit after resetting their password on mobile",
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["title"] == "Fix the login redirect loop that users hit…"
        # Short descriptions come through whole, no ellipsis.
        short = _create(client, workspace, title="", description="Update the README").json()["data"]
        assert short["title"] == "Update the README"

    def test_patch_cleared_title_rederives(self, client, workspace):
        task = _create(client, workspace, title="Old title", description="Ship the beta release notes").json()["data"]
        resp = client.patch(
            f"/v1/tasks/{task['id']}",
            json={"network": workspace["id"], "title": ""},
            headers=_headers(workspace),
        )
        assert resp.json()["data"]["title"] == "Ship the beta release notes"

    def test_list_returns_created(self, client, workspace):
        _create(client, workspace, title="A")
        _create(client, workspace, title="B")
        resp = client.get(f"/v1/tasks?network={workspace['id']}", headers=_headers(workspace))
        assert resp.status_code == 200, resp.text
        titles = {t["title"] for t in resp.json()["data"]["tasks"]}
        assert {"A", "B"} <= titles

    def test_patch_moves_column(self, client, workspace):
        task = _create(client, workspace).json()["data"]
        resp = client.patch(
            f"/v1/tasks/{task['id']}",
            json={"network": workspace["id"], "status": "todo", "priority": "high"},
            headers=_headers(workspace),
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["status"] == "todo"
        assert data["priority"] == "high"

    def test_delete_archives_thread(self, client, workspace, db):
        task = _create(client, workspace).json()["data"]
        client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"], "agent": "agent-alpha"},
            headers=_headers(workspace),
        )
        resp = client.delete(f"/v1/tasks/{task['id']}?network={workspace['id']}", headers=_headers(workspace))
        assert resp.status_code == 200, resp.text
        # Task gone; its channel archived.
        assert db.execute(select(KanbanTask).where(KanbanTask.id == task["id"])).scalar_one_or_none() is None
        channel = db.execute(
            select(Channel).where(Channel.name == f"task:{task['id']}")
        ).scalar_one_or_none()
        assert channel is not None and channel.status == "deleted"


class TestKnowledgeContext:
    def _seed_entry(self, db, workspace, slug="deploy-notes", title="Deploy notes"):
        from app.models import KnowledgeEntry
        entry = KnowledgeEntry(
            workspace_id=workspace["id"], slug=slug, title=title,
            created_by="human:user", status="active",
        )
        db.add(entry)
        db.commit()
        return entry

    def test_create_validates_knowledge_ids(self, client, workspace, db):
        entry = self._seed_entry(db, workspace)
        resp = _create(client, workspace, knowledge_ids=[entry.id, "bogus-id"])
        assert resp.status_code == 200, resp.text
        # The bogus id is silently dropped; the real one sticks.
        assert resp.json()["data"]["knowledge_ids"] == [entry.id]

    def test_update_clears_with_empty_list(self, client, workspace, db):
        entry = self._seed_entry(db, workspace)
        task = _create(client, workspace, knowledge_ids=[entry.id]).json()["data"]
        resp = client.patch(
            f"/v1/tasks/{task['id']}",
            json={"network": workspace["id"], "knowledge_ids": []},
            headers=_headers(workspace),
        )
        assert resp.json()["data"]["knowledge_ids"] == []

    def test_kickoff_references_knowledge_slugs(self, client, workspace, db):
        from app.models import EventRecord
        entry = self._seed_entry(db, workspace, slug="style-guide", title="Style guide")
        task = _create(client, workspace, assignee="agent-alpha", knowledge_ids=[entry.id]).json()["data"]
        client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"]},
            headers=_headers(workspace),
        )
        events = db.execute(
            select(EventRecord).where(
                EventRecord.target == f"channel/task:{task['id']}",
                EventRecord.type == "workspace.message.posted",
            )
        ).scalars().all()
        kickoff = next(e for e in events if "assigned this Kanban task" in ((e.payload or {}).get("content") or ""))
        content = kickoff.payload["content"]
        assert "@knowledge:style-guide" in content
        assert "Style guide" in content


class TestFileAttachments:
    def _seed_file(self, db, workspace, filename="bug.png"):
        from app.models import FileRecord
        f = FileRecord(
            workspace_id=workspace["id"], filename=filename, content_type="image/png",
            size=123, storage_key=f"{workspace['id']}/x/{filename}",
            uploaded_by="human:user", status="active",
        )
        db.add(f)
        db.commit()
        return f

    def test_create_validates_file_ids(self, client, workspace, db):
        f = self._seed_file(db, workspace)
        resp = _create(client, workspace, file_ids=[f.id, "bogus-id"])
        assert resp.status_code == 200, resp.text
        assert resp.json()["data"]["file_ids"] == [f.id]

    def test_kickoff_carries_attachments(self, client, workspace, db):
        from app.models import EventRecord
        f = self._seed_file(db, workspace, filename="screenshot.png")
        task = _create(client, workspace, assignee="agent-alpha", file_ids=[f.id]).json()["data"]
        client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"]},
            headers=_headers(workspace),
        )
        events = db.execute(
            select(EventRecord).where(
                EventRecord.target == f"channel/task:{task['id']}",
                EventRecord.type == "workspace.message.posted",
            )
        ).scalars().all()
        kickoff = next(e for e in events if "assigned this Kanban task" in ((e.payload or {}).get("content") or ""))
        atts = kickoff.payload.get("attachments") or []
        assert [a["file_id"] for a in atts] == [f.id]
        assert atts[0]["filename"] == "screenshot.png"
        assert atts[0]["content_type"] == "image/png"


class TestAssign:
    def test_assign_creates_thread_and_moves_in_progress(self, client, workspace, db):
        task = _create(client, workspace).json()["data"]
        resp = client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"], "agent": "agent-alpha"},
            headers=_headers(workspace),
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["assignee"] == "agent-alpha"
        assert data["status"] == "in_progress"
        assert data["channel_name"] == f"task:{task['id']}"

        # The hidden thread exists with the agent as master.
        channel = db.execute(
            select(Channel).where(Channel.name == f"task:{task['id']}")
        ).scalar_one_or_none()
        assert channel is not None
        assert channel.master_agent == "agent-alpha"

    def test_preassign_does_not_run(self, client, workspace, db):
        """Creating a task with an assignee records it but does NOT start work."""
        resp = _create(client, workspace, assignee="agent-alpha")
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["assignee"] == "agent-alpha"
        assert data["status"] == "backlog"     # not running
        assert data["channel_name"] is None    # no thread yet

    def test_run_falls_back_to_stored_assignee(self, client, workspace, db):
        """POST /assign with no agent runs the task's pre-set assignee."""
        task = _create(client, workspace, assignee="agent-alpha").json()["data"]
        resp = client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"]},   # no agent — use stored assignee
            headers=_headers(workspace),
        )
        assert resp.status_code == 200, resp.text
        data = resp.json()["data"]
        assert data["assignee"] == "agent-alpha"
        assert data["status"] == "in_progress"
        assert data["channel_name"] == f"task:{task['id']}"

    def test_assign_rejects_non_member(self, client, workspace):
        task = _create(client, workspace).json()["data"]
        resp = client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"], "agent": "ghost-agent"},
            headers=_headers(workspace),
        )
        # FORBIDDEN — either non-200 HTTP or a non-zero response code envelope.
        assert resp.status_code != 200 or resp.json().get("code") != 0


class TestProgressHook:
    """Exercise the workspace-mod hook directly.

    Going through POST /v1/events would schedule the push-fanout background
    task, which needs a real Postgres (unavailable in unit tests) — the same
    reason parts of test_events.py can't run locally. The hook is pure DB work,
    so we drive it in isolation.
    """

    def _setup_assigned(self, client, workspace, db):
        task = _create(client, workspace).json()["data"]
        client.post(
            f"/v1/tasks/{task['id']}/assign",
            json={"network": workspace["id"], "agent": "agent-alpha"},
            headers=_headers(workspace),
        )
        ws = db.execute(select(Workspace).where(Workspace.id == workspace["id"])).scalar_one()
        channel = db.execute(
            select(Channel).where(Channel.name == f"task:{task['id']}")
        ).scalar_one()
        return task, ws, channel

    def _event(self, channel_name, source, content):
        return Event(
            type="workspace.message.posted",
            source=source,
            target=f"channel/{channel_name}",
            payload={"content": content},
            metadata={},
        )

    def test_human_reply_unblocks_need_input(self, client, workspace, db):
        task, ws, channel = self._setup_assigned(client, workspace, db)

        # Simulate the agent having parked the card in Need Input.
        row = db.execute(select(KanbanTask).where(KanbanTask.id == task["id"])).scalar_one()
        row.status = "need_input"
        db.commit()

        _handle_task_thread_progress(
            self._event(channel.name, "human:user", "Use the staging database."),
            channel, "Use the staging database.", db, ws,
        )
        db.commit()

        db.expire_all()
        row = db.execute(select(KanbanTask).where(KanbanTask.id == task["id"])).scalar_one()
        assert row.status == "in_progress"

    def test_agent_reply_without_llm_stays_in_progress(self, client, workspace, db):
        # No router API key configured in tests → classifier falls back to
        # in_progress and the card must not crash or move.
        task, ws, channel = self._setup_assigned(client, workspace, db)

        _handle_task_thread_progress(
            self._event(channel.name, "openagents:agent-alpha", "Still working on it."),
            channel, "Still working on it.", db, ws,
        )
        db.commit()

        db.expire_all()
        row = db.execute(select(KanbanTask).where(KanbanTask.id == task["id"])).scalar_one()
        assert row.status == "in_progress"


class TestDedicatedTaskClassifier:
    """Task status uses the dedicated model first and the general router as backup."""

    def _clients(self, monkeypatch, dedicated=None, error=None, backup="status:done", backup_key="k"):
        from unittest.mock import MagicMock
        from app.config import config
        from app.mods import workspace_mod
        from app.services import message_router
        monkeypatch.setattr(config, "MESSAGE_ROUTER_MODEL", "routing-2b")
        monkeypatch.setattr(config, "MESSAGE_ROUTER_BASE_URL", "https://router.test/v1")
        monkeypatch.setattr(config, "MESSAGE_ROUTER_API_KEY", "k")
        primary = MagicMock()
        primary.with_options.return_value = primary
        if error:
            primary.chat.completions.create.side_effect = error
        else:
            primary.chat.completions.create.return_value = MagicMock(choices=[MagicMock(message=MagicMock(content=dedicated))])
        monkeypatch.setattr(message_router, "get_client", lambda *a: primary)
        general = MagicMock()
        general.chat.completions.create.return_value = MagicMock(choices=[MagicMock(message=MagicMock(content=backup))])
        monkeypatch.setattr(workspace_mod, "_get_router_api_key", lambda: backup_key)
        monkeypatch.setattr(workspace_mod, "_get_llm_client", lambda: (general, "openai"))
        monkeypatch.setattr(workspace_mod, "_get_router_model", lambda: "deepseek-v4.1-flash")
        return primary, general

    def _classify(self, content="All set. Which region should I deploy to, us-east or eu-west?"):
        from types import SimpleNamespace
        from app.mods.workspace_mod import _classify_task_progress
        task = SimpleNamespace(id="t1", title="Deploy the API", description="", channel_name="task:t1")
        ws = SimpleNamespace(id="00000000-0000-0000-0000-000000000000")
        from unittest.mock import MagicMock
        db = MagicMock()
        db.execute.return_value.scalars.return_value.all.return_value = []
        return _classify_task_progress(task, content, db, ws)

    def test_dedicated_answer_is_used(self, monkeypatch):
        primary, general = self._clients(monkeypatch, dedicated="status:need_input")
        assert self._classify() == "need_input"
        general.chat.completions.create.assert_not_called()
        assert "Which region" in primary.chat.completions.create.call_args.kwargs["messages"][0]["content"]

    @pytest.mark.parametrize("bad", [{"error": RuntimeError("offline")}, {"dedicated": "I think it's done"}, {"dedicated": ""}])
    def test_invalid_or_failed_dedicated_uses_backup(self, monkeypatch, bad):
        _, general = self._clients(monkeypatch, **bad)
        assert self._classify() == "done"
        general.chat.completions.create.assert_called_once()

    def test_no_backup_stays_in_progress(self, monkeypatch):
        _, general = self._clients(monkeypatch, error=RuntimeError("offline"), backup_key="")
        assert self._classify() == "in_progress"
        general.chat.completions.create.assert_not_called()

    def test_long_message_keeps_its_closing_question(self, monkeypatch):
        primary, _ = self._clients(monkeypatch, dedicated="status:need_input")
        self._classify("progress " * 300 + "Should I use the staging or production database?")
        prompt = primary.chat.completions.create.call_args.kwargs["messages"][0]["content"]
        assert "[...]" in prompt and "staging or production database?" in prompt


class TestIssueWork:
    def _issue(self, client, workspace):
        response = client.post(f"/v1/issues?network={workspace['id']}",
            json={"title": "Investigate activation", "description": "Find the root cause", "source": "human:owner@example.com"}, headers=_headers(workspace))
        assert response.status_code == 200, response.text
        return response.json()['data']

    def test_prepare_work_is_passive_and_scoped(self, client, workspace, db):
        from app.models import Issue, IssueThread
        issue = self._issue(client, workspace)
        response = _create(client, workspace, issue_id=issue['id'], assignee='agent-alpha')
        assert response.status_code == 200, response.text
        task = response.json()['data']
        assert task['issue_id'] == issue['id']
        assert task['status'] == 'backlog'
        assert task['channel_name'] is None
        assert db.get(Issue, issue['id']).status == 'open'
        assert db.execute(select(IssueThread).where(IssueThread.issue_id == issue['id'])).first() is None

    def test_run_links_conversation_without_closing_issue(self, client, workspace, db):
        from app.models import Issue, IssueThread, EventRecord
        issue = self._issue(client, workspace)
        task = _create(client, workspace, issue_id=issue['id'], assignee='agent-alpha').json()['data']
        response = client.post(f"/v1/tasks/{task['id']}/assign", json={'network':workspace['id']}, headers=_headers(workspace))
        assert response.status_code == 200, response.text
        channel = db.execute(select(Channel).where(Channel.name == f"task:{task['id']}")).scalar_one()
        assert db.get(IssueThread, (issue['id'], channel.id)) is not None
        from app.services.thread_agent_requests import issue_for_work
        assert issue_for_work(db, channel).id == issue['id']
        events = db.execute(select(EventRecord).where(EventRecord.target == f'channel/{channel.name}')).scalars().all()
        assert any('Find the root cause' in (event.payload or {}).get('content', '') for event in events)
        client.patch(f"/v1/tasks/{task['id']}", json={'network':workspace['id'], 'status':'done'}, headers=_headers(workspace))
        db.expire_all()
        assert db.get(Issue, issue['id']).status == 'open'
        # A rerun keeps one link to the working conversation.
        client.post(f"/v1/tasks/{task['id']}/assign", json={'network':workspace['id']}, headers=_headers(workspace))
        assert len(db.execute(select(IssueThread).where(IssueThread.issue_id == issue['id'])).all()) == 1

    def test_rejects_issue_from_another_workspace(self, client, workspace, db):
        from app.models import Issue
        other = Workspace(name='Other', slug='other-issue-work', password_hash='other-token')
        db.add(other)
        db.flush()
        issue = Issue(workspace_id=other.id, title='Private context', created_by='human:owner')
        db.add(issue)
        db.commit()
        response = _create(client, workspace, issue_id=issue.id)
        assert response.status_code == 404
        assert db.execute(select(KanbanTask).where(KanbanTask.issue_id == issue.id)).first() is None

    def test_closed_issue_cannot_start_work(self, client, workspace, db):
        from app.models import Issue
        issue = self._issue(client, workspace)
        task = _create(client, workspace, issue_id=issue['id'], assignee='agent-alpha').json()['data']
        db.get(Issue, issue['id']).status = 'closed'
        db.commit()
        response = client.post(f"/v1/tasks/{task['id']}/assign", json={'network': workspace['id']}, headers=_headers(workspace))
        assert response.status_code != 200
        db.expire_all()
        assert db.get(KanbanTask, task['id']).channel_name is None

    def test_issue_work_respects_agent_sharing(self, client, workspace, db, monkeypatch):
        from app import access
        from app.models import User, WorkspaceMembership, WorkspaceMember
        user = User(email='viewer@acme.test', display_name='Viewer')
        db.add(user)
        db.flush()
        db.add(WorkspaceMembership(workspace_id=workspace['id'], user_id=user.id, role='member'))
        db.add(WorkspaceMember(workspace_id=workspace['id'], agent_name='private-agent', owner_email='owner@acme.test', status='online'))
        db.commit()
        monkeypatch.setattr(access, 'verify_identity_claims', lambda token: {'provider':'firebase', 'email':user.email, 'firebase_uid':user.email, 'apple_sub':None, 'display_name':'Viewer'})
        issue = self._issue(client, workspace)
        task = _create(client, workspace, issue_id=issue['id'], assignee='private-agent').json()['data']
        response = client.post(f"/v1/tasks/{task['id']}/assign", json={'network':workspace['id'], 'source':'human:owner@acme.test'}, headers={'Authorization':'Bearer viewer'})
        assert response.status_code == 403, response.text
        db.expire_all()
        assert db.get(KanbanTask, task['id']).channel_name is None
