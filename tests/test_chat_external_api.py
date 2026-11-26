"""GET /v1/chat/wait over HTTP: no bearer token, an outside member's handle is the credential."""

from __future__ import annotations

import asyncio
import re

import httpx
import pytest

from notify.chat_external import EXTERNAL_GONE
from tests.test_chat_api import chatlive  # noqa: F401  (fixture re-export)

FOLDER = "/srv/app"
BASE = "https://notify.example.org"
IP = "192.168.1.9"


def setup(srv):
    srv.service.config.server.external_url = BASE
    chat = srv.service.chat
    j = srv.client("hosta").post("/v1/chat/join", json={"kind": "claude", "session_id": "s1", "folder": FOLDER,
                                                        "pid": 5, "pid_start": "x-s1"}).json()
    code = chat.external.create_code(j["group_id"])
    out = chat.external.request_join(code["chat_id"], code["secret"], "desk", None, IP)
    chat.external.decide(out["request"].split(":")[0], True)
    e = asyncio.run(chat.external.join_status(out["request"], 0))
    return j, e


def get(srv, handle, **params):
    return httpx.get(f"{srv.url}/v1/chat/wait", params=params, headers={"X-Member-Handle": handle}, timeout=10)


def test_wait_timeout_204_then_message_then_ack(chatlive):  # noqa: F811
    srv = chatlive
    j, e = setup(srv)
    r = get(srv, e["member_handle"], timeout=0)
    assert r.status_code == 204 and r.content == b""
    srv.service.chat.post_owner(j["group_id"], "hello outside")
    r = get(srv, e["member_handle"], timeout=0)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/plain")
    assert "hello outside" in r.text and e["marker"] in r.text
    ack = re.search(r"\nack: (wt_\w+)$", r.text).group(1)
    assert get(srv, e["member_handle"], timeout=0, ack=ack).status_code == 204
    assert srv.service.db.scalar("SELECT COUNT(*) FROM chat_wakes WHERE state='delivered' AND member_id=?",
                                 (e["member_handle"].split(":")[0],)) == 1


def test_wait_rejects_local_handle(chatlive):  # noqa: F811
    srv = chatlive
    j, e = setup(srv)
    local = get(srv, j["member_handle"], timeout=0)
    junk = get(srv, "garbage:handle", timeout=0)
    assert local.status_code == junk.status_code == 404
    assert local.text == junk.text == EXTERNAL_GONE + ". Do not restart the waiter."
    assert "Do not restart the waiter" in local.text and "ack:" not in local.text
    assert srv.service.db.scalar("SELECT status FROM chat_members WHERE id=?", (j["member_id"],)) != "free"


def test_wait_404_after_membership_ends(chatlive):  # noqa: F811
    srv = chatlive
    j, e = setup(srv)
    srv.service.chat.remove_member(e["member_handle"].split(":")[0], "removed")
    r = get(srv, e["member_handle"], timeout=0)
    assert r.status_code == 404 and "membership ended" in r.text and "ack:" not in r.text


def test_wait_bounds(chatlive):  # noqa: F811
    srv = chatlive
    j, e = setup(srv)
    assert get(srv, e["member_handle"], timeout=56).status_code == 422
    assert httpx.get(f"{srv.url}/v1/chat/wait").status_code == 422  # no handle header
