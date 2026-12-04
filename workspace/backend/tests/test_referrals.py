from datetime import datetime, timedelta, timezone

import app.routers.public_profiles as profile_routes
import app.routers.referrals as referral_routes
from app.models import ProfileHandleHold, ProfileLink, PublicProfile, Referral, User


ME = "/v1/referrals/me"
CLAIM = "/v1/referrals/claim"


def _as(monkeypatch, identities):
    resolve = lambda session, auth: session.get(User, identities[auth]) if auth in identities else None  # noqa: E731
    monkeypatch.setattr(referral_routes, "resolve_current_user", resolve)
    monkeypatch.setattr(profile_routes, "resolve_current_user", resolve)


def _user(db, email, **fields):
    user = User(email=email, **fields)
    db.add(user)
    db.commit()
    return user


def _auth(token):
    return {"Authorization": f"Bearer {token}"}


def test_link_uses_the_handle_or_the_random_profile_address(client, db, monkeypatch):
    user = _user(db, "inviter@example.test", display_name="Lin")
    _as(monkeypatch, {"Bearer lin": user.id})

    assert client.get(ME).status_code == 401
    before = client.get(ME, headers=_auth("lin"))
    assert before.headers["cache-control"] == "private, no-store"
    data = before.json()["data"]
    public_id = db.get(ProfileLink, user.id).public_id
    assert data == {"code": f"~{public_id}", "link": f"https://openagents.org/i/~{public_id}"}

    assert client.put("/v1/account/public-profile", headers=_auth("lin"), json={"handle": "lin"}).status_code == 200
    assert client.get(ME, headers=_auth("lin")).json()["data"]["link"] == "https://openagents.org/i/lin"

    monkeypatch.setenv("REFERRAL_LINK_BASE", "https://staging.example.test/i")
    assert client.get(ME, headers=_auth("lin")).json()["data"]["link"] == "https://staging.example.test/i/lin"


def test_a_new_account_credits_the_inviter_once(client, db, monkeypatch):
    inviter = _user(db, "inviter@example.test")
    friend = _user(db, "friend@example.test")
    other = _user(db, "other@example.test")
    db.add(PublicProfile(user_id=inviter.id, handle="lin"))
    db.commit()
    _as(monkeypatch, {"Bearer lin": inviter.id, "Bearer friend": friend.id, "Bearer other": other.id})

    assert client.post(CLAIM, json={"code": "lin"}).status_code == 401
    claimed = client.post(CLAIM, headers=_auth("friend"), json={"code": " LIN "})
    assert claimed.json()["data"] == {"status": "claimed"}
    row = db.get(Referral, friend.id)
    assert (row.inviter_user_id, row.code) == (inviter.id, "lin")

    # Once per account: a second link (even a different inviter's) changes nothing.
    db.add(PublicProfile(user_id=other.id, handle="other"))
    db.commit()
    assert client.post(CLAIM, headers=_auth("friend"), json={"code": "other"}).json()["data"]["status"] == "already_claimed"
    assert db.get(Referral, friend.id).inviter_user_id == inviter.id

    assert db.query(Referral).filter_by(inviter_user_id=inviter.id).count() == 1
    # The inviter is not shown how many people joined through the link.
    assert "invitedCount" not in client.get(ME, headers=_auth("lin")).json()["data"]


def test_own_unknown_and_old_accounts_record_nothing(client, db, monkeypatch):
    inviter = _user(db, "inviter@example.test")
    veteran = _user(db, "veteran@example.test", created_at=datetime.now(timezone.utc) - timedelta(days=8))
    db.add(PublicProfile(user_id=inviter.id, handle="lin"))
    db.commit()
    _as(monkeypatch, {"Bearer lin": inviter.id, "Bearer veteran": veteran.id})

    def status(token, code):
        return client.post(CLAIM, headers=_auth(token), json={"code": code}).json()["data"]["status"]

    assert status("lin", "lin") == "own_code"
    assert status("veteran", "lin") == "not_new_account"
    for code in ("nobody-here", "~abcdefghjk", "~short", "no", "login", "../etc"):
        assert status("lin", code) == "unknown_code"
    assert client.post(CLAIM, headers=_auth("lin"), json={"code": ""}).status_code == 422
    assert db.query(Referral).count() == 0


def test_an_account_a_teammate_added_by_email_counts_from_its_first_sign_in(client, db, monkeypatch):
    now = datetime.now(timezone.utc)
    inviter = _user(db, "inviter@example.test")
    # Added to a workspace by email a month ago, signed in for the first time today.
    added = _user(db, "added@example.test", created_at=now - timedelta(days=30), email_verified_at=now)
    # Added a month ago and signed in back then: not new.
    settled = _user(db, "settled@example.test", created_at=now - timedelta(days=30), email_verified_at=now - timedelta(days=29))
    db.add(PublicProfile(user_id=inviter.id, handle="lin"))
    db.commit()
    _as(monkeypatch, {"Bearer added": added.id, "Bearer settled": settled.id})

    def status(token):
        return client.post(CLAIM, headers=_auth(token), json={"code": "lin"}).json()["data"]["status"]

    assert status("added") == "claimed"
    assert status("settled") == "not_new_account"
    assert db.get(Referral, added.id).inviter_user_id == inviter.id


def test_random_address_hidden_pages_and_handles_held_after_a_change_still_count(client, db, monkeypatch):
    inviter = _user(db, "inviter@example.test")
    first = _user(db, "first@example.test")
    second = _user(db, "second@example.test")
    third = _user(db, "third@example.test")
    _as(monkeypatch, {"Bearer lin": inviter.id, "Bearer a": first.id, "Bearer b": second.id, "Bearer c": third.id})

    # The random address works, even with the profile page hidden.
    public_id = client.get(ME, headers=_auth("lin")).json()["data"]["code"]
    db.get(ProfileLink, inviter.id).hidden = True
    db.commit()
    assert client.post(CLAIM, headers=_auth("a"), json={"code": public_id.upper()}).json()["data"]["status"] == "claimed"

    # A link with the handle given up by the one allowed change works while it is held.
    db.add(PublicProfile(user_id=inviter.id, handle="lin-new"))
    db.add(ProfileHandleHold(handle="lin", user_id=inviter.id, held_until=datetime.now(timezone.utc) + timedelta(days=90)))
    db.commit()
    assert client.post(CLAIM, headers=_auth("b"), json={"code": "lin"}).json()["data"]["status"] == "claimed"
    db.get(ProfileHandleHold, "lin").held_until = datetime.now(timezone.utc) - timedelta(seconds=1)
    db.commit()
    assert client.post(CLAIM, headers=_auth("c"), json={"code": "lin"}).json()["data"]["status"] == "unknown_code"

    assert client.get(ME, headers=_auth("lin")).json()["data"] == {"code": "lin-new", "link": "https://openagents.org/i/lin-new"}
    assert db.query(Referral).filter_by(inviter_user_id=inviter.id).count() == 2
