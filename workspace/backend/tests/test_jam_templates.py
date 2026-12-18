"""Templates for a jam: what to make first, then the start instructions (hosted)."""
import app.config as app_config
from app.services import jam_templates


def test_every_template_renders_whole(client):
    for name, spec in jam_templates.TEMPLATES.items():
        text = jam_templates.render(name, "https://jam.example.test/skill.md")
        assert text.startswith("# Template:") and text.rstrip().endswith("END OF TEMPLATE")
        assert "curl -sS https://jam.example.test/skill.md" in text
        assert f"`{spec['AGENT_NAME']}`" in text
        assert "{" not in text.replace('{"', "")   # nothing left to fill in
    assert jam_templates.render("no-such-template", "x") is None


def test_a_template_is_served_with_this_servers_start_address(client):
    res = client.get("/jam/t/codebase-guide.md", headers={"User-Agent": "curl/8.5"})
    assert res.status_code == 200 and res.headers["content-type"].startswith("text/plain")
    assert "/jam/start.md" in res.text and "{START}" not in res.text
    assert client.get("/v1/share/t/concept-lab.md").status_code == 200
    assert client.get("/jam/t/nope.md").status_code == 404


def test_the_jam_host_has_the_short_template_address(client, monkeypatch):
    monkeypatch.setattr(app_config.config, "JAM_HOST", "jam.example.test")
    host = {"Host": "jam.example.test", "User-Agent": "curl/8.5"}
    res = client.get("/t/landing-page-review.md", headers=host)
    assert res.status_code == 200 and "https://jam.example.test/skill.md" in res.text
    assert client.get("/t/landing-page-review", headers=host).status_code == 200
    assert client.get("/t/nope.md", headers=host).status_code == 404
