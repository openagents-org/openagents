# -*- coding: utf-8 -*-
"""API credits campaign — milestone engine tests with a mocked gateway."""

import uuid
from datetime import datetime, timezone
from unittest.mock import patch, MagicMock

import pytest

from app.config import config
from app.models import (
    CampaignAccount,
    CampaignGrant,
    EventRecord,
    Node,
    User,
    Workspace,
    WorkspaceMember,
    WorkspaceMembership,
)
from app.services import campaign


def _mk_user(db, email="u@example.com", verified=True):
    # Credits require a verified address (2026-09-20); tests default to one.
    user = User(id=str(uuid.uuid4()), email=email,
                email_verified_at=datetime.now(timezone.utc) if verified else None)
    db.add(user)
    db.commit()
    return user


def _mk_workspace(db, user, device=True):
    """A workspace owned by `user`. By default it has a registered launcher
    device, like a real user's (decision 2026-11-07: agents with nothing real
    behind them don't count); pass device=False to model an API-only setup."""
    ws = Workspace(id=str(uuid.uuid4()), slug=uuid.uuid4().hex[:8], name="My Workspace")
    db.add(ws)
    db.add(WorkspaceMembership(workspace_id=ws.id, user_id=user.id, role="owner"))
    if device:
        db.add(Node(workspace_id=ws.id, node_key=uuid.uuid4().hex, hostname="dev-laptop", owner_email=user.email))
    db.commit()
    return ws


def _mk_member(db, ws, name, agent_type, server_host=None, working_dir=None):
    db.add(WorkspaceMember(workspace_id=str(ws.id), agent_name=name, agent_type=agent_type,
                           server_host=server_host, working_dir=working_dir))
    db.commit()


def _mk_message(db, ws, source, eid=None):
    db.add(EventRecord(
        id=eid or str(uuid.uuid4()), network_id=str(ws.id),
        type="workspace.message.posted", source=source, target="channel/x",
        payload={}, timestamp=0,
    ))
    db.commit()


class _NoCloseSession:
    """Hooks close their session; tests share one — make close a no-op."""

    def __init__(self, s):
        self._s = s

    def __getattr__(self, name):
        return getattr(self._s, name)

    def close(self):
        pass


@pytest.fixture
def campaign_on(monkeypatch):
    monkeypatch.setattr(config, "CAMPAIGN_ENABLED", True)
    monkeypatch.setattr(config, "CAMPAIGN_GATEWAY_MASTER_KEY", "test-master")
    # Most tests here use @example.com; the common-mailbox restriction has its
    # own tests below (mailbox_on) and is off for everything else.
    monkeypatch.setattr(config, "CAMPAIGN_ALLOWED_EMAIL_DOMAINS", "")


@pytest.fixture
def mailbox_on(monkeypatch):
    monkeypatch.setattr(config, "CAMPAIGN_ALLOWED_EMAIL_DOMAINS", "gmail.com,qq.com,163.com,outlook.com")


@pytest.fixture
def gateway(monkeypatch):
    """Mock httpx against the gateway; records grant calls."""
    calls = []

    def fake_post(url, json=None, headers=None, timeout=None):
        resp = MagicMock()
        resp.status_code = 200
        resp.raise_for_status = lambda: None
        if url.endswith("/admin/keys"):
            resp.json = lambda: {"api_key": "sk-demo-test", "cost_limit_usd": 5.0}
        else:  # /admin/credits
            calls.append(json)
            resp.json = lambda: {"new_limit_usd": 25.0, "already_applied": False}
        return resp

    def fake_get(url, params=None, headers=None, timeout=None):
        resp = MagicMock()
        resp.raise_for_status = lambda: None
        resp.json = lambda: [{"id": 42, "cost_usd_used": 0.0, "cost_limit_usd": 5.0, "is_active": True}]
        return resp

    monkeypatch.setattr(campaign.httpx, "post", fake_post)
    monkeypatch.setattr(campaign.httpx, "get", fake_get)
    return calls


def test_disabled_is_total_noop(db):
    user = _mk_user(db)
    assert campaign.ensure_account(db, user) is None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False


def test_ensure_account_mints_key_and_signup_grant(db, campaign_on, gateway):
    user = _mk_user(db)
    acct = campaign.ensure_account(db, user)
    assert acct is not None and acct.api_key == "sk-demo-test" and acct.gateway_key_id == 42
    grants = db.query(CampaignGrant).filter_by(user_id=user.id).all()
    assert [g.milestone for g in grants] == ["signup"]
    assert campaign.total_granted(db, user.id) == 5.0
    # Second call reuses, doesn't duplicate.
    assert campaign.ensure_account(db, user).user_id == acct.user_id
    assert db.query(CampaignAccount).count() == 1


def test_grant_is_idempotent_and_capped(db, campaign_on, gateway):
    user = _mk_user(db)
    campaign.ensure_account(db, user)
    assert campaign.grant(db, user.id, "first_agent", 20.0) is True
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False  # replay
    assert campaign.total_granted(db, user.id) == 25.0
    # Cap: a grant that would exceed CAMPAIGN_TOTAL_CAP_USD is refused.
    assert campaign.grant(db, user.id, "huge", 999.0) is False


def test_agent_joined_milestones(db, campaign_on, gateway):
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    campaign.ensure_account(db, user)

    # Cloud agents (incl. Yumi) never count.
    _mk_member(db, ws, "yumi", "cloud:openagents")
    campaign.on_agent_joined(str(ws.id), "cloud:openagents")
    _mk_member(db, ws, "gpt-cloud", "cloud:openai")
    campaign.on_agent_joined(str(ws.id), "cloud:openai")
    assert campaign.total_granted(db, user.id) == 5.0

    with patch.object(campaign, "SessionLocal", lambda: _NoCloseSession(db)):
        _mk_member(db, ws, "claude-1", "claude")
        campaign.on_agent_joined(str(ws.id), "claude")
        assert campaign.total_granted(db, user.id) == 25.0  # +first_agent

        # Same type again — no second_agent.
        _mk_member(db, ws, "claude-2", "claude")
        campaign.on_agent_joined(str(ws.id), "claude")
        assert campaign.total_granted(db, user.id) == 25.0

        # A different type unlocks second_agent.
        _mk_member(db, ws, "codex-1", "codex")
        campaign.on_agent_joined(str(ws.id), "codex")
        assert campaign.total_granted(db, user.id) == 35.0


def test_conversation_and_daily_milestones(db, campaign_on, gateway):
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    campaign.ensure_account(db, user)
    _mk_member(db, ws, "claude-1", "claude")
    _mk_member(db, ws, "codex-1", "codex")

    with patch.object(campaign, "SessionLocal", lambda: _NoCloseSession(db)):
        # Agent reply with NO prior human message → nothing (greeting spam guard).
        _mk_message(db, ws, "openagents:claude-1")
        campaign.on_agent_message(str(ws.id), "openagents:claude-1")
        assert campaign.total_granted(db, user.id) == 5.0

        # Human speaks, agent replies → first_conversation + daily.
        _mk_message(db, ws, "human:maya@example.com")
        campaign.on_agent_message(str(ws.id), "openagents:claude-1")
        milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
        assert "first_conversation" in milestones
        assert any(m.startswith("daily:") for m in milestones)
        total_after = campaign.total_granted(db, user.id)  # 5 + 10 + 10

        # Same day again → no double daily.
        campaign.on_agent_message(str(ws.id), "openagents:claude-1")
        assert campaign.total_granted(db, user.id) == total_after

        # Second agent TYPE responds → second_agent_response.
        _mk_message(db, ws, "openagents:codex-1")
        campaign.on_agent_message(str(ws.id), "openagents:codex-1")
        milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
        assert "second_agent_response" in milestones


def test_status_payload_shape(db, campaign_on, gateway):
    user = _mk_user(db)
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True
    assert payload["apiKey"] == "sk-demo-test"
    assert payload["totalGrantedUsd"] == 5.0
    assert {m["key"] for m in payload["milestones"]} == set(campaign.MILESTONE_AMOUNTS)
    assert payload["daily"]["daysGranted"] == 0
    assert payload["usage"]["costLimitUsd"] == 5.0


def test_reconcile_heals_missed_hooks(db, campaign_on, gateway):
    """Agents that joined via WebSocket (or pre-launch) never fired the REST
    hooks — a status fetch must still grant everything the DB proves."""
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    campaign.ensure_account(db, user)

    # Members + messages exist, but NO hooks ever fired (the bug report).
    _mk_member(db, ws, "codexbot", "codex")
    _mk_member(db, ws, "claude2", "claude")
    _mk_message(db, ws, "human:raphael@example.com")
    _mk_message(db, ws, "openagents:codexbot")
    _mk_message(db, ws, "openagents:claude2")
    assert campaign.total_granted(db, user.id) == 5.0  # signup only

    campaign.reconcile(db, user.id)
    milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
    assert {"first_agent", "second_agent", "first_conversation", "second_agent_response"} <= milestones
    # Messages carry timestamp=0 (not today) → no daily grant from reconcile.
    assert not any(m.startswith("daily:") for m in milestones)
    # 5 + 20 + 10 + 10 + 5
    assert campaign.total_granted(db, user.id) == 50.0

    # Idempotent: a second sweep changes nothing.
    campaign.reconcile(db, user.id)
    assert campaign.total_granted(db, user.id) == 50.0


def test_reconcile_grants_daily_for_todays_reply(db, campaign_on, gateway):
    import time as _time
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    campaign.ensure_account(db, user)
    _mk_member(db, ws, "codexbot", "codex")
    _mk_message(db, ws, "human:raphael@example.com")
    # An agent reply stamped NOW (today) → reconcile also grants the daily.
    db.add(EventRecord(
        id=str(uuid.uuid4()), network_id=str(ws.id),
        type="workspace.message.posted", source="openagents:codexbot",
        target="channel/x", payload={}, timestamp=int(_time.time() * 1000),
    ))
    db.commit()
    campaign.reconcile(db, user.id)
    milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
    assert "first_conversation" in milestones
    assert any(m.startswith("daily:") for m in milestones)


def test_cloud_agents_never_count(db, campaign_on, gateway):
    """Cloud agents don't qualify for any milestone — joins, replies, or
    reconcile (confirmed 2026-08-23)."""
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    campaign.ensure_account(db, user)
    _mk_member(db, ws, "claude-cloud", "cloud:anthropic")
    _mk_member(db, ws, "gemini-cloud", "cloud:google")
    _mk_message(db, ws, "human:maya@example.com")
    _mk_message(db, ws, "openagents:claude-cloud")

    with patch.object(campaign, "SessionLocal", lambda: _NoCloseSession(db)):
        campaign.on_agent_joined(str(ws.id), "cloud:anthropic")
        campaign.on_agent_message(str(ws.id), "openagents:claude-cloud")
    campaign.reconcile(db, user.id)

    milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
    assert milestones == {"signup"}


def test_pilot_bonus_does_not_consume_the_ladder_cap(db, campaign_on, gateway):
    """A $300 pilot row must not freeze the $100 onboarding ladder — the user
    is meant to end at $100 + $300 = $400 (regression: 2026-09-18)."""
    user = _mk_user(db)
    campaign.ensure_account(db, user)                                   # signup $5
    assert campaign.grant(db, user.id, "pilot", 300.0, ignore_cap=True) is True
    assert campaign.total_granted(db, user.id) == 305.0
    assert campaign.ladder_total(db, user.id) == 5.0
    # Ladder and daily grants still flow after the pilot bonus…
    assert campaign.grant(db, user.id, "first_agent", 20.0) is True
    assert campaign.grant(db, user.id, "daily:2026-09-17", 10.0) is True
    assert campaign.ladder_total(db, user.id) == 35.0
    # …and the cap still applies to the ladder on its own.
    assert campaign.grant(db, user.id, "huge", 70.0) is False           # 35 + 70 > 100
    assert campaign.grant(db, user.id, "fits", 65.0) is True            # 35 + 65 = 100
    assert campaign.grant(db, user.id, "daily:2026-09-18", 10.0) is False
    assert campaign.total_granted(db, user.id) == 400.0


def test_status_reports_ladder_and_pilot_separately(db, campaign_on, gateway):
    user = _mk_user(db)
    campaign.ensure_account(db, user)
    payload = campaign.status_payload(db, user)
    assert payload["totalGrantedUsd"] == 5.0 and payload["grandTotalUsd"] == 5.0
    assert payload["pilot"] is None
    assert campaign.grant(db, user.id, "pilot", 300.0, ignore_cap=True) is True
    payload = campaign.status_payload(db, user)
    assert payload["totalGrantedUsd"] == 5.0            # the checklist figure stays ladder-only
    assert payload["grandTotalUsd"] == 305.0
    assert payload["pilot"]["amountUsd"] == 300.0 and payload["pilot"]["grantedAt"]


# ---------------------------------------------------------------------------
# Anti-farming gates (2026-09-20 incident)
# ---------------------------------------------------------------------------

def test_unverified_email_gets_the_signup_credit_then_waits(db, campaign_on, gateway):
    """Decision 2026-09-20: the key and the $5 signup credit arrive without
    verification; every further reward waits for it."""
    user = _mk_user(db, "new@example.com", verified=False)
    assert campaign.ensure_account(db, user) is not None          # key minted, signup $5
    assert campaign.total_granted(db, user.id) == 5.0
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False   # 5 + 20 > 5 → wait
    assert campaign.grant(db, user.id, "tiny", 1.0) is False           # even $1 more waits
    assert campaign.grant(db, user.id, "pilot", 300.0, ignore_cap=True) is False  # never for unverified
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True and payload["requiresEmailVerification"] is True
    assert payload["apiKey"] == "sk-demo-test" and payload["email"] == "new@example.com"
    assert payload["unverifiedAllowanceUsd"] == 5.0 and payload["totalGrantedUsd"] == 5.0
    assert [m["key"] for m in payload["milestones"]]              # the checklist is still there
    # Verification unlocks the rest on the next status fetch.
    user.email_verified_at = datetime.now(timezone.utc)
    db.commit()
    payload = campaign.status_payload(db, user)
    assert "requiresEmailVerification" not in payload
    assert campaign.grant(db, user.id, "first_agent", 20.0) is True


def test_allowance_zero_means_nothing_before_verification(db, campaign_on, gateway, monkeypatch):
    monkeypatch.setattr(config, "CAMPAIGN_UNVERIFIED_ALLOWANCE_USD", 0.0)
    user = _mk_user(db, "strict@example.com", verified=False)
    assert campaign.ensure_account(db, user) is None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    payload = campaign.status_payload(db, user)
    assert payload["requiresEmailVerification"] is True and payload["apiKey"] is None
    assert gateway == []


def test_legacy_unverified_account_stops_earning(db, campaign_on, gateway):
    """An account minted before the gate keeps its key but earns nothing more
    until the address is verified."""
    user = _mk_user(db, "legacy@example.com", verified=False)
    db.add(CampaignAccount(user_id=user.id, gateway_key_id=7, api_key="sk-legacy"))
    db.add(CampaignGrant(user_id=user.id, milestone="signup", amount_usd=5.0))
    db.commit()
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    payload = campaign.status_payload(db, user)
    assert payload["requiresEmailVerification"] is True and payload["apiKey"] == "sk-legacy"


@pytest.mark.parametrize("email", [
    "bot@000-webmail.myhome-server.de",   # the farm domain (blocklist)
    "bot@deep.sub.myhome-server.de",      # parent-domain match
    "bot@mailinator.com",                 # disposable pattern
    "bot@grr.la",
])
def test_blocked_domains_are_invisible_to_the_campaign(db, campaign_on, gateway, email):
    user = _mk_user(db, email)  # verified — still blocked
    assert campaign.email_blocked(email) is True
    assert campaign.ensure_account(db, user) is None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    assert campaign.status_payload(db, user) == {"enabled": False}
    assert gateway == []


@pytest.mark.parametrize("email", ["a@gmail.com", "b@qq.com", "c@163.com", "d@company.co.uk", "e@canada.com"])
def test_ordinary_domains_are_not_blocked(email):
    assert campaign.email_blocked(email) is False


def test_verified_claim_stamps_the_user(db):
    from app.access import get_or_create_user
    u = get_or_create_user(db, {"email": "g@example.com", "firebase_uid": "uid1", "email_verified": True})
    assert u.email_verified_at is not None
    stamped = u.email_verified_at
    # An unverified token later (e.g. the China session path) never un-verifies.
    u2 = get_or_create_user(db, {"email": "g@example.com", "email_verified": False})
    assert u2.id == u.id and u2.email_verified_at == stamped
    # Unverified first sign-in → no stamp; verified later → stamped then.
    v = get_or_create_user(db, {"email": "p@example.com", "firebase_uid": "uid2"})
    assert v.email_verified_at is None
    v = get_or_create_user(db, {"email": "p@example.com", "oa_email_verified": True, "email_verified": True})
    assert v.email_verified_at is not None


def test_unverified_user_is_synced_from_the_account_api(db, campaign_on, gateway, monkeypatch):
    """A session that predates the handoff claim: openagents.org says the
    address is confirmed → stamp and proceed; says no → still walled."""
    user = _mk_user(db, "old-session@example.com", verified=False)
    answers = {"email": "old-session@example.com", "email_verified": False}
    calls = []
    real_get = campaign.httpx.get

    def fake_get(url, params=None, headers=None, timeout=None):
        if url.endswith("/v1/me"):
            calls.append(headers.get("Authorization"))
            resp = MagicMock(); resp.status_code = 200; resp.json = lambda: {"data": dict(answers)}
            return resp
        return real_get(url, params=params, headers=headers, timeout=timeout)

    monkeypatch.setattr(campaign.httpx, "get", fake_get)
    assert campaign.sync_email_verification(db, user, "tok-1") is False
    assert user.email_verified_at is None and campaign.ineligible_reason(user) == "unverified"
    answers["email_verified"] = True
    assert campaign.sync_email_verification(db, user, "tok-1") is True
    assert user.email_verified_at is not None and campaign.ineligible_reason(user) is None
    assert calls == ["Bearer tok-1", "Bearer tok-1"]
    # A mismatched email never stamps (token for someone else).
    other = _mk_user(db, "someone-else@example.com", verified=False)
    assert campaign.sync_email_verification(db, other, "tok-2") is False
    assert other.email_verified_at is None


def _session_bearer(email):
    from app import firebase_auth
    if not config.WORKSPACE_SESSION_SECRET:
        config.WORKSPACE_SESSION_SECRET = "test-session-secret-at-least-32-bytes"   # conftest restores it
    token, _ = firebase_auth.mint_workspace_session(
        {"email": email, "firebase_uid": "oaweb:abc", "display_name": None, "email_verified": False})
    return token


def test_verification_done_after_sign_in_is_picked_up_on_a_workspace_session(db, monkeypatch):
    """Someone signs up, signs in, THEN clicks the link in their inbox. Their
    browser holds a workspace session, which openagents.org cannot read: the
    backend asks with a token it makes for that account."""
    user = _mk_user(db, "late-click@example.com", verified=False)
    user.firebase_uid = "oaweb:abc"
    db.commit()
    bearer = _session_bearer(user.email)
    asked = []

    def fake_get(url, params=None, headers=None, timeout=None):
        asked.append(headers.get("Authorization"))
        resp = MagicMock()
        ok = headers.get("Authorization") == "Bearer made-here"
        resp.status_code = 200 if ok else 401
        resp.json = lambda: {"data": {"email": "late-click@example.com", "email_verified": True}}
        return resp

    monkeypatch.setattr(campaign.httpx, "get", fake_get)
    made = []
    monkeypatch.setattr(campaign, "_account_id_token", lambda u: made.append(u.id) or "made-here")
    campaign._account_asks.clear()
    assert campaign.sync_email_verification(db, user, bearer) is True
    assert user.email_verified_at is not None
    assert asked == ["Bearer made-here"] and made == [user.id]   # the session itself is never sent out


def test_a_polling_page_makes_one_account_token_per_window(db, monkeypatch):
    user = _mk_user(db, "not-yet@example.com", verified=False)
    bearer = _session_bearer(user.email)
    made = []
    monkeypatch.setattr(campaign, "_account_id_token", lambda u: made.append(u.id) or "made-here")

    def fake_get(url, params=None, headers=None, timeout=None):
        resp = MagicMock(); resp.status_code = 200
        resp.json = lambda: {"data": {"email": "not-yet@example.com", "email_verified": False}}
        return resp

    monkeypatch.setattr(campaign.httpx, "get", fake_get)
    campaign._account_asks.clear()
    for _ in range(3):
        assert campaign.sync_email_verification(db, user, bearer) is False
    assert len(made) == 1
    # No way to make a token here (self-hosted, Apple sign-in): nothing is asked, nothing breaks.
    campaign._account_asks.clear()
    monkeypatch.setattr(campaign, "_account_id_token", lambda u: None)
    assert campaign.sync_email_verification(db, user, bearer) is False


def test_account_token_names_the_address_for_an_email_password_account(db, monkeypatch):
    from app import firebase_auth
    import firebase_admin.auth as fb_auth

    user = _mk_user(db, "pw@example.com", verified=False)
    assert campaign._account_id_token(user) is None            # no uid: nothing to sign for
    user.firebase_uid = "oaweb:abc"
    monkeypatch.setattr(campaign.config, "FIREBASE_CREDENTIALS_JSON", "{}")
    monkeypatch.setattr(campaign.config, "FIREBASE_WEB_API_KEY", "web-key")
    monkeypatch.setattr(firebase_auth, "_init_firebase", lambda: True)
    signed = []
    monkeypatch.setattr(fb_auth, "create_custom_token", lambda uid, claims=None: signed.append((uid, claims)) or b"custom")

    def fake_post(url, params=None, json=None, headers=None, timeout=None):
        assert json["token"] == "custom" and params == {"key": "web-key"}
        resp = MagicMock(); resp.status_code = 200; resp.json = lambda: {"idToken": "id-1"}
        return resp

    monkeypatch.setattr(campaign.httpx, "post", fake_post)
    assert campaign._account_id_token(user) == "id-1"
    user.firebase_uid = "google-uid-1"                           # a Firebase record carries its own address
    assert campaign._account_id_token(user) == "id-1"
    assert signed == [("oaweb:abc", {"email": "pw@example.com"}), ("google-uid-1", None)]


def test_resend_goes_through_the_backend(client, db, monkeypatch):
    user = _mk_user(db, "resend@example.com", verified=False)
    bearer = _session_bearer(user.email)
    monkeypatch.setattr(campaign, "_account_id_token", lambda u: "made-here")
    answers = {"status": 200, "data": {"email": "resend@example.com", "email_verified": False, "sent": True}}
    calls = []

    def fake_post(url, params=None, json=None, headers=None, timeout=None):
        calls.append((url.rsplit("/v1/", 1)[-1], headers.get("Authorization")))
        resp = MagicMock(); resp.status_code = answers["status"]; resp.json = lambda: {"data": dict(answers["data"])}
        return resp

    monkeypatch.setattr(campaign.httpx, "post", fake_post)
    auth = {"Authorization": f"Bearer {bearer}"}
    r = client.post("/v1/campaign/resend-verification", headers=auth)
    assert r.status_code == 200 and r.json()["data"] == {"sent": True, "email_verified": False}
    assert calls == [("auth/resend-verification", "Bearer made-here")]
    answers["status"] = 429                                       # one went out a moment ago
    assert client.post("/v1/campaign/resend-verification", headers=auth).json()["data"]["sent"] is True
    answers["status"] = 500
    assert client.post("/v1/campaign/resend-verification", headers=auth).status_code == 500
    # Already confirmed over there: say so and stamp the user.
    answers.update(status=200, data={"email": "resend@example.com", "email_verified": True, "sent": False})
    assert client.post("/v1/campaign/resend-verification", headers=auth).json()["data"] == {"sent": False, "email_verified": True}
    db.refresh(user)
    assert user.email_verified_at is not None
    assert client.post("/v1/campaign/resend-verification").status_code == 401


def test_email_blocked_catches_hyphenated_tempmail_and_dedyn():
    from app.services.campaign import email_blocked
    assert email_blocked("ahanson317@temp-mail-free.dedyn.io")   # 2026-09-21 farm: regex missed "temp-mail-<suffix>"
    assert email_blocked("x@anything.dedyn.io")
    assert not email_blocked("someone@gmail.com")
    assert not email_blocked("dev@template-mail.co")  # "template" must not trip the temp-mail rule


# --- Common-mailbox restriction (decision 2026-10-08) ------------------------

def test_default_allowlist_covers_the_big_providers():
    # No fixture: this is the shipped default (tests run without the env var).
    default = {d.strip() for d in config.CAMPAIGN_ALLOWED_EMAIL_DOMAINS.split(",")}
    for d in ("gmail.com", "qq.com", "163.com", "outlook.com", "icloud.com", "privaterelay.appleid.com"):
        assert d in default


@pytest.mark.parametrize("email", ["a@gmail.com", "B@QQ.COM", "c@163.com", "d@outlook.com"])
def test_common_mailboxes_are_allowed(mailbox_on, email):
    assert campaign.mailbox_allowed(email) is True


@pytest.mark.parametrize("email", [
    "x8k2m1q9zt@sportcornwall.org",   # catch-all farm domain (sweep 2026-10-08)
    "jane@company.co.uk",              # real company address: product yes, credits no
    "a@mail.gmail.com.evil.io",        # look-alike is not an exact match
    "a@sub.gmail.com",                 # subdomains do not inherit
    "no-at-sign",
])
def test_other_mailboxes_are_not_allowed(mailbox_on, email):
    assert campaign.mailbox_allowed(email) is False


def test_empty_allowlist_turns_the_restriction_off(monkeypatch):
    monkeypatch.setattr(config, "CAMPAIGN_ALLOWED_EMAIL_DOMAINS", "")
    assert campaign.mailbox_allowed("anyone@company.co.uk") is True


def test_uncommon_mailbox_gets_no_key_no_grants_and_no_campaign(db, campaign_on, mailbox_on, gateway):
    user = _mk_user(db, "farm1@sportcornwall.org")  # verified, not blocklisted
    assert campaign.email_blocked(user.email) is False
    assert campaign.ineligible_reason(user) == "uncommon_mailbox"
    assert campaign.ensure_account(db, user) is None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    assert campaign.status_payload(db, user) == {"enabled": False}
    assert gateway == []


def test_common_mailbox_still_earns(db, campaign_on, mailbox_on, gateway):
    user = _mk_user(db, "real.person@gmail.com")
    assert campaign.ineligible_reason(user) is None
    assert campaign.ensure_account(db, user) is not None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is True


def test_existing_key_on_uncommon_mailbox_stays_visible_but_stops_earning(db, campaign_on, mailbox_on, gateway):
    user = _mk_user(db, "dev@company.co.uk")
    db.add(CampaignAccount(user_id=user.id, gateway_key_id=7, api_key="sk-existing"))
    db.add(CampaignGrant(user_id=user.id, milestone="signup", amount_usd=5.0))
    db.commit()
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True and payload["apiKey"] == "sk-existing"
    assert payload["totalGrantedUsd"] == 5.0
    assert gateway == []


def test_unverified_common_mailbox_keeps_the_verify_flow(db, campaign_on, mailbox_on, gateway):
    user = _mk_user(db, "new@gmail.com", verified=False)
    assert campaign.ineligible_reason(user) == "unverified"


# --- One credit account per mailbox (decision 2026-10-10) --------------------

@pytest.mark.parametrize("email,canon", [
    ("andreaswegerer72344+oamuz3jdg3@outlook.com", "andreaswegerer72344@outlook.com"),
    ("Andreas+X@Outlook.com", "andreas@outlook.com"),
    ("s.s.bv.c.sja.wh.ga.kav.f@gmail.com", "ssbvcsjawhgakavf@gmail.com"),
    ("first.last+promo@googlemail.com", "firstlast@gmail.com"),
    ("first.last@outlook.com", "first.last@outlook.com"),   # dots only matter on Gmail
    ("plain@qq.com", "plain@qq.com"),
    ("+onlytag@gmail.com", None),
    ("no-at-sign", None),
])
def test_canonical_mailbox(email, canon):
    assert campaign.canonical_mailbox(email) == canon


def test_plus_alias_of_a_credited_mailbox_gets_no_key(db, campaign_on, gateway):
    first = _mk_user(db, "andreaswegerer72344@outlook.com")
    assert campaign.ensure_account(db, first) is not None
    alias = _mk_user(db, "andreaswegerer72344+oa77@outlook.com")
    assert campaign.mailbox_taken(db, alias) is True
    assert campaign.ensure_account(db, alias) is None
    assert campaign.grant(db, alias.id, "first_agent", 20.0) is False
    assert campaign.status_payload(db, alias) == {"enabled": False}


def test_gmail_dot_alias_of_a_credited_mailbox_gets_no_key(db, campaign_on, gateway):
    first = _mk_user(db, "ssbvcsjawhgakavf@gmail.com")
    assert campaign.ensure_account(db, first) is not None
    alias = _mk_user(db, "s.s.bv.c.sja.wh.ga.kav.f@googlemail.com")
    assert campaign.ensure_account(db, alias) is None


def test_first_dotted_gmail_still_earns_when_the_plain_address_never_signed_up(db, campaign_on, gateway):
    # Dots alone are still fine for the first account on an inbox. A "+tag"
    # address no longer earns at all (decision 2026-11-02, see below).
    alias = _mk_user(db, "some.one@gmail.com")
    assert campaign.mailbox_taken(db, alias) is False
    assert campaign.ensure_account(db, alias) is not None


def test_different_mailboxes_are_independent(db, campaign_on, gateway):
    a = _mk_user(db, "alice@outlook.com")
    assert campaign.ensure_account(db, a) is not None
    for other in ("alice@gmail.com", "alicia@outlook.com", "a.lice@outlook.com"):
        u = _mk_user(db, other)
        assert campaign.mailbox_taken(db, u) is False, other


def test_an_existing_key_is_never_taken_away(db, campaign_on, gateway):
    # Two aliases that both already hold keys (minted before this rule):
    # neither loses its key or its view.
    a = _mk_user(db, "dup@outlook.com")
    b = _mk_user(db, "dup+2@outlook.com")
    db.add(CampaignAccount(user_id=a.id, gateway_key_id=1, api_key="sk-a"))
    db.add(CampaignAccount(user_id=b.id, gateway_key_id=2, api_key="sk-b"))
    db.commit()
    assert campaign.ensure_account(db, b).api_key == "sk-b"
    assert campaign.status_payload(db, b)["apiKey"] == "sk-b"


@pytest.mark.parametrize("reply_today", [False, True])
def test_reconcile_completed_lifetime_only_checks_today(db, campaign_on, gateway, monkeypatch, reply_today):
    user = _mk_user(db)
    campaign.ensure_account(db, user)
    for key in ("first_agent", "second_agent", "first_conversation", "second_agent_response"):
        assert campaign.grant(db, user.id, key, campaign.MILESTONE_AMOUNTS[key])
    connected = MagicMock(side_effect=AssertionError("Completed agent milestones must not be rechecked"))
    human = MagicMock(side_effect=AssertionError("Completed conversations must not be rescanned"))
    responding = MagicMock(return_value={"codex"} if reply_today else set())
    monkeypatch.setattr(campaign, "_connected_agent_types", connected)
    monkeypatch.setattr(campaign, "_human_spoke_in_owned", human)
    monkeypatch.setattr(campaign, "_responding_agent_types", responding)

    campaign.reconcile(db, user.id)

    connected.assert_not_called()
    human.assert_not_called()
    responding.assert_called_once()
    midnight = int(datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)
    assert responding.call_args.kwargs == {"min_ts_ms": midnight}
    daily_key = "daily:" + datetime.now(timezone.utc).strftime("%Y-%m-%d")
    milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
    assert (daily_key in milestones) is reply_today
    assert campaign.total_granted(db, user.id) == 50 + (config.CAMPAIGN_DAILY_GRANT_USD if reply_today else 0)


def test_status_recovers_after_reconcile_aborts_transaction(db, campaign_on, gateway, monkeypatch):
    user = _mk_user(db)
    campaign.ensure_account(db, user)
    email = user.email

    def aborted_query(*args, **kwargs):
        # A real failed flush leaves this Session unusable until rollback, just
        # like PostgreSQL does after cancelling the history scan on timeout.
        db.add(User(email=email))
        db.flush()

    monkeypatch.setattr(campaign, "_responding_agent_types", aborted_query)
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True
    assert payload["apiKey"] == "sk-demo-test"
    assert payload["totalGrantedUsd"] == 5.0
    assert db.query(User).count() == 1
    assert db.query(CampaignGrant).count() == 1


def test_reconcile_does_no_history_queries_when_all_rewards_complete(db, campaign_on, gateway, monkeypatch):
    user = _mk_user(db)
    campaign.ensure_account(db, user)
    for key in ("first_agent", "second_agent", "first_conversation", "second_agent_response"):
        campaign.grant(db, user.id, key, campaign.MILESTONE_AMOUNTS[key])
    campaign.grant(db, user.id, "daily:" + datetime.now(timezone.utc).strftime("%Y-%m-%d"), config.CAMPAIGN_DAILY_GRANT_USD)
    responding = MagicMock()
    connected = MagicMock()
    monkeypatch.setattr(campaign, "_responding_agent_types", responding)
    monkeypatch.setattr(campaign, "_connected_agent_types", connected)
    campaign.reconcile(db, user.id)
    responding.assert_not_called()
    connected.assert_not_called()


@pytest.mark.parametrize("second_already_granted", [False, True])
def test_message_hook_only_scans_for_unearned_reward(db, campaign_on, gateway, monkeypatch, second_already_granted):
    user = _mk_user(db)
    ws = _mk_workspace(db, user)
    _mk_member(db, ws, "codexbot", "codex")
    _mk_message(db, ws, "human:test@example.com")
    campaign.ensure_account(db, user)
    campaign.grant(db, user.id, "first_conversation", campaign.MILESTONE_AMOUNTS["first_conversation"])
    if second_already_granted:
        campaign.grant(db, user.id, "second_agent_response", campaign.MILESTONE_AMOUNTS["second_agent_response"])
    responding = MagicMock(return_value={"codex", "claude"})
    monkeypatch.setattr(campaign, "_responding_agent_types", responding)
    monkeypatch.setattr(campaign, "_notify_grant", MagicMock())
    monkeypatch.setattr(campaign, "SessionLocal", lambda: _NoCloseSession(db))

    campaign.on_agent_message(str(ws.id), "openagents:codexbot")
    assert responding.call_count == (0 if second_already_granted else 1)
    daily_key = "daily:" + datetime.now(timezone.utc).strftime("%Y-%m-%d")
    milestones = {g.milestone for g in db.query(CampaignGrant).filter_by(user_id=user.id)}
    assert {"first_conversation", "second_agent_response", daily_key} <= milestones
    total = campaign.total_granted(db, user.id)
    responding.reset_mock()

    # Subsequent messages after today's grant cannot re-scan history or mint
    # more credit. The durable grant ledger, not an in-process cache, gates it.
    campaign.on_agent_message(str(ws.id), "openagents:codexbot")
    responding.assert_not_called()
    assert campaign.total_granted(db, user.id) == total


# --- No credits for +tag addresses (decision 2026-11-02) ---------------------

@pytest.mark.parametrize("email,expected", [
    ("judgmentwet+benavides@gmail.com", True),
    ("lays.gremlin-03+c706@icloud.com", True),
    ("plain@gmail.com", False),
    ("first.last@outlook.com", False),
    ("weird@plus+domain.com", False),   # + in the domain is not a tag
    ("no-at-sign+x", False),
])
def test_has_plus_tag(email, expected):
    assert campaign.has_plus_tag(email) is expected


def test_plus_address_gets_no_key_no_grants_and_no_campaign(db, campaign_on, gateway):
    user = _mk_user(db, "monaf7276+carlin@gmail.com")   # verified, allowlisted domain, first on its inbox
    assert campaign.mailbox_taken(db, user) is False
    assert campaign.ineligible_reason(user) == "plus_address"
    assert campaign.ensure_account(db, user) is None
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    assert campaign.status_payload(db, user) == {"enabled": False}
    assert gateway == []


def test_existing_key_on_plus_address_stays_visible_but_stops_earning(db, campaign_on, gateway):
    user = _mk_user(db, "real.person+work@gmail.com")
    db.add(CampaignAccount(user_id=user.id, gateway_key_id=9, api_key="sk-plus"))
    db.add(CampaignGrant(user_id=user.id, milestone="signup", amount_usd=5.0))
    db.commit()
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True and payload["apiKey"] == "sk-plus"
    assert gateway == []


def test_plain_address_still_earns_when_plus_rule_is_on(db, campaign_on, gateway):
    user = _mk_user(db, "monaf7276@gmail.com")
    assert campaign.ineligible_reason(user) is None
    assert campaign.ensure_account(db, user) is not None


# --- Real backing for agents + openagents.org account (decision 2026-11-07) --

def test_api_only_agent_earns_nothing(db, campaign_on, gateway):
    """The 11-05 script: no device, fake agents on localhost:/tmp answering themselves."""
    user = _mk_user(db, "p659179391090249761@gmail.com")
    ws = _mk_workspace(db, user, device=False)
    campaign.ensure_account(db, user)
    with patch.object(campaign, "SessionLocal", lambda: _NoCloseSession(db)):
        _mk_member(db, ws, "p1cli", "claude", server_host="localhost", working_dir="/tmp")
        _mk_member(db, ws, "p1helper", "codex", server_host="localhost", working_dir="/tmp")
        campaign.on_agent_joined(str(ws.id), "claude")
        campaign.on_agent_joined(str(ws.id), "codex")
        _mk_message(db, ws, "human:user")
        _mk_message(db, ws, "openagents:p1cli")
        campaign.on_agent_message(str(ws.id), "openagents:p1cli")
        campaign.on_agent_message(str(ws.id), "openagents:p1helper")
    campaign.reconcile(db, user.id)
    assert campaign.total_granted(db, user.id) == 5.0      # signup only
    assert campaign._connected_agent_types(db, user.id) == set()


def test_agent_with_a_real_host_counts_without_a_registered_device(db, campaign_on, gateway):
    """Older launchers/CLIs don't register a node but report the machine name."""
    user = _mk_user(db, "legacy@gmail.com")
    ws = _mk_workspace(db, user, device=False)
    campaign.ensure_account(db, user)
    _mk_member(db, ws, "claude-1", "claude", server_host="Stefs-Mac-Mini.local")
    assert campaign._connected_agent_types(db, user.id) == {"claude"}


def test_registered_device_makes_a_localhost_agent_count(db, campaign_on, gateway):
    user = _mk_user(db, "node@gmail.com")
    ws = _mk_workspace(db, user, device=True)
    _mk_member(db, ws, "claude-1", "claude", server_host="localhost")
    assert campaign._connected_agent_types(db, user.id) == {"claude"}


def test_milestone_hooks_do_not_mint_a_key(db, campaign_on, gateway):
    user = _mk_user(db, "nokey@gmail.com")
    ws = _mk_workspace(db, user)
    _mk_member(db, ws, "claude-1", "claude")
    assert campaign.grant(db, user.id, "first_agent", 20.0) is False
    assert db.get(CampaignAccount, user.id) is None
    # The status view mints the key and reconcile catches the milestone up.
    payload = campaign.status_payload(db, user)
    assert payload["enabled"] is True and payload["apiKey"]
    assert campaign.total_granted(db, user.id) == 25.0


def test_no_key_without_an_openagents_account(db, campaign_on, gateway):
    user = _mk_user(db, "direct-firebase@gmail.com")
    _mk_workspace(db, user)
    assert campaign.status_payload(db, user, account_confirmed=False) == {"enabled": False}
    assert db.get(CampaignAccount, user.id) is None
    assert campaign.status_payload(db, user, account_confirmed=True)["apiKey"]


def test_existing_key_is_kept_even_if_account_check_fails(db, campaign_on, gateway):
    user = _mk_user(db, "had-key@gmail.com")
    db.add(CampaignAccount(user_id=user.id, gateway_key_id=11, api_key="sk-old"))
    db.commit()
    assert campaign.status_payload(db, user, account_confirmed=False)["apiKey"] == "sk-old"


@pytest.mark.parametrize("status,expected", [(200, True), (404, False), (500, None), (401, None)])
def test_account_api_confirms(monkeypatch, status, expected):
    monkeypatch.setattr(config, "ACCOUNT_API_URL", "https://endpoint.example")
    resp = MagicMock(); resp.status_code = status
    monkeypatch.setattr(campaign.httpx, "get", lambda *a, **k: resp)
    assert campaign.account_api_confirms("firebase-id-token") is expected


def test_account_api_confirms_without_bearer_or_on_error(monkeypatch):
    monkeypatch.setattr(config, "ACCOUNT_API_URL", "https://endpoint.example")
    assert campaign.account_api_confirms(None) is None
    def boom(*a, **k): raise RuntimeError("down")
    monkeypatch.setattr(campaign.httpx, "get", boom)
    assert campaign.account_api_confirms("t") is None


# ── Campaign ended: existing key holders keep a read-only view ────────────

def test_ended_campaign_shows_holders_their_key_and_grants_nothing(db, campaign_on, gateway, monkeypatch):
    holder = _mk_user(db, "holder@example.com")
    campaign.ensure_account(db, holder)
    campaign.grant(db, holder.id, "first_agent", 20.0)
    newcomer = _mk_user(db, "new@example.com")
    monkeypatch.setattr(config, "CAMPAIGN_ENABLED", False)
    assert campaign.holders_visible()

    view = campaign.ended_payload(db, holder)
    assert view["enabled"] is False and view["ended"] is True
    assert view["apiKey"] == "sk-demo-test" and view["totalGrantedUsd"] == 25.0
    assert view["usage"]["costLimitUsd"] == 5.0

    assert campaign.ended_payload(db, newcomer) == {"enabled": False}
    assert db.query(CampaignAccount).filter_by(user_id=newcomer.id).count() == 0
    grants_before = db.query(CampaignGrant).count()
    assert campaign.grant(db, holder.id, "second_agent", 10.0) is False
    assert db.query(CampaignGrant).count() == grants_before


def test_no_holder_view_without_a_gateway(db, monkeypatch):
    monkeypatch.setattr(config, "CAMPAIGN_ENABLED", False)
    monkeypatch.setattr(config, "CAMPAIGN_GATEWAY_MASTER_KEY", "")
    assert not campaign.holders_visible()


def test_status_route_serves_holders_after_the_campaign_ends(client, db, campaign_on, gateway, monkeypatch):
    holder = _mk_user(db, "holder@example.com")
    campaign.ensure_account(db, holder)
    monkeypatch.setattr(config, "CAMPAIGN_ENABLED", False)
    monkeypatch.setattr("app.routers.campaign.resolve_current_user", lambda db_, auth: holder if auth else None)
    signed_in = client.get("/v1/campaign/status", headers={"Authorization": "Bearer x"}).json()["data"]
    assert signed_in["ended"] is True and signed_in["apiKey"] == "sk-demo-test" and signed_in["enabled"] is False
    assert client.get("/v1/campaign/status").json()["data"] == {"enabled": False}
