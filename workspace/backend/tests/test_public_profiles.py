from datetime import datetime, timedelta, timezone

import app.routers.public_profiles as profile_routes
from app.models import ProfileHandleHold, ProfileLink, PublicProfile, User


SETTINGS = "/v1/account/public-profile"


def _as(monkeypatch, identities):
    monkeypatch.setattr(profile_routes, "resolve_current_user", lambda session, auth: session.get(User, identities[auth]) if auth in identities else None)


def test_every_account_has_a_page_shown_unless_hidden_and_the_response_is_allowlisted(client, db, monkeypatch):
    user = User(email="maya@example.test", display_name="Maya Chen", avatar_url="https://example.test/private.png")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer test-user": user.id})
    headers = {"Authorization": "Bearer test-user"}
    assert client.put(SETTINGS, json={"handle": "maya-chen"}).status_code == 401
    own = client.get(SETTINGS, headers=headers).json()["data"]
    public_id = own.pop("publicId")
    assert len(public_id) == 10 and public_id.isalnum()
    assert own == {
        "hidden": False, "promptHandle": True, "handle": None, "bio": "", "about": "", "links": {}, "isPublic": True,
        "suggestedHandle": "maya-chen", "canChangeHandle": False, "handleChangeDeadline": None,
    }
    # The random address works before any handle is claimed: name only, nothing private.
    page = client.get(f"/v1/profiles/~{public_id}")
    assert page.headers["cache-control"] == "no-store"
    assert page.json()["data"] == {"publicId": public_id, "handle": None, "displayName": "Maya Chen", "bio": "", "about": "", "links": {}, "avatarUrl": None}
    assert client.get(f"/v1/profiles/~{public_id.upper()}").status_code == 200
    assert client.get("/v1/profiles/~abcdefghjk").status_code == 404

    # A bio needs a handle; claiming keeps the same address, which now carries the handle.
    assert client.put(SETTINGS, headers=headers, json={"bio": "hello"}).status_code == 400
    body = {"handle": " Maya-Chen ", "bio": "Designs developer tools"}
    claimed = client.put(SETTINGS, headers=headers, json=body).json()["data"]
    assert claimed["publicId"] == public_id and claimed["canChangeHandle"] is True
    expected = {"publicId": public_id, "handle": "maya-chen", "displayName": "Maya Chen",
                "bio": "Designs developer tools", "about": "", "links": {}, "avatarUrl": None}
    assert client.get("/v1/profiles/MAYA-CHEN").json()["data"] == expected
    assert client.get(f"/v1/profiles/~{public_id}").json()["data"] == expected

    # Hiding (without resending the handle) takes both addresses down; older clients' is_public is ignored.
    assert client.put(SETTINGS, headers=headers, json={"hidden": True}).json()["data"]["hidden"] is True
    assert client.get("/v1/profiles/maya-chen").status_code == 404
    assert client.get(f"/v1/profiles/~{public_id}").status_code == 404
    assert client.put(SETTINGS, headers=headers, json={"handle": "maya-chen", "is_public": True}).json()["data"]["hidden"] is True
    assert client.put(SETTINGS, headers=headers, json={"hidden": False}).status_code == 200
    assert client.get("/v1/profiles/maya-chen").status_code == 200
    # Saving the bio alone keeps the handle.
    assert client.put(SETTINGS, headers=headers, json={"bio": "New bio"}).json()["data"]["handle"] == "maya-chen"


def test_handles_claimed_before_random_addresses_get_one_on_first_view(client, db):
    user = User(email="early@example.test", display_name="Early Bird")
    db.add(user)
    db.commit()
    db.add(PublicProfile(user_id=user.id, handle="early-bird", is_public=True))
    db.commit()
    data = client.get("/v1/profiles/early-bird").json()["data"]
    assert data["handle"] == "early-bird" and len(data["publicId"]) == 10
    assert client.get(f"/v1/profiles/~{data['publicId']}").json()["data"]["handle"] == "early-bird"
    # Addresses created by migration 106 are hex and must resolve too.
    db.query(ProfileLink).filter_by(user_id=user.id).update({"public_id": "8ecc215a25"})
    db.commit()
    assert client.get("/v1/profiles/~8ecc215a25").json()["data"]["handle"] == "early-bird"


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


def test_description_and_links_need_no_handle_and_are_stored_as_canonical_addresses(client, db, monkeypatch):
    user = User(email="lena@example.test", display_name="Lena Ortiz")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer lena": user.id})
    headers = {"Authorization": "Bearer lena"}
    public_id = client.get(SETTINGS, headers=headers).json()["data"]["publicId"]
    body = {
        "about": "  I build agents for data teams.\n\nAsk me about evals.  ",
        "links": {
            "website": "lena.example.com/work",
            "github": "@lena-ortiz",
            "x": "https://twitter.com/lena_o?lang=en",
            "linkedin": "https://www.linkedin.com/in/lena-ortiz/",
            "youtube": "youtube.com/@lenabuilds",
        },
    }
    saved = client.put(SETTINGS, headers=headers, json=body).json()["data"]
    links = {
        "website": "https://lena.example.com/work",
        "github": "https://github.com/lena-ortiz",
        "x": "https://x.com/lena_o",
        "linkedin": "https://www.linkedin.com/in/lena-ortiz",
        "youtube": "https://www.youtube.com/@lenabuilds",
    }
    assert saved["about"] == "I build agents for data teams.\n\nAsk me about evals." and saved["links"] == links
    page = client.get(f"/v1/profiles/~{public_id}").json()["data"]
    assert page["about"] == saved["about"] and page["links"] == links and page["handle"] is None

    # Other fields leave them alone; an empty link removes that one, an empty description removes it.
    assert client.put(SETTINGS, headers=headers, json={"hidden": False}).json()["data"]["links"] == links
    cleared = client.put(SETTINGS, headers=headers, json={"about": "", "links": {"github": "lena-ortiz", "x": ""}}).json()["data"]
    assert cleared["about"] == "" and cleared["links"] == {"github": "https://github.com/lena-ortiz"}
    # Claiming a handle keeps them.
    claimed = client.put(SETTINGS, headers=headers, json={"handle": "lena", "links": {"github": "lena-ortiz", "youtube": "lenabuilds"}}).json()["data"]
    assert claimed["links"] == {"github": "https://github.com/lena-ortiz", "youtube": "https://www.youtube.com/@lenabuilds"}
    assert client.get("/v1/profiles/lena").json()["data"]["links"] == claimed["links"]


def test_links_to_other_sites_scripts_and_unknown_networks_are_refused(client, db, monkeypatch):
    user = User(email="sam@example.test", display_name="Sam")
    db.add(user)
    db.commit()
    _as(monkeypatch, {"Bearer sam": user.id})
    headers = {"Authorization": "Bearer sam"}
    refused = [
        {"github": "https://evil.example/sam"},
        {"github": "https://github.com.evil.example/sam"},
        {"x": "https://user@x.com/sam"},
        {"x": "a-name-far-too-long-for-x"},
        {"website": "javascript:alert(1)"},
        {"website": "https://user:pw@example.com"},
        {"website": "localhost"},
        {"website": "https://example.com/<script>"},
        {"linkedin": "https://linkedin.com/"},
        {"youtube": "https://youtu.be/abc"},
        {"mastodon": "https://example.social/@sam"},
        {"github": "x" * 201},
    ]
    for links in refused:
        assert client.put(SETTINGS, headers=headers, json={"links": links}).status_code == 400, links
    assert client.put(SETTINGS, headers=headers, json={"about": "x" * 1001}).status_code == 422
    assert client.get(SETTINGS, headers=headers).json()["data"]["links"] == {}
