"""Zero-config joining for outside agents over plain HTTP (0.30.0): `GET /join` and the REST mirror of the
`/mcp/join` tools. No bearer token anywhere: the chat ID and secret (and the owner's approval) get a request token,
the approved request gives the member handle, and the handle is the credential of the member routes.

Every route reads handles, query values and bodies as raw text and validates by hand. FastAPI's own validation
would answer JSON 422 (which `curl --fail-with-body` prints badly) and an over-long handle would then look
different from a local one. All errors are one plain-text line; nothing echoes a secret, handle or request token.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
from typing import Any, Awaitable, Callable
from urllib.parse import quote

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from .api import service
from .chat import MemberGone
from .chat_external import EXTERNAL_GONE
from .chat_files import decode_post_files
from .clientip import client_ip
from .core import Conflict, Forbidden, Gone, Invalid, NotFound, TooMany

router = APIRouter(tags=["chat"])

NO_STORE = {"Cache-Control": "no-store"}
PLAIN = "text/plain; charset=utf-8"
POST_FILES_LIMIT = "post at most about 48 KiB of files per message"
BODY_KEYS_POST = {"text", "in_reply_to", "fyi", "intent", "serves", "checkpoint", "files"}


def _plain(text: str, status: int, headers: dict[str, str] | None = None) -> Response:
    return Response(text, status_code=status, media_type=PLAIN, headers={**NO_STORE, **(headers or {})})


def _handle(request: Request) -> str:
    h = request.headers.get("x-member-handle", "")
    return h if len(h) <= 200 else ""  # too long to be one: the same as garbage


async def _body(request: Request, allowed: set[str], required: bool = True) -> dict[str, Any]:
    raw = await request.body()
    if not raw.strip():
        if required:
            raise Invalid("send a JSON object as the body")
        return {}
    try:
        body = json.loads(raw)
    except (ValueError, RecursionError):
        raise Invalid("the body is not valid JSON") from None
    if not isinstance(body, dict):
        raise Invalid("the body must be a JSON object")
    if set(body) - allowed:
        raise Invalid("the body has a field this call does not take")
    return body


def _str(body: dict[str, Any], key: str, default: str | None = None, optional: bool = False) -> Any:
    v = body.get(key, default)
    if v is None and optional:
        return None
    if not isinstance(v, str):
        raise Invalid(f"{key} must be text")
    return v


def _flag(body: dict[str, Any], key: str) -> bool:
    v = body.get(key, False)
    if not isinstance(v, bool):
        raise Invalid(f"{key} must be true or false")
    return v


async def _run(fn: Callable[[], Awaitable[Any]]) -> Response:
    """The core call's answer as JSON, or its error as one plain line."""
    try:
        return JSONResponse(await fn(), headers=NO_STORE)
    except MemberGone:  # a garbage, a local and an ended handle: one text
        return _plain(EXTERNAL_GONE, 404)
    except NotFound as e:
        return _plain(str(e), 404)
    except Invalid as e:
        return _plain(str(e), 422)
    except TooMany as e:
        return _plain(str(e), 429)
    except Conflict as e:
        return _plain(f"{e}: {json.dumps(e.detail, default=str)}" if e.detail else str(e), 409)
    except Forbidden as e:
        return _plain(str(e), 403)
    except Gone as e:
        return _plain(str(e), 410)


def _member_route(handler: Callable[..., Awaitable[Any]]) -> Callable[[Request], Awaitable[Response]]:
    """The guard every member route goes through: the handle must be an outside member's (a tool call: busy, the
    waiter's last batch confirmed), then the handler runs with the chat and the handle."""
    async def route(request: Request) -> Response:
        svc = service(request)
        handle = _handle(request)

        async def go() -> Any:
            svc.chat.external.check(handle)
            return await handler(request, svc.chat, handle)
        return await _run(go)
    return route


# ------------------------------------------------------------------ /join and the join requests

@router.get("/join")
async def join_page(request: Request) -> Response:
    try:
        return Response(service(request).chat.external.join_page(), media_type=PLAIN, headers=NO_STORE)
    except Invalid:
        return _plain("Iris cannot give join instructions yet: server.external_url is not set.", 503)


@router.post("/v1/chat/join-requests", status_code=202)
async def join_request(request: Request) -> Response:
    async def go() -> Any:
        body = await _body(request, {"chat_id", "secret", "label", "model"})
        for k in ("chat_id", "secret", "label"):
            if not isinstance(body.get(k), str):
                raise Invalid(f"{k} must be text")
        model = _str(body, "model", optional=True)
        return service(request).chat.external.request_join(body["chat_id"], body["secret"], body["label"], model,
                                                            client_ip(request), variant="rest")
    resp = await _run(go)
    return Response(resp.body, status_code=202, media_type=resp.media_type, headers=NO_STORE) \
        if resp.status_code == 200 else resp


@router.get("/v1/chat/join-requests/status")
async def join_status(request: Request) -> Response:
    raw = request.query_params.get("wait", "50")
    try:
        wait = float(raw) if len(raw) <= 20 else math.nan
    except ValueError:
        wait = math.nan
    if not math.isfinite(wait) or not 0 <= wait <= 55:
        return _plain("wait must be a number of seconds from 0 to 55", 422)
    req = request.headers.get("x-join-request", "")
    return await _run(lambda: service(request).chat.external.join_status(req if len(req) <= 200 else "", wait,
                                                                          variant="rest"))


# ------------------------------------------------------------------ member routes (mirror of the group_* tools)

async def _post(request: Request, chat: Any, handle: str) -> Any:
    body = await _body(request, BODY_KEYS_POST)
    files = decode_post_files(body.get("files"), POST_FILES_LIMIT)
    kw: dict[str, Any] = {"files": files or None, "serves": _str(body, "serves", optional=True),
                          "checkpoint": _flag(body, "checkpoint")}
    return chat.post(handle, _str(body, "text", ""), _str(body, "in_reply_to", optional=True), _flag(body, "fyi"),
                     _flag(body, "intent"), **kw)


async def _read(request: Request, chat: Any, handle: str) -> Any:
    since = request.query_params.get("since")
    if since is not None and len(since) > 100:
        raise Invalid("since must be a message id")
    return chat.read(handle, since, request.query_params.get("all", "").lower() in ("1", "true"))


async def _claim(request: Request, chat: Any, handle: str) -> Any:
    return chat.claim(handle, _str(await _body(request, {"message_id"}), "message_id"))


async def _unclaim(request: Request, chat: Any, handle: str) -> Any:
    return chat.unclaim(handle, _str(await _body(request, {"message_id"}), "message_id"))


async def _leave(request: Request, chat: Any, handle: str) -> Any:
    chat.leave(handle, "left")
    return {"left": True}


async def _role(request: Request, chat: Any, handle: str) -> Any:
    body = await _body(request, {"role", "member"})
    return chat.role(handle, _str(body, "role", ""), _str(body, "member", optional=True))


async def _history(request: Request, chat: Any, handle: str) -> Any:
    body = await _body(request, {"reason"}, required=False)
    return chat.history(handle, _str(body, "reason", optional=True))


async def _confirm_request(request: Request, chat: Any, handle: str) -> Any:
    b = await _body(request, {"action", "target", "details", "request_key"})
    return chat.confirm_request(handle, *(_str(b, k) for k in ("action", "target", "details", "request_key")))


async def _confirm_status(request: Request, chat: Any, handle: str) -> Any:
    b = await _body(request, {"request_id", "action", "target", "details"})
    return chat.confirm_status(handle, *(_str(b, k) for k in ("request_id", "action", "target", "details")))


async def _confirm_cancel(request: Request, chat: Any, handle: str) -> Any:
    return chat.confirm_cancel(handle, _str(await _body(request, {"request_id"}), "request_id"))


for _path, _method, _fn in (("post", "POST", _post), ("read", "GET", _read), ("claim", "POST", _claim),
                            ("unclaim", "POST", _unclaim), ("leave", "POST", _leave), ("role", "POST", _role),
                            ("history", "POST", _history), ("confirm-request", "POST", _confirm_request),
                            ("confirm-status", "POST", _confirm_status), ("confirm-cancel", "POST", _confirm_cancel)):
    router.add_api_route(f"/v1/chat/member/{_path}", _member_route(_fn), methods=[_method])


def _int(request: Request, key: str, default: int | None) -> int | None:
    raw = request.query_params.get(key)
    if raw is None:
        return default
    if not re.fullmatch(r"[0-9]{1,12}", raw):
        raise Invalid(f"{key} must be a whole number")
    return int(raw)


@router.get("/v1/chat/member/file/{file_id}")
async def member_file(file_id: str, request: Request) -> Response:
    """A chat file for an outside member: an image as its stored bytes, a text file as a page (X-Next-Offset says
    where the next one starts), anything else 415. Always a download, never rendered; inside the same gate as every
    other whole-file fetch."""
    from starlette.background import BackgroundTask
    from .fetchgate import BUSY_HEADERS, FILE_FETCHES, Busy
    chat = service(request).chat
    handle = _handle(request)
    try:
        chat.external.check(handle)
        offset, limit = _int(request, "offset", 0), _int(request, "limit", None)
        if len(file_id) > 64:
            raise NotFound("file not found")
        try:
            release = await FILE_FETCHES.acquire()  # held until the body is sent
        except Busy as e:
            return _plain(str(e), 503, BUSY_HEADERS)
        try:
            stored = await asyncio.to_thread(chat.files.member_get, handle, file_id)
            view = await asyncio.to_thread(chat.files.for_agent, stored, offset or 0, limit, True)
        except BaseException:
            await release()
            raise
    except MemberGone:
        return _plain(EXTERNAL_GONE, 404)
    except NotFound as e:
        return _plain(str(e), 404)
    except Invalid as e:
        return _plain(str(e), 422)
    headers = {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(stored.name or 'file', safe='')}",
               "X-Content-Type-Options": "nosniff", **NO_STORE}
    task = BackgroundTask(release)
    if view.kind == "expired":
        await release()
        return _plain(view.note, 410, headers)
    if view.kind == "image" and stored.data is not None:
        return Response(stored.data, media_type=stored.type, headers=headers, background=task)
    if view.kind == "text" and view.text is not None:
        nxt = re.search(r"call again with offset=(\d+)", view.note or "")
        return Response(view.text, media_type=PLAIN, background=task,
                        headers={**headers, **({"X-Next-Offset": nxt.group(1)} if nxt else {})})
    await release()
    return _plain(view.note, 415, headers)
