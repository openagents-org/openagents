"""Caps on creating workspaces: per signed-in user, and per IP when anonymous."""
import pytest

from app.models import Workspace
from app.services import workspace_limits
from tests.test_people_messaging import people  # noqa: F401


@pytest.fixture
def limits(monkeypatch):
    monkeypatch.setattr(workspace_limits, "ANON_WORKSPACES_PER_HOUR", 3)
    monkeypatch.setattr(workspace_limits, "MAX_WORKSPACES_PER_USER", 2)
    monkeypatch.setattr(workspace_limits.cache, "_lazy_client", lambda: None)
    workspace_limits._local.clear()


def create(client, headers=None):
    return client.post("/v1/workspaces", json={"name": "w"}, headers=headers or {})


def test_anonymous_creation_is_limited_per_ip(client, limits):
    ip_a = {"X-Forwarded-For": "203.0.113.5, 10.0.0.1"}
    for _ in range(3):
        assert create(client, ip_a).status_code == 200
    blocked = create(client, ip_a)
    assert blocked.status_code == 429
    assert blocked.json()["data"]["error_code"] == "workspace_rate_limited"
    # Another address is unaffected.
    assert create(client, {"X-Forwarded-For": "198.51.100.7"}).status_code == 200


def test_configured_client_ip_header_wins(client, limits, monkeypatch):
    monkeypatch.setattr(workspace_limits, "CLIENT_IP_HEADER", "cf-connecting-ip")
    for i in range(3):
        # A rotating X-Forwarded-For can't dodge the limit when the edge header is trusted.
        assert create(client, {"CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": f"1.1.1.{i}"}).status_code == 200
    assert create(client, {"CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": "1.1.1.99"}).status_code == 429


def test_signed_in_user_cap(client, db, workspace, people, limits):
    headers = {"Authorization": "Bearer mia"}
    owned_before = db.query(Workspace).filter(Workspace.creator_email == "mia@acme.test").count()
    for _ in range(2 - owned_before):
        assert create(client, headers).status_code == 200
    blocked = create(client, headers)
    assert blocked.status_code == 403
    assert blocked.json()["data"]["error_code"] == "workspace_limit_reached"
    # Signed-in users are not subject to the anonymous per-IP allowance.
    assert create(client, {"Authorization": "Bearer adam"}).status_code == 200


def test_archived_workspaces_do_not_count(client, db, workspace, people, limits):
    headers = {"Authorization": "Bearer vic"}
    for _ in range(2):
        assert create(client, headers).status_code == 200
    db.query(Workspace).filter(Workspace.creator_email == "vic@acme.test").update({"status": "archived"})
    db.commit()
    assert create(client, headers).status_code == 200


def test_zero_turns_limits_off(client, monkeypatch):
    monkeypatch.setattr(workspace_limits, "ANON_WORKSPACES_PER_HOUR", 0)
    for _ in range(5):
        assert create(client, {"X-Forwarded-For": "203.0.113.5"}).status_code == 200


def test_quota_reports_owned_against_the_cap(client, db, workspace, people, limits):
    headers = {"Authorization": "Bearer adam"}
    quota = client.get("/v1/account/workspace-quota", headers=headers).json()["data"]
    assert quota["limit"] == 2
    assert quota["canCreate"] is True
    for _ in range(2 - quota["owned"]):
        assert create(client, headers).status_code == 200
    full = client.get("/v1/account/workspace-quota", headers=headers).json()["data"]
    assert full == {"owned": 2, "limit": 2, "canCreate": False}
    # The same test the create applies.
    assert create(client, headers).status_code == 403


def test_quota_needs_a_sign_in(client):
    assert client.get("/v1/account/workspace-quota").status_code == 401
