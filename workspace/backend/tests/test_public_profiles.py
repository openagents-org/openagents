from datetime import datetime, timedelta, timezone

import app.routers.public_profiles as profile_routes
from app.models import ProfileHandleHold, PublicProfile, User


SETTINGS = "/v1/account/public-profile"


def _as(monkeypatch, identities):
    monkeypatch.setattr(profile_routes, "resolve_current_user", lambda session, auth: session.get(User, identities[auth]) if auth in identities else None)


def test_profiles_are_opt_in_and_public_response_is_allowlisted(client, db, monkeypatch):
    user = User(email="maya@example.test", display_name="Maya Chen", avatar_url="https://example.test/private.png")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer test-user": user.id})
    headers = {"Authorization": "Bearer test-user"}
    assert client.put(SETTINGS, json={"handle": "maya-chen"}).status_code == 401
    assert client.get(SETTINGS, headers=headers).json()["data"] == {
        "promptHandle": True, "handle": None, "bio": "", "isPublic": False, "suggestedHandle": "maya-chen",
        "canChangeHandle": False, "handleChangeDeadline": None,
    }
    claimed = client.put(SETTINGS, headers=headers, json={"handle": " Maya-Chen "})
    assert claimed.status_code == 200
    assert claimed.json()["data"]["canChangeHandle"] is True
    assert client.get("/v1/profiles/maya-chen").status_code == 404

    body = {"handle": "maya-chen", "bio": "Designs developer tools", "is_public": True}
    assert client.put(SETTINGS, headers=headers, json=body).status_code == 200
    response = client.get("/v1/profiles/MAYA-CHEN")
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["data"] == {
        "handle": "maya-chen", "displayName": "Maya Chen",
        "bio": "Designs developer tools", "avatarUrl": None,
    }
    assert client.put(SETTINGS, headers=headers, json={**body, "is_public": False}).status_code == 200
    assert client.get("/v1/profiles/maya-chen").status_code == 404


def test_handle_is_unique_even_for_accounts_without_workspace_membership(client, db, monkeypatch):
    first = User(email="first@example.test")
    second = User(email="second@example.test")
    db.add_all([first, second])
    db.commit()
    _as(monkeypatch, {"Bearer first": first.id, "Bearer second": second.id})
    first_auth = {"Authorization": "Bearer first"}
    second_auth = {"Authorization": "Bearer second"}
    assert client.put(SETTINGS, headers=first_auth, json={"handle": "OpenAgents"}).status_code == 400
    assert client.put(SETTINGS, headers=first_auth, json={"handle": "my-handle"}).status_code == 200
    response = client.put(SETTINGS, headers=second_auth, json={"handle": "MY-HANDLE"})
    assert response.status_code == 409
    assert client.get(SETTINGS, headers=second_auth).json()["data"]["handle"] is None


def test_reserved_handles_include_site_paths_vendors_and_configured_names(client, db, monkeypatch):
    user = User(email="r@example.test")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer r": user.id})
    auth = {"Authorization": "Bearer r"}
    monkeypatch.setenv("PROFILE_RESERVED_HANDLES", "Team-Lead, ops")
    for handle in ("login", "signup", "settings", "www", "claude", "codex", "openai", "team-lead", "ops"):
        assert client.put(SETTINGS, headers=auth, json={"handle": handle}).status_code == 400, handle
    assert client.get("/v1/profiles/login").status_code == 404


def test_one_change_within_thirty_days_holds_the_old_handle(client, db, monkeypatch):
    owner = User(email="owner@example.test")
    other = User(email="other@example.test")
    db.add_all([owner, other])
    db.commit()
    _as(monkeypatch, {"Bearer owner": owner.id, "Bearer other": other.id})
    owner_auth = {"Authorization": "Bearer owner"}
    other_auth = {"Authorization": "Bearer other"}

    assert client.put(SETTINGS, headers=owner_auth, json={"handle": "mayaa"}).status_code == 200
    changed = client.put(SETTINGS, headers=owner_auth, json={"handle": "maya", "is_public": True})
    assert changed.status_code == 200
    assert changed.json()["data"]["handle"] == "maya"
    assert changed.json()["data"]["canChangeHandle"] is False
    assert client.get("/v1/profiles/maya").status_code == 200
    # The single change is used up.
    assert client.put(SETTINGS, headers=owner_auth, json={"handle": "maya-c"}).status_code == 409
    # The typo stays held from other accounts, and is not suggested to them.
    assert client.put(SETTINGS, headers=other_auth, json={"handle": "mayaa"}).status_code == 409
    other.display_name = "Mayaa"
    db.commit()
    assert client.get(SETTINGS, headers=other_auth).json()["data"]["suggestedHandle"] is None

    # Once the hold expires the handle is free again.
    db.get(ProfileHandleHold, "mayaa").held_until = datetime.now(timezone.utc) - timedelta(seconds=1)
    db.commit()
    assert client.put(SETTINGS, headers=other_auth, json={"handle": "mayaa"}).status_code == 200


def test_change_window_closes_after_thirty_days(client, db, monkeypatch):
    user = User(email="late@example.test")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer late": user.id})
    auth = {"Authorization": "Bearer late"}
    assert client.put(SETTINGS, headers=auth, json={"handle": "late-one"}).status_code == 200
    db.get(PublicProfile, user.id).claimed_at = datetime.now(timezone.utc) - timedelta(days=31)
    db.commit()
    data = client.get(SETTINGS, headers=auth).json()["data"]
    assert data["canChangeHandle"] is False and data["handleChangeDeadline"] is None
    assert client.put(SETTINGS, headers=auth, json={"handle": "late-two"}).status_code == 409
    # Saving the bio and visibility under the same handle still works.
    assert client.put(SETTINGS, headers=auth, json={"handle": "late-one", "bio": "hi"}).status_code == 200


def test_github_accounts_get_their_github_username_suggested(client, db, monkeypatch):
    gh = User(email="gh@example.test", display_name="Someone Else",
              avatar_url="https://avatars.githubusercontent.com/u/12345?v=4")
    taken = User(email="taken@example.test", display_name="Octo Cat",
                 avatar_url="https://avatars.githubusercontent.com/u/777?v=4")
    plain = User(email="first.last@example.test")
    db.add_all([gh, taken, plain])
    db.commit()
    db.add(PublicProfile(user_id=plain.id, handle="octo-cat"))
    db.commit()
    lookups = []
    monkeypatch.setattr(profile_routes, "github_login", lambda gid: lookups.append(gid) or {"12345": "Octo_Dev", "777": "octo-cat"}[gid])
    _as(monkeypatch, {"Bearer gh": gh.id, "Bearer taken": taken.id, "Bearer plain": plain.id})
    assert client.get(SETTINGS, headers={"Authorization": "Bearer gh"}).json()["data"]["suggestedHandle"] == "octo-dev"
    # GitHub username already taken: neither it nor the (identical) display name is suggested.
    assert client.get(SETTINGS, headers={"Authorization": "Bearer taken"}).json()["data"]["suggestedHandle"] is None
    assert lookups == ["12345", "777"]
    # Accounts with a handle get no suggestion; nothing is derived from the email address.
    plain_data = client.get(SETTINGS, headers={"Authorization": "Bearer plain"}).json()["data"]
    assert plain_data["handle"] == "octo-cat" and plain_data["suggestedHandle"] is None


def test_handle_prompt_shows_until_claimed_or_not_now(client, db, monkeypatch):
    claimer = User(email="claimer@example.test", display_name="Claimer")
    skipper = User(email="skipper@example.test")
    db.add_all([claimer, skipper])
    db.commit()
    _as(monkeypatch, {"Bearer c": claimer.id, "Bearer s": skipper.id})
    claimer_auth = {"Authorization": "Bearer c"}
    skipper_auth = {"Authorization": "Bearer s"}
    prompt = lambda auth: client.get(SETTINGS, headers=auth).json()["data"]["promptHandle"]

    assert prompt(claimer_auth) is True and prompt(skipper_auth) is True
    # Claiming a handle ends the prompt.
    assert client.put(SETTINGS, headers=claimer_auth, json={"handle": "claimer"}).json()["data"]["promptHandle"] is False
    assert prompt(claimer_auth) is False
    # "Not now" ends it for this account on every device, and repeating it is harmless.
    assert client.post(SETTINGS + "/prompt-dismissed").status_code == 401
    for _ in range(2):
        reply = client.post(SETTINGS + "/prompt-dismissed", headers=skipper_auth)
        assert reply.status_code == 200 and reply.json()["data"]["promptHandle"] is False
    assert prompt(skipper_auth) is False
    # The handle can still be claimed later from settings.
    assert client.put(SETTINGS, headers=skipper_auth, json={"handle": "skipper"}).status_code == 200
