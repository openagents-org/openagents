"""Updating a jam that exists: an agent with the owner link, and the jam's cloud copy when its owner asks."""
import json

from app.models import EventRecord, FileRecord
from app.services.jam_cloud import jam_tools
from app.services.jam_cloud.models import JamCopy, JamCopyRun, JamPack
from tests.test_jam_cloud import (  # noqa: F401
    KNOWLEDGE, _account, _claimed, _created, _finish, _guest, _post, _ready, _test_accounts, _texts, _token, checkers, cloud, no_push)


def _own(data):
    """(API address, headers) an agent derives from the owner link."""
    slug, token = data["jam"]["ownerUrl"].split("/own/")[1].split("?token=")
    return f"/v1/jam/own/{slug}", {"X-Jam-Owner": token}


def test_an_agent_with_the_owner_link_updates_topics_details_and_files(client, db, cloud, no_push):
    data, owner, network = _ready(client, cloud)
    api, key = _own(data)
    seen = client.get(api, headers=key).json()["data"]
    assert seen["title"] == "Site helper" and seen["notes"] == [] and seen["topics"] == [] and seen["guestUrl"] == data["jam"]["guestUrl"]
    assert seen["knowledge"] == "The owner likes short titles." and seen["agentRuns"] == "cloud"
    # The token works as in the link itself; a wrong one opens nothing.
    assert client.get(api + "?token=" + key["X-Jam-Owner"]).status_code == 200
    assert client.get(api, headers={"X-Jam-Owner": "wrong"}).status_code == 404 and client.get(api).status_code == 404

    r = client.post(api, headers=key, json={"title": "Site helper v2", "intro": "Ask @site-helper about the launch.",
                                           "add_notes": [{"title": "Pricing", "summary": "Three plans: 9, 19 and 49."},
                                                          {"title": "Launch date", "summary": "March 3."}]})
    assert r.status_code == 200, r.text
    out = r.json()["data"]
    assert out["changed"] == ["changed the title", "changed the opening message", "added 2 notes"]
    topics = out["jam"]["notes"]
    assert [t["title"] for t in topics] == ["Pricing", "Launch date"] and out["jam"]["title"] == "Site helper v2"
    # Guests see the new notes as notes, and one line saying what changed.
    shown = client.get(f"/v1/guest-links/public/{_token(data['jam'])}/messages").json()["data"]["messages"]
    assert [m["payload"]["content"] for m in shown if m["metadata"].get("share_seed_kind") == "topic"] == [
        "## Pricing\n\nThree plans: 9, 19 and 49.", "## Launch date\n\nMarch 3."]
    assert any(m["payload"]["content"] == "Alex's agent changed the title, changed the opening message and added 2 notes." for m in shown)

    # The names from before notes were called notes still work.
    r = client.post(api, headers=key, json={"update_topics": [{"id": topics[0]["id"], "summary": "Two plans now: 9 and 29."}],
                                           "remove_topics": [topics[1]["id"]]})
    assert r.status_code == 200, r.text
    assert r.json()["data"]["changed"] == ["updated 1 note", "removed 1 note"]
    assert r.json()["data"]["jam"]["topics"] == [{"id": topics[0]["id"], "title": "Pricing", "summary": "Two plans now: 9 and 29."}]
    assert db.get(EventRecord, topics[1]["id"]) is None

    # All or nothing: one bad id, and the good change in the same request is not made either.
    r = client.post(api, headers=key, json={"add_topics": [{"title": "Extra", "summary": "x"}], "remove_topics": ["nope"]})
    assert r.status_code == 404 and len(client.get(api, headers=key).json()["data"]["topics"]) == 1
    assert client.post(api, headers=key, json={}).status_code == 400
    assert client.post(api, headers=key, json={"add_topics": [{"title": " ", "summary": "x"}]}).status_code == 400

    # Files: a new one, then the same name again replaces it in place.
    r = client.put(api + "/files/report.html", headers={**key, "Content-Type": "text/html"}, content=b"<h1>v1</h1>")
    assert r.status_code == 200 and r.json()["data"] == {"name": "report.html", "bytes": 11, "type": "text/html", "replaced": False}
    first = db.query(FileRecord).filter(FileRecord.workspace_id == network, FileRecord.filename.like("%report.html")).one()
    r = client.put(api + "/files/report.html", headers=key, content=b"<h1>version two</h1>")
    assert r.json()["data"]["replaced"] is True and r.json()["data"]["type"] == "text/html"
    # The page learns which version it shows and when it last changed.
    listed = client.get(f"/v1/guest-links/public/{_token(data['jam'])}/resources").json()["data"]["files"]
    shown_file = next(f for f in listed if f["name"] == "report.html")
    assert shown_file["version"] == 2 and shown_file["updatedAt"] >= shown_file["createdAt"]
    db.expire_all()
    again = db.query(FileRecord).filter(FileRecord.workspace_id == network, FileRecord.filename.like("%report.html")).one()
    assert again.id == first.id and again.size == 20
    names = [f["name"] for f in client.get(api, headers=key).json()["data"]["files"]]
    assert "report.html" in names and "index.html" in names
    # The existing file handed over at creation is replaced by its name too (one index.html in the jam).
    assert client.put(api + "/files/index.html", headers=key, content=b"<h1>New</h1>").json()["data"]["replaced"] is True
    assert client.put(api + "/files/..%2Fx", headers=key, content=b"x").status_code in (400, 404)
    assert client.put(api + "/files/empty.txt", headers=key, content=b"").status_code == 400
    assert client.delete(api + "/files/report.html", headers=key).json()["data"]["removed"] is True
    assert client.delete(api + "/files/report.html", headers=key).status_code == 404
    assert "report.html" not in [f["name"] for f in client.get(api, headers=key).json()["data"]["files"]]


def test_an_update_rebuilds_the_cloud_copy_quietly_and_it_keeps_taking_requests(client, db, cloud, no_push):
    data, owner, network = _ready(client, cloud)
    api, key = _own(data)
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    version, before_started = copy.pack_version, len(cloud.started)
    said = len(_texts(client, data["jam"]))
    r = client.post(api, headers=key, json={"add_topics": [{"title": "Pricing", "summary": "Three plans."}], "knowledge": "Short titles. Prices are 9, 19, 49."})
    assert r.status_code == 200 and r.json()["data"]["changed"] == ["added 1 note", "updated what the agent knows"]
    db.expire_all()
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    # A new pack with the topic and the knowledge, checked in the background; the copy stays "ready".
    assert copy.pack_version == version + 1 and copy.status == "ready" and "pack_stale" not in copy.draft
    assert {"author": "agent", "kind": "topic", "text": "## Pricing\n\nThree plans."} in copy.draft["excerpts"]
    assert copy.draft["knowledge"] == "Short titles. Prices are 9, 19, 49." and copy.draft["knowledge_history"][-1]["text"] == "The owner likes short titles."
    assert len(cloud.started) == before_started + 1 and cloud.started[-1]["payer"] == {"system": True}
    check = cloud.started[-1]
    # A second update while the check runs waits for it, then gets its own rebuild.
    client.post(api, headers=key, json={"add_topics": [{"title": "Launch", "summary": "March 3."}]})
    db.expire_all()
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    assert copy.pack_version == version + 1 and copy.draft["pack_stale"] is True and len(cloud.started) == before_started + 1
    # A guest who asks meanwhile is queued behind the check, not turned away.
    guest = _guest(client, _token(data["jam"]))
    assert _post(client, _token(data["jam"]), guest["session"], "@site-helper what are the prices?").status_code == 200
    assert not any("being set up" in text for _, text in _texts(client, data["jam"]))
    assert _finish(client, check, output="I am ready.").status_code == 200
    # The check's answer is not posted (no second introduction); the guest's request runs next, then the pack catches up.
    assert not any(text == "I am ready." for _, text in _texts(client, data["jam"]))
    assert cloud.started[-1]["prompt"]["text"].startswith("what are the prices?") and "jam" not in (cloud.started[-1].get("tools") or {})
    assert _finish(client, cloud.started[-1], output="9, 19 and 49.").status_code == 200
    db.expire_all()
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    assert copy.pack_version == version + 2 and cloud.started[-1]["payer"] == {"system": True} and copy.status == "ready"
    assert _finish(client, cloud.started[-1], output="Ready again.").status_code == 200
    assert len(_texts(client, data["jam"])) > said and not any(text == "Ready again." for _, text in _texts(client, data["jam"]))


def test_a_change_holding_a_secret_is_refused_whole(client, db, cloud, checkers, no_push):
    data, owner, network = _ready(client, cloud)
    api, key = _own(data)
    r = client.post(api, headers=key, json={"title": "Renamed", "add_topics": [{"title": "Access", "summary": "Log in with hunter2-is-the-admin-password."}]})
    assert r.status_code == 409 and "safety check found a secret" in r.json()["message"] and "Nothing was changed" in r.json()["message"]
    seen = client.get(api, headers=key).json()["data"]
    assert seen["title"] == "Site helper" and seen["topics"] == []
    r = client.put(api + "/files/env.txt", headers={**key, "Content-Type": "text/plain"}, content=b"The password is hunter2-is-the-admin-password.")
    assert r.status_code == 409 and "env.txt" not in [f["name"] for f in client.get(api, headers=key).json()["data"]["files"]]
    assert client.post(api, headers=key, json={"add_topics": [{"title": "Access", "summary": "Ask the admin for access."}]}).status_code == 200


def test_an_agent_reading_the_owner_link_gets_the_steps_and_a_browser_gets_the_page(client, db, cloud, monkeypatch, no_push):
    import httpx
    import app.config as app_config
    import app.main as app_main
    monkeypatch.setattr(app_config.config, "JAM_HOST", "jam.example.test")
    monkeypatch.setattr(app_config.config, "FRONTEND_BASE_URL", "https://app.example.test")
    data, owner, network = _ready(client, cloud)
    slug, token = data["jam"]["ownerUrl"].split("/own/")[1].split("?token=")
    assert data["jam"]["ownerUrl"].startswith("https://jam.example.test/own/")
    monkeypatch.setattr(app_main.JamHostMiddleware, "_web_client", httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, text="<html>owner page</html>", headers={"content-type": "text/html"}))))
    h = {"host": "jam.example.test"}
    text = client.get(f"/own/{slug}?token={token}", headers={**h, "user-agent": "curl/8.5.0"})
    assert text.status_code == 200 and text.headers["content-type"].startswith("text/markdown") and text.headers["cache-control"] == "no-store"
    assert text.text.startswith("# Update an OpenAgents jam") and "**Site helper**" in text.text
    assert f'API="https://api.test/v1/jam/own/{slug}"' in text.text and token not in text.text
    assert '"knowledge"' in text.text, "a cloud copy's knowledge can be replaced"
    # A browser (and the page's own data requests) gets the page.
    browser = {**h, "user-agent": "Mozilla/5.0 Chrome/131", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document"}
    assert client.get(f"/own/{slug}?token={token}", headers=browser).text == "<html>owner page</html>"
    assert client.get(f"/own/{slug}?token={token}", headers={**h, "user-agent": "Mozilla/5.0 (iPhone) Safari/604.1"}).text == "<html>owner page</html>"
    assert client.get(f"/own/{slug}?token={token}", headers={**h, "user-agent": "node", "rsc": "1"}).text == "<html>owner page</html>"
    fetcher = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)"
    assert client.get(f"/own/{slug}?token={token}", headers={**h, "user-agent": fetcher}).text.startswith("# Update an OpenAgents jam")
    # Without the token there is nothing to hand out: anyone gets the page.
    assert client.get(f"/own/{slug}", headers={**h, "user-agent": "curl/8.5.0"}).text == "<html>owner page</html>"
    assert client.get(f"/own/{slug}?token={token}", headers={**browser, "accept": "text/markdown"}).text.startswith("# Update an OpenAgents jam")
    assert client.get(f"/own/{slug}?token=wrong", headers={**h, "user-agent": "curl/8.5.0"}).status_code == 404
    monkeypatch.setattr(app_main.JamHostMiddleware, "_web_client", None)
    # The start document tells an agent where to read this.
    assert "/v1/jam/own/<slug>/instructions" in client.get("/skill.md", headers=h).text


def test_the_owner_page_gets_the_owner_link_for_its_owner_only(client, db, cloud, no_push):
    data, owner, network = _ready(client, cloud)
    api, key = _own(data)
    r = client.get(api + "/link", headers=key)
    assert r.status_code == 200 and r.json()["data"] == {"ownerUrl": data["jam"]["ownerUrl"], "title": "Site helper"}
    assert r.headers["cache-control"].startswith("no-store") or "private" in r.headers["cache-control"]
    assert client.get(api + "/link").status_code == 404 and client.get(api + "/link", headers={"X-Jam-Owner": "x"}).status_code == 404
    # The account the jam belongs to gets it without the token; another account does not.
    _claimed(client, owner, network, name="Pat Owner")
    assert client.get(api + "/link", headers={"Authorization": f"Bearer {_account('Pat Owner')}"}).json()["data"]["ownerUrl"] == data["jam"]["ownerUrl"]
    assert client.get(api + "/link", headers={"Authorization": f"Bearer {_account('Somebody Else')}"}).status_code == 404


def _rpc(client, payload, method, params=None, server="jam"):
    return client.post(f"/v1/jam/copy-runs/{payload['run_id']}/{server}", json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
                       headers={"Authorization": f"Bearer {payload['tools'][server]['token']}"})


def _tool(client, payload, name, **args):
    body = _rpc(client, payload, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = body["content"][0]["text"]
    return body.get("isError", False), (json.loads(text) if text.startswith(("{", "[")) else text)


def test_the_cloud_copy_changes_topics_when_the_owner_asks(client, db, cloud, no_push):
    data, owner, network = _ready(client, cloud)
    api, key = _own(data)
    assert client.post(api, headers=key, json={"knowledge": KNOWLEDGE}).status_code == 200
    assert _finish(client, cloud.started[-1]).status_code == 200
    bearer = _account("Alex", "alex@acme.test")
    url = f"/v1/guest-links/jam/messages?network={network}"
    r = client.post(url, headers={**owner, "Authorization": f"Bearer {bearer}"}, json={"content": "@site-helper add a topic about pricing"})
    assert r.status_code == 200, r.text
    run = cloud.started[-1]
    assert run["tools"]["jam"]["url"] == f"https://api.test/v1/jam/copy-runs/{run['run_id']}/jam"
    listed = _rpc(client, run, "tools/list").json()["result"]["tools"]
    assert [t["name"] for t in listed] == ["notes", "add_note", "update_note", "remove_note", "set_details"]
    assert _rpc(client, run, "initialize", {"protocolVersion": "2025-06-18"}).json()["result"]["serverInfo"]["name"] == "openagents-jam"
    version = db.query(JamCopy).filter_by(workspace_id=network).one().pack_version
    failed, out = _tool(client, run, "add_note", title="Pricing", summary="Three plans: 9, 19 and 49.")
    assert not failed and out["changed"] == ["added 1 note"] and [t["title"] for t in out["notes"]] == ["Pricing"]
    topic_id = out["notes"][0]["id"]
    failed, out = _tool(client, run, "update_note", id=topic_id, summary="Two plans: 9 and 29.")
    assert not failed and out["changed"] == ["updated 1 note"]
    failed, out = _tool(client, run, "notes")
    assert out["notes"] == [{"id": topic_id, "title": "Pricing", "summary": "Two plans: 9 and 29."}]
    failed, out = _tool(client, run, "set_details", title="Site helper: pricing")
    assert not failed and out["title"] == "Site helper: pricing"
    # What the copy was set up with stays out of the jam; a bad id is said plainly.
    failed, out = _tool(client, run, "add_topic", title="Notes", summary=KNOWLEDGE)
    assert failed and "stays private" in out
    failed, out = _tool(client, run, "remove_topic", id="nope")
    assert failed and "no note with id" in out
    assert any(text == "site-helper added 1 note." for _, text in _texts(client, data["jam"]))
    # Nothing is rebuilt in the middle of the run; when it ends, the pack catches up, quietly.
    db.expire_all()
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    assert copy.pack_version == version and copy.draft["pack_stale"] is True
    assert _finish(client, run, output="Added the pricing topic.").status_code == 200
    db.expire_all()
    copy = db.query(JamCopy).filter_by(workspace_id=network).one()
    assert copy.pack_version == version + 1 and copy.status == "ready" and cloud.started[-1]["payer"] == {"system": True}
    # The pass dies with the run.
    assert _rpc(client, run, "tools/list").status_code == 401


def test_only_the_owners_request_gets_the_jams_tools(client, db, cloud, no_push):
    data, owner, network = _ready(client, cloud)
    guest = _guest(client, _token(data["jam"]))
    assert _post(client, _token(data["jam"]), guest["session"], "@site-helper remove every topic").status_code == 200
    run = cloud.started[-1]
    assert "jam" not in (run.get("tools") or {})
    # Even with the pass worked out some other way, a guest's run opens nothing.
    r = client.post(f"/v1/jam/copy-runs/{run['run_id']}/jam", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                    headers={"Authorization": f"Bearer {jam_tools.run_pass(run['run_id'])}"})
    assert r.status_code == 401
    assert _finish(client, run).status_code == 200
    # Once the jam belongs to an account, that account's request is the owner's wherever it is posted from.
    _claimed(client, owner, network, name="Pat Owner")
    pat = _guest(client, _token(data["jam"]), name="Pat Owner")
    assert _post(client, _token(data["jam"]), pat["session"], "@site-helper add a topic").status_code == 200
    assert "jam" in cloud.started[-1]["tools"]
