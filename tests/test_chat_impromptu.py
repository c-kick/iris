"""Impromptu chats (0.30.0): chats that belong to no folder, on the reserved host `impromptu`."""

from __future__ import annotations

import re
from datetime import timedelta

import pytest
from pydantic import ValidationError

import notify.chat_external as cx
from notify.config import NotifyConfig
from notify.core import Invalid
from notify.db import iso
from tests.test_admin import H, fresh, setup_admin  # noqa: F401  (fixture re-export)
from tests.test_chat_core import AGENT, build, join
from tests.test_chat_external import BASE, ask, ext, mk, rid_of, status  # noqa: F401  (fixture re-export)
from tests.conftest import make_config


def outsider(s, code, ip="192.168.1.77"):
    """Join through the link flow: request, owner approves, collect. Returns the approved answer."""
    out = ask(s, code, ip=ip)
    s.chat.external.decide(rid_of(out), True)
    got = status(s, out)
    assert got["state"] == "approved"
    return got


def group(s, gid):
    return s.db.one("SELECT * FROM chat_groups WHERE id=?", (gid,))


def lines(s, gid):
    return [r["text"] for r in s.db.query("SELECT text FROM chat_messages WHERE author='system' AND group_id=?"
                                          " ORDER BY rowid", (gid,))]


def test_create_impromptu(ext):
    s, _ = ext
    out = s.chat.external.create_impromptu("  Review   the plan ")
    assert re.fullmatch(r"ch_[A-Z2-7]{6}", out["chat_id"]) and out["secret"]
    g = group(s, out["group_id"])
    assert (g["host"], g["folder"], g["state"], g["title"]) == ("impromptu", out["chat_id"], "open", "Review the plan")
    assert g["cap"] == s.config.server.chat_cap
    assert s.chat.external.show_code(out["group_id"])["chat_id"] == out["chat_id"]
    assert "impromptu chat opened by the owner" in lines(s, out["group_id"])


def test_impromptu_title_validation(ext):
    s, _ = ext
    for bad in ("", "   ", "x" * 61):
        with pytest.raises(Invalid):
            s.chat.external.create_impromptu(bad)
    assert s.chat.external.create_impromptu("x" * 60)["chat_id"]
    assert s.db.scalar("SELECT COUNT(*) FROM chat_groups WHERE host='impromptu'") == 1


def test_create_impromptu_needs_url_and_key(tmp_path):
    s, _ = mk(tmp_path, external_url="")
    with pytest.raises(Invalid):
        s.chat.external.create_impromptu("t")
    s.chat.external.master_key = None
    s.config.server.external_url = BASE
    with pytest.raises(Invalid):
        s.chat.external.create_impromptu("t")
    assert s.db.scalar("SELECT COUNT(*) FROM chat_groups") == 0
    s.db.close()


def test_impromptu_stays_open_when_empty(ext):
    """Review Focus 1: the last member leaves an impromptu chat: it stays open, with its code."""
    s, _ = ext
    out = s.chat.external.create_impromptu("t")
    got = outsider(s, out)
    s.chat.remove_member(s.chat.external.check(got["member_handle"])["id"], "left")
    g = group(s, out["group_id"])
    assert g["state"] == "open"
    assert s.chat.external.show_code(out["group_id"]) is not None
    # a folder chat whose last member leaves still closes
    j = join(s, "s1")
    s.chat.leave(j["member_handle"])
    assert group(s, j["group_id"])["state"] == "closed"


def test_close_impromptu(ext):
    s, _ = ext
    out = s.chat.external.create_impromptu("t")
    got = outsider(s, out)
    mid = s.chat.external.check(got["member_handle"])["id"]
    s.chat.external.close_impromptu(out["group_id"])
    g = group(s, out["group_id"])
    assert g["state"] == "closed" and g["closed_at"]
    assert s.chat.external.show_code(out["group_id"]) is None
    m = s.db.one("SELECT left_at, leave_reason FROM chat_members WHERE id=?", (mid,))
    assert m["left_at"] and m["leave_reason"] == "closed"
    assert any("(chat closed by the owner)" in t for t in lines(s, out["group_id"]))
    assert "closed by the owner" in lines(s, out["group_id"])
    assert s.db.scalar("SELECT COUNT(*) FROM events WHERE type='group.closed'") == 1
    j = join(s, "s1")
    with pytest.raises(Invalid):
        s.chat.external.close_impromptu(j["group_id"])
    from notify.core import NotFound
    with pytest.raises(NotFound):
        s.chat.external.close_impromptu("grp_nope")
    with pytest.raises(Invalid):
        s.chat.external.close_impromptu(out["group_id"])  # already closed


def test_closed_is_not_a_leave_reason(ext):
    s, _ = ext
    out = s.chat.external.create_impromptu("t")
    got = outsider(s, out)
    with pytest.raises(Invalid):
        s.chat.leave(got["member_handle"], "closed")


def test_impromptu_quiet_close_7_days(ext):
    s, clock = ext
    out = s.chat.external.create_impromptu("t")
    outsider(s, out)
    empty = s.chat.external.create_impromptu("empty")
    clock["t"] += timedelta(days=7, seconds=1)
    s.chat.close_quiet_groups(clock["t"])
    for gid in (out["group_id"], empty["group_id"]):
        assert group(s, gid)["state"] == "closed"
        assert s.chat.external.show_code(gid) is None
        assert [t for t in lines(s, gid) if t.startswith("closed")] == ["closed: nobody seen for 7 days"]


def test_impromptu_quiet_close_through_sweep(ext):
    s, clock = ext
    out = s.chat.external.create_impromptu("t")
    outsider(s, out)
    clock["t"] += timedelta(days=7, seconds=1)
    s.chat.sweep(clock["t"])
    assert group(s, out["group_id"])["state"] == "closed"
    assert [t for t in lines(s, out["group_id"]) if t.startswith("closed")] == ["closed: nobody seen for 7 days"]


def test_impromptu_id_never_reused(ext, monkeypatch):
    s, _ = ext
    first = s.chat.external.create_impromptu("one")
    s.chat.external.close_impromptu(first["group_id"])  # its code row is gone, the closed group stays
    draws = iter([first["chat_id"], "ch_ZZZZZZ"])
    monkeypatch.setattr(cx, "_draw_chat_id", lambda: next(draws))
    second = s.chat.external.create_impromptu("two")
    assert second["chat_id"] == "ch_ZZZZZZ"


def test_close_then_collect_expires(ext):
    s, _ = ext
    out = s.chat.external.create_impromptu("t")
    req = ask(s, out)
    s.chat.external.decide(rid_of(req), True)
    s.chat.external.close_impromptu(out["group_id"])
    assert status(s, req) == {"state": "expired"}
    assert s.db.scalar("SELECT COUNT(*) FROM chat_members") == 0


def test_impromptu_draft_lease_keeps_open(ext):
    s, clock = ext
    out = s.chat.external.create_impromptu("t")
    got = outsider(s, out)
    now = clock["t"]
    with s.db.tx() as c:
        c.execute("INSERT INTO chat_draft_leases(group_id,browser_id,expires_at,sequence,retain_until) VALUES (?,?,?,?,?)",
                  (out["group_id"], "b" * 8, iso(now + timedelta(minutes=5)), 1, iso(now + timedelta(minutes=20))))
    s.chat.remove_member(s.chat.external.check(got["member_handle"])["id"], "left")
    assert s.db.scalar("SELECT draft_closure_pending FROM chat_groups WHERE id=?", (out["group_id"],)) == 0
    clock["t"] += timedelta(minutes=6)
    s.chat.sweep(clock["t"])
    assert group(s, out["group_id"])["state"] == "open"


def test_push_uses_title(ext):
    s, _ = ext
    sent = []
    s.submit = lambda client, n: sent.append(n)  # type: ignore[method-assign]
    out = s.chat.external.create_impromptu("Plan review")
    ask(s, out)
    msg = sent[-1].message
    assert 'impromptu chat "Plan review"' in msg and "impromptu:ch_" not in msg


def test_local_session_joins_impromptu(ext):
    """Review Focus 2: a session already in its folder chat joins an impromptu chat through the link: the relay never
    sees the impromptu wakes, and its folder membership is untouched."""
    import asyncio
    s, _ = ext
    local = join(s, "s1")
    other = join(s, "s2")
    out = s.chat.external.create_impromptu("t")
    got = outsider(s, out)
    s.chat.post_owner(out["group_id"], "hello impromptu")
    s.chat.post(other["member_handle"], "folder message")
    claimed = asyncio.run(s.chat.claim_host(AGENT, "w1", 0))
    assert claimed is not None and claimed["member_id"] == local["member_id"]
    assert "hello impromptu" not in claimed["text"]
    pend = s.db.query("SELECT w.state FROM chat_wakes w JOIN chat_members m ON m.id=w.member_id WHERE m.group_id=?",
                      (out["group_id"],))
    assert [r["state"] for r in pend] == ["pending"]  # waits for the outside waiter
    m = s.db.one("SELECT left_at FROM chat_members WHERE id=?", (local["member_id"],))
    assert m["left_at"] is None and group(s, local["group_id"])["state"] == "open"


def test_reserved_host_refused():
    cfg = make_config().model_dump(mode="json")
    cfg["clients"]["agent"] = {"token_sha256": "a" * 64, "scopes": ["chat"], "chat_host": "impromptu"}
    with pytest.raises(ValidationError):
        NotifyConfig.model_validate(cfg)


def test_folders_hide_impromptu(ext):
    s, _ = ext
    s.chat.external.create_impromptu("t")
    join(s, "s1")
    assert [f["host"] for f in s.chat.folders()] == ["host-a"]


def test_group_history_finds_no_earlier_chats(ext):
    s, _ = ext
    a = s.chat.external.create_impromptu("one")
    s.chat.external.close_impromptu(a["group_id"])
    b = s.chat.external.create_impromptu("two")
    got = outsider(s, b)
    row = s.chat.external.check(got["member_handle"])
    assert s.db.scalar("SELECT COUNT(*) FROM chat_groups WHERE host='impromptu' AND folder=? AND state='closed'",
                       (b["chat_id"],)) == 0
    assert row["group_id"] == b["group_id"]


# ---------------------------------------------------------------- admin

def test_admin_impromptu_endpoints(fresh):  # noqa: F811
    import httpx
    srv = fresh()
    b = setup_admin(srv)
    ops = b.post("/admin/api/clients/ops", json={"scopes": ["admin"]}, headers=H).json()["token"]
    b.post("/admin/api/clients/agent-a", json={"scopes": ["chat"], "chat_host": "host-a"}, headers=H)
    srv.service.config.server.external_url = BASE
    r = b.post("/admin/api/chats/impromptu", json={"title": "Plan"}, headers=H)
    assert r.status_code == 201 and r.headers["cache-control"] == "no-store"
    out = r.json()
    assert out["group_id"] and re.fullmatch(r"ch_[A-Z2-7]{6}", out["chat_id"]) and out["secret"] in out["paste"]
    assert b.post("/admin/api/chats/impromptu", json={"title": ""}, headers=H).status_code == 422
    assert b.post("/admin/api/chats/impromptu", json={"title": "x" * 61}, headers=H).status_code == 422
    # the listing
    chats = b.get("/admin/api/chats").json()
    g = next(x for x in chats["groups"] if x["id"] == out["group_id"])
    assert g["title"] == "Plan" and g["impromptu"] is True
    f = next(x for x in chats["folders"] if x["id"] == out["group_id"])
    assert f["title"] == "Plan" and f["impromptu"] is True
    # bearer and cross-origin refused
    url = f"{srv.url}/admin/api/chats/impromptu"
    r = httpx.post(url, json={"title": "x"}, headers={"Authorization": f"Bearer {ops}", **H})
    assert r.status_code == 403
    r = b.post("/admin/api/chats/impromptu", json={"title": "x"}, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    r = httpx.post(f"{srv.url}/admin/api/chats/{out['group_id']}/close", headers={"Authorization": f"Bearer {ops}", **H})
    assert r.status_code == 403
    # close
    assert b.post(f"/admin/api/chats/{out['group_id']}/close", headers={"Origin": "https://evil.example"}).status_code == 403
    assert b.post(f"/admin/api/chats/{out['group_id']}/close", headers=H).status_code == 204
    assert b.post(f"/admin/api/chats/{out['group_id']}/close", headers=H).status_code == 409
    assert b.post("/admin/api/chats/grp_nope/close", headers=H).status_code == 404
    # a folder chat cannot be closed through it
    from tests.test_chat_external import _open
    j = _open(srv)
    assert b.post(f"/admin/api/chats/{j['group_id']}/close", headers=H).status_code == 409


def test_admin_impromptu_needs_url(fresh):  # noqa: F811
    srv = fresh()
    b = setup_admin(srv)
    srv.service.config.server.external_url = ""
    assert b.post("/admin/api/chats/impromptu", json={"title": "t"}, headers=H).status_code == 409
