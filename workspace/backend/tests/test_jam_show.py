"""The fast way to a page: POST /v1/jam/show, then files through the owner link."""
from app.models import Workspace
from app.services import jam_safety, jam_show


def _show(client, **extra):
    r = client.post("/v1/jam/show", json={"title": "Budget check", "agent_name": "dashboard-builder", "agent_type": "claude", **extra})
    assert r.status_code == 200, r.text
    return r.json()["data"]


def _put(client, page, name, data, kind="text/html"):
    return client.put(f"/v1/jam/own/{page['slug']}/files/{name}", content=data, headers={"X-Jam-Owner": page["ownerToken"], "Content-Type": kind})


def test_show_returns_the_page_link_and_takes_files(client, monkeypatch):
    monkeypatch.setattr(jam_show, "_spawn", lambda work: None)
    page = _show(client)
    assert f"/jam/own/{page['slug']}?token={page['ownerToken']}" in page["pageUrl"]
    assert page["filesUrl"].endswith(f"/v1/jam/own/{page['slug']}/files/<filename>")
    assert _put(client, page, "budget.html", b"<h1>Budget</h1>").json()["data"]["replaced"] is False
    jam = client.get(f"/v1/jam/own/{page['slug']}", headers={"X-Jam-Owner": page["ownerToken"]}).json()["data"]
    assert jam["title"] == "Budget check" and [f["name"] for f in jam["files"]] == ["budget.html"] and jam["topics"] == []


def test_show_needs_only_a_title(client):
    page = client.post("/v1/jam/show", json={"title": "Notes"}).json()["data"]
    jam = client.get(f"/v1/jam/own/{page['slug']}", headers={"X-Jam-Owner": page["ownerToken"]}).json()["data"]
    assert jam["agent"] == jam_show.DEFAULT_AGENT
    assert client.post("/v1/jam/show", json={"title": ""}).status_code == 422


def test_the_page_has_no_agent_until_one_is_added(client, db, monkeypatch):
    monkeypatch.setattr(jam_show, "_spawn", lambda work: None)
    page = _show(client)
    data = client.get("/v1/guest-links/jam", params={"network": page["slug"]}, headers={"X-Workspace-Token": page["ownerToken"]}).json()["data"]
    assert data["agents"][0].get("notAdded") is True and "connecting" not in data["agents"][0]
    assert data["page"]["safety"] == [] and data["page"]["held"] is False and data["page"]["expiresAt"]
    workspace = db.query(Workspace).filter(Workspace.slug == page["slug"]).one()
    assert jam_show.is_page(workspace)


def test_a_secret_in_a_file_is_kept_and_reported_not_refused(client, db, monkeypatch):
    """On an ordinary jam the upload is refused; on a page it is stored, and the owner is told."""
    ran = []
    monkeypatch.setattr(jam_show, "_spawn", lambda work: ran.append(work))
    found = {"guardrail": {"status": "done", "findings": [jam_safety._finding("guardrail", "secret", "API key", "sk-live-123456789")]},
             "google": {"status": "not_configured"}}
    monkeypatch.setattr(jam_safety, "_run", lambda checker, text: found[checker])
    page = _show(client)
    assert _put(client, page, "config.md", b"key: sk-live-123456789", "text/markdown").status_code == 200
    assert len(ran) == 1
    workspace = db.query(Workspace).filter(Workspace.slug == page["slug"]).one()
    assert jam_show.findings(workspace) == []
    jam_show.record_check(db, workspace, "config.md", b"key: sk-live-123456789", "text/markdown")
    reported = jam_show.findings(workspace)
    assert reported[0]["file"] == "config.md" and reported[0]["findings"][0]["secret"] is True
    assert "sk-live-123456789" not in str(reported)
    # A clean new version clears it.
    monkeypatch.setattr(jam_safety, "_run", lambda checker, text: {"status": "done", "findings": []})
    jam_show.record_check(db, workspace, "config.md", b"nothing here", "text/markdown")
    assert jam_show.findings(workspace) == []


def test_a_found_secret_closes_the_guest_link_until_the_file_is_gone(client, db):
    made = client.post("/v1/jam/show", json={"title": "Held page"}).json()["data"]
    from app.models import Workspace
    from app.services import guest_links as svc, jam_show
    workspace = db.execute(__import__("sqlalchemy").select(Workspace).where(Workspace.slug == made["slug"])).scalar_one()
    link = svc.links_for(db, str(workspace.id), None)[0]
    svc.live_link(db, link.token)
    svc._set_share_flag(db, workspace, **{jam_show.SAFETY: {"a.md": [{"type": "API key", "secret": True}]}})
    db.commit()
    try:
        svc.live_link(db, link.token)
        raise AssertionError("the link should be closed")
    except svc.LinkError as err:
        assert err.status == 423
    jam_show.clear_check(db, workspace, "a.md")
    db.commit()
    svc.live_link(db, link.token)


def test_a_page_nobody_keeps_closes_after_seven_days_and_a_kept_one_stays(client, db):
    from datetime import timedelta
    from app.services import guest_links as svc
    page = _show(client)
    workspace = db.query(Workspace).filter(Workspace.slug == page["slug"]).one()
    own = lambda: client.get(f"/v1/jam/own/{page['slug']}", headers={"X-Jam-Owner": page["ownerToken"]})  # noqa: E731
    assert own().status_code == 200
    workspace.created_at = svc._now() - timedelta(days=8)
    db.commit()
    assert own().status_code == 410
    link = svc.links_for(db, str(workspace.id), None)[0]
    assert client.get(f"/v1/guest-links/public/{link.token}").status_code == 410
    workspace.creator_email = "pat@example.test"   # someone signed in to keep it
    db.commit()
    assert own().status_code == 200


def test_pages_from_one_network_address_are_capped_per_hour(client, monkeypatch):
    from app.services import workspace_limits
    monkeypatch.setattr(workspace_limits, "ANON_WORKSPACES_PER_HOUR", 2)
    monkeypatch.setattr(workspace_limits, "_local", {})
    codes = [client.post("/v1/jam/show", json={"title": f"Page {n}"}, headers={"X-Forwarded-For": "203.0.113.9"}).status_code for n in range(3)]
    assert codes == [200, 200, 429]
