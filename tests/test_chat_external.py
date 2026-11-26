"""Outside agents in group chats: join codes, join requests, the external guard, liveness."""

from __future__ import annotations

import json
import re
from datetime import timedelta

import httpx
import pytest

from notify.auth import hash_token
from notify.core import Invalid, NotFound
from notify.db import iso, new_id
from notify.store import MasterKey
from tests.test_admin import H, fresh, setup_admin  # noqa: F401  (fixture re-export)
from tests.test_chat_core import AGENT, FOLDER, NOHOST, build, join

BASE = "https://notify.example.org"


def mk(tmp_path, **kw):
    kw.setdefault("external_url", BASE)
    kw.setdefault("chat_alert_targets", ["user:alex"])
    s = build(tmp_path, **kw)
    s.chat.external.master_key = MasterKey(tmp_path / "k")
    clock = {"t": s.chat.now()}
    s.chat.now = lambda: clock["t"]
    return s, clock


@pytest.fixture
def ext(tmp_path):
    s, clock = mk(tmp_path)
    yield s, clock
    s.db.close()


# ---------------------------------------------------------------- Task 1: join codes

def test_code_create_show_rotate_delete(ext):
    s, _ = ext
    j = join(s, "s1")
    code = s.chat.external.create_code(j["group_id"])
    assert re.fullmatch(r"ch_[A-Z2-7]{6}", code["chat_id"])
    assert re.fullmatch(r"([A-Z2-7]{4}-){6}[A-Z2-7]{2}", code["secret"])
    assert s.chat.external.show_code(j["group_id"]) == code
    assert code["chat_id"] in code["paste"] and code["secret"] in code["paste"]
    assert code["setup"] == f"claude mcp add --transport http iris-join {BASE}/mcp/join"
    again = s.chat.external.create_code(j["group_id"])
    assert again["secret"] != code["secret"]
    s.chat.external.delete_code(j["group_id"])
    assert s.chat.external.show_code(j["group_id"]) is None


def test_rotate_keeps_public_id(ext):
    s, _ = ext
    j = join(s, "s1")
    a = s.chat.external.create_code(j["group_id"])
    b = s.chat.external.create_code(j["group_id"])
    assert a["chat_id"] == b["chat_id"] and a["secret"] != b["secret"]
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 1


def test_code_stored_encrypted(ext):
    s, _ = ext
    j = join(s, "s1")
    code = s.chat.external.create_code(j["group_id"])
    row = s.db.one("SELECT * FROM chat_join_codes WHERE group_id=?", (j["group_id"],))
    assert code["secret"] not in row["secret_enc"]
    assert code["secret"].replace("-", "") not in row["secret_enc"]
    assert row["secret_sha256"] == hash_token(code["secret"])
    assert row["public_id"] == code["chat_id"]


def test_code_needs_open_group_and_url(tmp_path):
    s, _ = mk(tmp_path)
    j = join(s, "s1")
    s.chat.leave(j["member_handle"])
    with pytest.raises(Invalid):
        s.chat.external.create_code(j["group_id"])
    s.db.close()
    s, _ = mk(tmp_path / "b", external_url=None)
    j = join(s, "s1")
    with pytest.raises(Invalid, match="external_url"):
        s.chat.external.create_code(j["group_id"])
    s.chat.external.master_key = None
    with pytest.raises(Invalid):
        s.chat.external.create_code(j["group_id"])
    s.db.close()


def test_code_gone_when_group_closes(ext):
    s, clock = ext
    j = join(s, "s1")
    s.chat.external.create_code(j["group_id"])
    s.chat.leave(j["member_handle"])
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 0
    # a member-less open group closed by close_quiet_groups
    g = s.chat.open_owner("host-a", "/srv/empty")
    s.chat.external.create_code(g["group_id"])
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 1
    s.chat.close_quiet_groups(clock["t"] + timedelta(days=8))
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 0


def test_retention_and_folder_delete_with_join_rows(ext):
    s, clock = ext
    j = join(s, "s1")
    gid = j["group_id"]
    s.chat.external.create_code(gid)
    s.chat.leave(j["member_handle"])
    with s.db.tx() as c:  # codes go with the close; requests may remain
        c.execute("INSERT INTO chat_join_requests(id, group_id, label, state, request_sha256, created_at)"
                  " VALUES (?, ?, 'x', 'expired', 'h', ?)", (new_id("rqj"), gid, iso(clock["t"])))
        c.execute("INSERT INTO chat_join_codes(group_id, public_id, secret_enc, secret_sha256, created_at)"
                  " VALUES (?, 'ch_AAAAAA', 'e', 'h', ?)", (gid, iso(clock["t"])))
        c.execute("UPDATE chat_groups SET closed_at=? WHERE id=?", (iso(clock["t"] - timedelta(days=4000)), gid))
    s.retention_sweep()
    assert s.db.scalar("SELECT COUNT(*) FROM chat_groups WHERE id=?", (gid,)) == 0
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_requests") == 0
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 0
    # folder delete with history
    j2 = join(s, "s2", folder="/srv/other")
    s.chat.leave(j2["member_handle"])
    with s.db.tx() as c:
        c.execute("INSERT INTO chat_join_requests(id, group_id, label, state, request_sha256, created_at)"
                  " VALUES (?, ?, 'x', 'expired', 'h', ?)", (new_id("rqj"), j2["group_id"], iso(clock["t"])))
        c.execute("INSERT INTO chat_join_codes(group_id, public_id, secret_enc, secret_sha256, created_at)"
                  " VALUES (?, 'ch_BBBBBB', 'e', 'h', ?)", (j2["group_id"], iso(clock["t"])))
    s.chat.delete_folder("host-a", "/srv/other", with_history=True)
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_requests") == 0
    assert s.db.scalar("SELECT COUNT(*) FROM chat_join_codes") == 0


def test_code_never_in_events(ext):
    s, _ = ext
    j = join(s, "s1")
    code = s.chat.external.create_code(j["group_id"])
    code2 = s.chat.external.create_code(j["group_id"])
    s.chat.external.delete_code(j["group_id"])
    blob = json.dumps([dict(r) for r in s.db.query("SELECT * FROM events")])
    msgs = json.dumps([dict(r) for r in s.db.query("SELECT * FROM chat_messages")])
    for sec in (code["secret"], code2["secret"]):
        assert sec not in blob and sec.replace("-", "") not in blob and sec not in msgs


# ---------------------------------------------------------------- Task 1: admin endpoints

@pytest.fixture
def adm(fresh):  # noqa: F811
    srv = fresh()
    b = setup_admin(srv)
    ops = b.post("/admin/api/clients/ops", json={"scopes": ["admin"]}, headers=H).json()["token"]
    b.post("/admin/api/clients/agent-a", json={"scopes": ["chat"], "chat_host": "host-a"}, headers=H)
    svc = srv.service
    svc.config.server.external_url = BASE
    return srv, b, {"Authorization": f"Bearer {ops}"}


def _open(srv, sid="s1"):
    from notify.core import Client
    from notify.models import Scope
    return srv.service.chat.join(Client("agent-a", frozenset({Scope.chat})), kind="claude", session_id=sid,
                                 folder="/srv/one", pid=None, pid_start=None)


def test_admin_join_code_endpoints(adm):
    srv, b, bearer = adm
    j = _open(srv)
    url = f"/admin/api/chats/groups/{j['group_id']}/join-code"
    r = b.get(url)
    assert r.status_code == 200 and r.json() == {"code": None}
    assert r.headers["cache-control"] == "no-store"
    r = b.post(url, headers=H)
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    code = r.json()["code"]
    assert re.fullmatch(r"ch_[A-Z2-7]{6}", code["chat_id"]) and code["secret"] in code["paste"]
    assert b.get(url).json()["code"] == code
    new = b.post(url, headers=H).json()["code"]
    assert new["chat_id"] == code["chat_id"] and new["secret"] != code["secret"]
    assert b.delete(url, headers=H).status_code == 204
    assert b.get(url).json() == {"code": None}


def test_admin_join_code_needs_session_not_bearer(adm):
    srv, b, bearer = adm
    j = _open(srv)
    url = f"{srv.url}/admin/api/chats/groups/{j['group_id']}/join-code"
    b.post(f"/admin/api/chats/groups/{j['group_id']}/join-code", headers=H)
    for call in (httpx.get, httpx.post, httpx.delete):
        r = call(url, headers={**bearer, **H})
        assert r.status_code == 403
        assert "secret" not in r.text


def test_admin_join_code_closed_group_and_missing(adm):
    srv, b, _ = adm
    assert b.get("/admin/api/chats/groups/nope/join-code").status_code == 404
    j = _open(srv)
    srv.service.chat.leave(j["member_handle"])
    assert b.post(f"/admin/api/chats/groups/{j['group_id']}/join-code", headers=H).status_code == 409
