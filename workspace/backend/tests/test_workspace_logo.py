# -*- coding: utf-8 -*-
"""A workspace's own logo: admins set it, everyone in the workspace sees it."""

import base64

import pytest

from app import storage
from tests.test_visibility import _bearer, _tok, no_push, people  # noqa: F401

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


@pytest.fixture(autouse=True)
def store(tmp_path, monkeypatch):
    local = storage.LocalFileStore(str(tmp_path))
    monkeypatch.setattr(storage, "_store", local)
    return local


def _put(client, ws, headers, data=PNG):
    return client.put(f"/v1/workspaces/{ws['id']}/logo", json={"image_base64": base64.b64encode(data).decode()}, headers=headers)


def _logo(client, ws, headers):
    return client.get(f"/v1/workspaces/{ws['id']}", headers=headers).json()["data"]["settings"].get("logo")


def test_an_admin_sets_the_logo_and_everyone_gets_its_address(client, workspace, people):
    saved = _put(client, workspace, _bearer("adam", workspace))
    assert saved.status_code == 200, saved.text
    version = saved.json()["data"]["settings"]["logo"]
    assert len(version) == 32
    # A member sees the same version, and only the version: not where it is stored.
    assert _logo(client, workspace, _bearer("mia", workspace)) == version
    # The picture needs no credentials, only the address.
    picture = client.get(f"/v1/workspaces/{workspace['id']}/logo/{version}")
    assert picture.status_code == 200
    assert picture.content == PNG
    assert picture.headers["content-type"] == "image/png"
    assert "immutable" in picture.headers["cache-control"]
    assert picture.headers["x-content-type-options"] == "nosniff"


def test_a_wrong_address_shows_nothing(client, workspace, people):
    assert client.get(f"/v1/workspaces/{workspace['id']}/logo/{'0' * 32}").status_code == 404
    _put(client, workspace, _bearer("adam", workspace))
    assert client.get(f"/v1/workspaces/{workspace['id']}/logo/{'0' * 32}").status_code == 404


def test_members_and_viewers_cannot_change_it(client, workspace, people):
    for name in ("mia", "vic"):
        assert _put(client, workspace, _bearer(name, workspace)).status_code == 403
        assert client.delete(f"/v1/workspaces/{workspace['id']}/logo", headers=_bearer(name, workspace)).status_code == 403
    assert _logo(client, workspace, _bearer("adam", workspace)) is None


def test_a_new_logo_replaces_the_old_picture(client, workspace, people, store, tmp_path):
    admin = _bearer("adam", workspace)
    first = _put(client, workspace, admin).json()["data"]["settings"]["logo"]
    second = _put(client, workspace, admin, JPEG).json()["data"]["settings"]["logo"]
    assert first != second
    assert client.get(f"/v1/workspaces/{workspace['id']}/logo/{first}").status_code == 404
    picture = client.get(f"/v1/workspaces/{workspace['id']}/logo/{second}")
    assert picture.content == JPEG and picture.headers["content-type"] == "image/jpeg"
    # The old picture's bytes are gone from the store.
    assert [p.name for p in tmp_path.rglob("logo.*")] == ["logo.jpg"]


def test_removing_goes_back_to_the_default(client, workspace, people, tmp_path):
    admin = _bearer("adam", workspace)
    version = _put(client, workspace, admin).json()["data"]["settings"]["logo"]
    removed = client.delete(f"/v1/workspaces/{workspace['id']}/logo", headers=admin)
    assert removed.status_code == 200
    assert "logo" not in removed.json()["data"]["settings"]
    assert client.get(f"/v1/workspaces/{workspace['id']}/logo/{version}").status_code == 404
    assert list(tmp_path.rglob("logo.*")) == []
    # Removing when there is none is fine.
    assert client.delete(f"/v1/workspaces/{workspace['id']}/logo", headers=admin).status_code == 200


def test_only_real_pictures_of_a_sane_size_are_taken(client, workspace, people):
    admin = _bearer("adam", workspace)
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    assert _put(client, workspace, admin, svg).status_code == 400
    assert _put(client, workspace, admin, b"<html>").status_code == 400
    assert _put(client, workspace, admin, PNG + b"\x00" * (513 * 1024)).status_code == 400
    bad = client.put(f"/v1/workspaces/{workspace['id']}/logo", json={"image_base64": "not base64!"}, headers=admin)
    assert bad.status_code == 400
    assert _logo(client, workspace, admin) is None


def test_the_logo_cannot_be_set_through_general_settings(client, workspace, people):
    r = client.patch(f"/v1/workspaces/{workspace['id']}", json={"settings": {"logo": {"key": "x", "type": "text/html", "v": "y"}}},
                     headers=_bearer("adam", workspace))
    assert r.status_code == 400


def test_other_settings_changes_keep_the_logo(client, workspace, people):
    admin = _bearer("adam", workspace)
    version = _put(client, workspace, admin).json()["data"]["settings"]["logo"]
    assert client.patch(f"/v1/workspaces/{workspace['id']}", json={"settings": {"services_enabled": True}}, headers=admin).status_code == 200
    assert _logo(client, workspace, admin) == version
