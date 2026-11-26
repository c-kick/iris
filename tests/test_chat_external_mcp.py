"""/mcp/join: outside agents, no bearer token, the shared chat tools behind an external-handle guard."""

from __future__ import annotations

import base64
import json

import anyio
import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

from notify.chat import MEMBER_GONE
from notify.chat_external import EXTERNAL_GONE, JOIN_REFUSED
from tests.test_chat_api import chatlive  # noqa: F401  (fixture re-export)
from tests.test_mcp import payload, run_session

FOLDER = "/srv/app"
BASE = "https://notify.example.org"

JOIN_TOOLS = {"chat_join", "chat_join_status", "group_post", "group_read", "group_claim", "group_unclaim",
              "group_leave", "group_file", "group_history", "group_role", "group_confirm_request",
              "group_confirm_status", "group_confirm_cancel"}


def join_session(srv, fn):
    async def main():
        async with streamablehttp_client(f"{srv.url}/mcp/join") as (r, w, _):  # no Authorization header
            async with ClientSession(r, w) as session:
                await session.initialize()
                return await fn(session)
    return anyio.run(main)


def text(result):
    return result.content[0].text


def setup(srv):
    srv.service.config.server.external_url = BASE
    j = srv.client("hosta").post("/v1/chat/join", json={"kind": "claude", "session_id": "s1", "folder": FOLDER,
                                                        "pid": 5, "pid_start": "x-s1"}).json()
    return j, srv.service.chat.external.create_code(j["group_id"])


def approved(srv, code, label="desk"):
    async def ask(s):
        return payload(await s.call_tool("chat_join", {"chat_id": code["chat_id"], "secret": code["secret"],
                                                       "label": label}))
    out = join_session(srv, ask)
    assert out["state"] == "pending" and out["request"]
    srv.service.chat.external.decide(out["request"].split(":")[0], True)

    async def status(s):
        return payload(await s.call_tool("chat_join_status", {"request": out["request"]}))
    return join_session(srv, status)


def test_join_tools_list_exact(chatlive):  # noqa: F811
    async def flow(s):
        return {t.name for t in (await s.list_tools()).tools}
    assert join_session(chatlive, flow) == JOIN_TOOLS


def test_mcp_still_needs_token(chatlive):  # noqa: F811
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    h = {"Accept": "application/json, text/event-stream"}
    assert httpx.post(f"{chatlive.url}/mcp", json=body, headers=h).status_code == 401
    assert httpx.post(f"{chatlive.url}/mcp/join", json=body, headers=h).status_code == 200


def test_join_mcp_accepts_lan_host(chatlive):  # noqa: F811
    r = httpx.post(f"{chatlive.url}/mcp/join", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
                   headers={"Host": "192.168.1.10:8930", "Accept": "application/json, text/event-stream"})
    assert r.status_code == 200 and "chat_join" in r.text


def test_end_to_end_join_post_read(chatlive):  # noqa: F811
    srv = chatlive
    j, code = setup(srv)
    got = approved(srv, code)
    assert got["state"] == "approved" and got["member_handle"] and "/v1/chat/wait" in got["wait_command"]
    h = got["member_handle"]

    async def flow(s):
        post = payload(await s.call_tool("group_post", {"member_handle": h, "text": "hello from outside"}))
        read = payload(await s.call_tool("group_read", {"member_handle": h, "all": True}))
        return post, read

    post, read = join_session(srv, flow)
    assert post["message_id"]
    assert any("hello from outside" in m["text"] for m in read["messages"])
    seen = srv.service.chat.read(j["member_handle"], all=True)
    mine = next(m for m in seen["messages"] if "hello from outside" in m["text"])
    assert f"{got['name']} (outside agent)" in mine["text"]
    assert srv.service.db.scalar("SELECT COUNT(*) FROM chat_messages WHERE author='claude' AND author_member_id=?",
                                 (h.split(":")[0],)) == 1


def test_local_handle_refused_on_join_mcp(chatlive):  # noqa: F811
    srv = chatlive
    j, code = setup(srv)

    async def flow(s):
        a = await s.call_tool("group_read", {"member_handle": j["member_handle"]})
        b = await s.call_tool("group_read", {"member_handle": "garbage"})
        c = await s.call_tool("group_post", {"member_handle": j["member_handle"], "text": "x"})
        return a, b, c

    for r in join_session(srv, flow):
        assert r.isError and EXTERNAL_GONE in text(r) and MEMBER_GONE not in text(r)
    assert len({text(r) for r in join_session(srv, flow)[:2]}) == 1


def test_external_handle_refused_on_mcp(chatlive):  # noqa: F811
    srv = chatlive
    j, code = setup(srv)
    got = approved(srv, code)

    async def flow(s):
        return await s.call_tool("group_read", {"member_handle": got["member_handle"]})

    r = run_session(srv, "hosta", flow)
    assert r.isError and MEMBER_GONE in text(r)
    r = run_session(srv, "bot", flow)
    assert r.isError and MEMBER_GONE in text(r)


def _post(srv, h, b64):
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "group_post", "arguments": {
        "member_handle": h, "text": "file", "files": [{"filename": "a.txt", "content_type": "text/plain",
                                                        "data_b64": b64}]}}}
    return httpx.post(f"{srv.url}/mcp/join", json=body, timeout=20,
                      headers={"Accept": "application/json, text/event-stream"})


def test_body_cap_on_join_mcp(chatlive):  # noqa: F811
    srv = chatlive
    j, code = setup(srv)
    h = approved(srv, code)["member_handle"]
    assert _post(srv, h, base64.b64encode(b"x" * 100_000).decode()).status_code == 401  # unauthenticated cap
    r = _post(srv, h, base64.b64encode(b"hello " * 4000).decode())  # about 24 KiB decoded
    assert r.status_code == 200 and not json.loads(r.text)["result"].get("isError")


def test_chat_join_error_never_echoes_secret(chatlive):  # noqa: F811
    srv = chatlive
    j, code = setup(srv)

    async def flow(s):
        a = await s.call_tool("chat_join", {"chat_id": code["chat_id"], "secret": code["secret"], "label": 5})
        b = await s.call_tool("chat_join", {"chat_id": code["chat_id"], "secret": code["secret"], "label": "x" * 300})
        c = await s.call_tool("chat_join", {"chat_id": code["chat_id"], "secret": "WRONG-WRONG", "label": "ok"})
        d = await s.call_tool("chat_join", {"chat_id": code["chat_id"], "secret": 12345, "label": "ok"})
        return a, b, c, d

    a, b, c, d = join_session(srv, flow)
    for r in (a, b, c, d):
        assert r.isError and code["secret"] not in text(r) and code["secret"].replace("-", "") not in text(r)
    assert JOIN_REFUSED in text(c)
    assert srv.service.db.scalar("SELECT COUNT(*) FROM chat_join_requests") == 0


def test_chat_join_status_bad_token(chatlive):  # noqa: F811
    async def flow(s):
        return await s.call_tool("chat_join_status", {"request": "rqj_nope:nope"})
    r = join_session(chatlive, flow)
    assert r.isError and JOIN_REFUSED in text(r)
