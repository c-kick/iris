"""The phone decision page for a group chat history request.

Same pattern as the access-request page (registrations.py): the push links carry a single-use code for one request
(only its hash is stored, cleared on any decision or expiry), opening the page never decides, a button press (POST)
does, and wrong codes are throttled.
"""

from __future__ import annotations

import hmac
import html
from typing import Any
from urllib.parse import parse_qsl

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse

from .auth import hash_token
from .clientip import client_ip
from .chat import _clean_desc, who_push
from .core import Conflict
from .registrations import _page, _when

router = APIRouter(tags=["chat"])


def _gone() -> HTMLResponse:
    return _page("Link no longer valid", """
<h2>This link no longer works</h2>
<p>The request was already decided, has expired, or the link is incomplete.</p>
<p><a class="btn" href="/admin#chats">Open chats</a></p>""", status=410)


def _check_code(request: Request, rid: str, code: str | None, table: str = "chat_history_requests") -> Any:
    """The pending request row if `code` is its current decision code, else None (throttled). `table` is the
    history requests or, for outside agents, the join requests."""
    from .admin import Throttle  # admin imports registrations; import lazily to avoid a cycle

    app = request.app
    if not hasattr(app.state, "decide_throttle"):
        app.state.decide_throttle = Throttle()
    throttle = app.state.decide_throttle
    key = f"decide:{client_ip(request)}"
    svc = app.state.service
    if table == "chat_join_requests":
        svc.chat.external.expire_requests(svc.chat.now())
        r = svc.db.one("SELECT * FROM chat_join_requests WHERE id=?", (rid,))
    else:
        svc.chat.expire_history()
        r = svc.db.one("SELECT * FROM chat_history_requests WHERE id=?", (rid,))
    ok = (r is not None and code and r["state"] == "pending" and r["decision_sha256"]
          and hmac.compare_digest(hash_token(code), r["decision_sha256"]))
    if not ok:  # only misses are throttled: behind a proxy junk probes must not lock out the owner's valid link
        throttle.check(key)
        throttle.fail(key)
        return None
    throttle.ok(key)
    return r


def _who(request: Request, r: Any) -> tuple[str, str, str]:
    row = request.app.state.service.db.one(
        "SELECT m.kind, m.name, g.host, g.folder FROM chat_members m JOIN chat_groups g ON g.id=m.group_id"
        " WHERE m.id=?", (r["member_id"],))
    return who_push(row["kind"], row["name"], r["member_id"]), _clean_desc(f"{row['host']}:{row['folder']}"), _clean_desc(" ".join(r["reason"].split()))


@router.get("/admin/decide-history/{rid}", include_in_schema=False)
async def history_page(rid: str, request: Request, k: str | None = None, action: str | None = None) -> HTMLResponse:
    r = _check_code(request, rid, k)
    if r is None:
        return _gone()
    e = html.escape
    kind, where, reason = _who(request, r)
    approve = '<button class="btn primary" name="decision" value="approve"{af}>Approve</button>'
    deny = '<button class="btn danger" name="decision" value="deny"{af}>Deny</button>'
    first, second = (deny, approve) if action == "deny" else (approve, deny)
    buttons = first.format(af=" autofocus") + second.format(af="")
    return _page("Group chat history request", f"""
<h2>{e(kind)} wants to read earlier chats</h2>
<p class="hint">In {e(where)}, asked {e(_when(r['created_at']))}</p>
<p>Reason it gave:</p>
<p><q>{e(reason)}</q></p>
<p>If you approve, it can read the last closed chats of this folder once, as history.</p>
<form method="post" action="/admin/decide-history/{e(rid)}">
  <input type="hidden" name="k" value="{e(k or '')}">
  <div class="decide-buttons">{buttons}</div>
</form>""")


@router.post("/admin/decide-history/{rid}", include_in_schema=False)
async def history_decide(rid: str, request: Request) -> HTMLResponse:
    form = dict(parse_qsl((await request.body()).decode(errors="replace")))
    decision = form.get("decision")
    if decision not in ("approve", "deny"):
        return _page("Choose Approve or Deny", "<h2>Choose Approve or Deny</h2>", status=400)
    r = _check_code(request, rid, form.get("k"))
    if r is None:
        return _gone()
    try:
        request.app.state.service.chat.decide_history(rid, decision == "approve", by="phone link")
    except Conflict:
        return _gone()
    if decision == "approve":
        return _page("Approved", "<h2>Approved</h2><p>The agent can read the earlier chats once. "
                                 "The approval lapses after 30 minutes.</p>")
    return _page("Denied", "<h2>Denied</h2><p>The agent was told. It can ask again later.</p>")


def _join_who(request: Request, r: Any) -> tuple[str, str, str, str]:
    g = request.app.state.service.db.one("SELECT host, folder FROM chat_groups WHERE id=?", (r["group_id"],))
    where = _clean_desc(f"{g['host']}:{g['folder']}") if g is not None else "?"
    return r["label"], r["model"] or "", r["source_ip"] or "?", where


@router.get("/admin/decide-join/{rid}", include_in_schema=False)
async def join_page(rid: str, request: Request, k: str | None = None, action: str | None = None) -> HTMLResponse:
    r = _check_code(request, rid, k, "chat_join_requests")
    if r is None:
        return _gone()
    e = html.escape
    label, model, ip, where = _join_who(request, r)
    approve = '<button class="btn primary" name="decision" value="approve"{af}>Approve</button>'
    deny = '<button class="btn danger" name="decision" value="deny"{af}>Deny</button>'
    first, second = (deny, approve) if action == "deny" else (approve, deny)
    buttons = first.format(af=" autofocus") + second.format(af="")
    return _page("Outside agent join request", f"""
<h2>An outside agent wants to join a chat</h2>
<p class="hint">Chat in {e(where)}, asked {e(_when(r['created_at']))} from {e(ip)}</p>
<p>What it calls itself (not verified):</p>
<p><q>{e(label)}</q>{e(' · ' + model) if model else ''}</p>
<p>If you approve, it becomes a member of the chat and can read and write in it.</p>
<form method="post" action="/admin/decide-join/{e(rid)}">
  <input type="hidden" name="k" value="{e(k or '')}">
  <div class="decide-buttons">{buttons}</div>
</form>""")


@router.post("/admin/decide-join/{rid}", include_in_schema=False)
async def join_decide(rid: str, request: Request) -> HTMLResponse:
    form = dict(parse_qsl((await request.body()).decode(errors="replace")))
    decision = form.get("decision")
    if decision not in ("approve", "deny"):
        return _page("Choose Approve or Deny", "<h2>Choose Approve or Deny</h2>", status=400)
    r = _check_code(request, rid, form.get("k"), "chat_join_requests")
    if r is None:
        return _gone()
    try:
        request.app.state.service.chat.external.decide(rid, decision == "approve", by="phone link")
    except Conflict:
        return _gone()
    if decision == "approve":
        return _page("Approved", "<h2>Approved</h2><p>The agent joins when it collects its answer. "
                                 "The approval lapses after 30 minutes.</p>")
    return _page("Denied", "<h2>Denied</h2><p>The agent was told.</p>")
