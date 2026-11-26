# External Chat Members Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code session on any LAN machine joins an open Iris folder chat by chat ID + secret, after the owner approves, and hears new messages through a `curl` long-poll waiter.

**Architecture:** A new module `notify/chat_external.py` (class `ExternalChat`, reachable as `svc.chat.external`) owns join codes, join requests, the external guard, the waiter and the external stale sweep. `notify/chat.py` gets small exclusions so the relay and the relay-gated sweep never touch `external=1` members. A second, bearer-less MCP app at `/mcp/join` registers the shared chat tools with an external-handle guard.

**Tech Stack:** Python 3.12, FastAPI, SQLite (WAL), official MCP SDK (`FastMCP`, streamable HTTP), vanilla JS admin UI.

**Spec:** `docs/superpowers/specs/2026-11-26-external-chat-members-design.md` (read it first; this plan does not repeat its reasoning).

## Global Constraints

- External members are Claude only: `kind='claude'`, `external=1`, `session_id='ext-<member id>'`, pid/pid_start NULL, `client_id='external'`.
- Schema changes are additive (`CREATE TABLE IF NOT EXISTS`, `_add_missing_columns`); no table rebuilds.
- Secret: 128 bits, base32, dashes every 4 chars; stored `MasterKey.encrypt`ed **and** as `hash_token` sha256. Public ID: `ch_` + 6 base32 chars.
- Secret only ever in the response of a signed-in browser session (`client.via_session`); never in events, logs, pushes, frames, `group_read`.
- Handles on `/mcp/join` and `/v1/chat/wait`: `external=1` only; anything else → `EXTERNAL_GONE` / 404. External handles on `/mcp` and bearer `/v1/chat/*`: the fixed `MEMBER_GONE` text / 404.
- Long polls cap at **55 s** (`chat_join_status`, `/v1/chat/wait`) and wait on `svc.bus.wait()`.
- External stale after **600 s** unseen; *unknown* status after **120 s** without contact; join request TTL **30 min** (pending, and approved-but-uncollected).
- Rate limits: 5 `chat_join` calls per 10 min per source IP (`clientip.client_ip`); at most 10 pending requests per group; over → `TooMany` (429 / tool error).
- System lines fixed text; label/model/IP only in owner-facing output (Chats JSON via session, push, decision page).
- Version bump to **0.29.0** (`pyproject.toml`, `notify/__init__.py`).
- Tests: `.venv/bin/python -m pytest -p no:warnings -o addopts="" tests/<file>`; whole suite before the final commit. On this shared host cap it: `systemd-run --user --scope -p MemoryMax=768M -p MemorySwapMax=0 -- .venv/bin/python -m pytest -o addopts=""`.
- Commits: author Klaas only, **no** `Co-Authored-By` or "Generated with" lines. Do not push, do not deploy.
- Work on branch `external-chat-members` in the worktree `/home/klaas/iris/.claude/worktrees/external-chat-members` (main is shared with other sessions). Nothing is deployed before every task is done.
- New tables reference `chat_groups(id)` with `ON DELETE CASCADE` (foreign keys are on, `db.py`); retention (`core.py`, the chat block) and `Chat._purge_groups` also delete `chat_join_requests` and `chat_join_codes` of the groups they remove, before `chat_groups`.
- `FastMCP(...)` for `/mcp/join` passes `host="0.0.0.0"` like `build_mcp`, or the SDK's DNS-rebinding protection refuses LAN Host headers.
- On `/mcp/join` every `MemberGone` (from the guard or from core calls) becomes `EXTERNAL_GONE = "membership ended: you are no longer in this chat; ask the owner for a new chat ID and secret"`, identical for garbage, local and ended handles. The `/v1/chat/wait` 404 body is `EXTERNAL_GONE + ". Do not restart the waiter."`.
- `chat_join` arguments are checked by hand (`str`, length) with fixed error texts; no error ever echoes the secret.
- Responses that carry the secret send `Cache-Control: no-store`.

## Where this plan deviates from the spec

- Rate limits: a new in-memory sliding-window counter on `ExternalChat` (keyed `client_ip`, clock `self.chat.now`, raises `TooMany`), not `admin.Throttle`, which is a failure lockout and cannot count successful requests.
- Take-back of a stale external member lives in `ExternalChat.check` (the external guard), not `member_from_handle`.
- Status is stored in `chat_members.status` (free/busy, cleared to unknown by the sweep), not kept in memory: after a restart a member can show its last status for up to 120 s.
- The waiter's answer ends with `ack: wt_…`; the agent reruns the command from its join answer with `&ack=<id>`. Iris never hands out a command inside an answer that also holds other members' text. The spec's "a test shows that a 404 ends the loop" becomes: the 404 body carries the stop text and no `ack:` line (the loop itself runs in the agent).
- Retention is not "unchanged": it also deletes the two new tables (see Global Constraints).
- *New secret* keeps the public chat ID and replaces only the secret.

## Rollback

- The schema is additive and the FKs cascade, so 0.28.1 runs on the new database. Before downgrading, end external memberships so the old relay and sweep do not see them: `UPDATE chat_members SET left_at=<now>, leave_reason='ended' WHERE external=1 AND left_at IS NULL`.
- The first deploy needs a manual check from a non-localhost machine (the Windows desktop): register `iris-join`, `tools/list`, join, approve, wait, post, and see how Claude Code handles a 401 from an oversized post on `/mcp/join` (no OAuth prompt expected). This plan stops before deploy.

## Review Focus

1. A waiter answer lost in transit (curl killed, connection dropped): the same messages must come again on the next `/wait` without the matching `ack` — test in Task 4.
2. A local member's handle presented on `/v1/chat/wait` and `/mcp/join` must fail exactly like a garbage handle (no oracle) — tests in Tasks 3 and 5.
3. The external member is removed (owner *Remove*, or `close_quiet_groups`) while its waiter is parked: the wait returns 404 with `EXTERNAL_GONE` promptly, not after 55 s — test in Task 4.
4. Owner rotates or deletes the secret while a request is pending: the pending request stays decidable; new `chat_join` with the old secret fails — tests in Task 2 (rotate and delete).
5. Paused group: an external member gets no agent wakes while paused, and gets the held ones after resume, like local members — test in Task 4.

---

### Task 1: Schema, `ExternalChat` skeleton and join codes

**Files:**
- Modify: `notify/db.py` (new `_add_chat_external()` called after the last `_add_missing_columns` block in the migration sequence)
- Create: `notify/chat_external.py`
- Modify: `notify/chat.py` (`Chat.__init__`: `self.external = ExternalChat(self)`)
- Modify: `notify/app.py` (after the service is built: `service.chat.external.master_key = store.key`)
- Modify: `notify/admin.py` (join-code endpoints)
- Test: `tests/test_chat_external.py`

**Interfaces:**
- Produces:
  - Tables: `chat_join_codes(group_id TEXT PRIMARY KEY REFERENCES chat_groups(id) ON DELETE CASCADE, public_id TEXT NOT NULL UNIQUE, secret_enc TEXT NOT NULL, secret_sha256 TEXT NOT NULL, created_at TEXT NOT NULL)`;
    `chat_join_requests(id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE, label TEXT NOT NULL, model TEXT, source_ip TEXT, state TEXT NOT NULL CHECK(state IN ('pending','approved','denied','expired','collected')), request_sha256 TEXT NOT NULL, decision_sha256 TEXT, message_id TEXT, member_id TEXT, created_at TEXT NOT NULL, decided_at TEXT, collected_at TEXT)` + index on `(group_id, state)`.
  - Columns: `chat_members.external INTEGER NOT NULL DEFAULT 0`, `chat_members.label TEXT`, `chat_wakes.wait_id TEXT`.
  - `ExternalChat.master_key: MasterKey | None` (None → creating a code raises `Invalid("no master key")`).
  - `ExternalChat.create_code(group_id: str) -> dict` → `{"chat_id", "secret", "paste", "setup"}`; on an existing code it keeps `public_id` and replaces the secret (= *New secret*); a new `public_id` retries on a UNIQUE collision. `Invalid` when the group is not open.
  - `ExternalChat.normalise_secret(s: str) -> str`: strip spaces and dashes, uppercase, re-insert dashes every 4 chars; used before hashing in Task 2.
  - `ExternalChat.show_code(group_id: str) -> dict | None` (same shape, decrypts).
  - `ExternalChat.delete_code(group_id: str) -> None` (*Stop outside joins*).
  - `ExternalChat.paste_block(chat_id, secret) -> tuple[str, str]`: the spec's paste text and the `claude mcp add --transport http iris-join <base>/mcp/join` line; `Invalid("server.external_url is not set")` when `external_base(config)` is empty.
  - Codes are deleted when the group closes, in both close paths: `Chat._close_empty_group` and the member-less close in `Chat.close_quiet_groups` (`DELETE FROM chat_join_codes WHERE group_id=?`).
  - Retention in `core.py` and `Chat._purge_groups` delete `chat_join_requests` and `chat_join_codes` of the removed groups before `chat_groups`.
  - Admin (session only, `require_session`): `GET /admin/api/chats/groups/{gid}/join-code` (200 with the shape, or `{"code": null}`), `POST …/join-code` (create/rotate), `DELETE …/join-code` (204). A bearer admin token → 403. GET/POST send `Cache-Control: no-store`.

- [ ] **Step 1: Write failing tests** in `tests/test_chat_external.py` (helpers: `build`, `join` from `tests.test_chat_core`; set `s.chat.external.master_key = MasterKey(tmp_path / "k")`; `external_url="https://notify.example.org"`):
  - `test_code_create_show_rotate_delete`: create → `chat_id` matches `^ch_[A-Z2-7]{6}$`, secret matches `^([A-Z2-7]{4}-){6}[A-Z2-7]{2}$` (26 base32 chars of 128 bits); `show_code` equals it; create again → different secret; `delete_code` → `show_code is None`.
  - `test_code_stored_encrypted`: the DB row's `secret_enc` does not contain the secret; `secret_sha256 == hash_token(secret)`.
  - `test_code_needs_open_group_and_url`: closed group → `Invalid`; no `external_url` → `Invalid`.
  - `test_code_gone_when_group_closes`: last member leaves → no `chat_join_codes` row; same for a member-less group closed by `close_quiet_groups`.
  - `test_retention_and_folder_delete_with_join_rows`: a closed group with a code row and a join request is pruned by retention, and `delete_folder(with_history=True)` removes one, without `IntegrityError`.
  - `test_rotate_keeps_public_id`.
  - `test_code_never_in_events`: after create/rotate, no row of `events` contains the secret.
  - Admin API (in `tests/test_chat_admin.py` style, signed-in session): GET/POST/DELETE work; the same with a bearer admin token → 403.
- [ ] **Step 2: Run**, expect FAIL (`ImportError`/`AttributeError`).
- [ ] **Step 3: Implement** the schema, `ExternalChat` code methods, the `Chat.__init__` and `app.py` wiring, close-path cleanup, and the three admin routes.
- [ ] **Step 4: Run** `tests/test_chat_external.py tests/test_chat_schema.py tests/test_chat_admin.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): join codes for outside agents (schema, ExternalChat, admin endpoints)`.

### Task 2: Join requests, the owner's decision and collecting the handle

**Files:**
- Modify: `notify/chat_external.py`, `notify/chat.py` (sweep calls `self.external.expire_requests(now)`), `notify/admin.py` (decide endpoints, thread JSON), `notify/chat_decide.py` (phone page)
- Test: `tests/test_chat_external.py`

**Interfaces:**
- Consumes: Task 1 tables and code methods.
- Produces:
  - `ExternalChat.request_join(chat_id: str, secret: str, label: str, model: str | None, source_ip: str) -> dict` → `{"state": "pending", "request": "<rid>:<token>", "note": …}`. Bad ID or bad secret → `NotFound(JOIN_REFUSED)` where `JOIN_REFUSED = "unknown chat or wrong secret"` (identical for both). The secret goes through `normalise_secret` first. Label: `_clean_desc(" ".join(label.split()))`, 1–80 chars after cleaning, else `Invalid`; model through `clean_model`. Rate limits: the sliding window (see deviations), `TooMany`; a wrong secret counts.
  - Writes system line `f"An outside agent asks to join (request {rid})"` (wakes nobody: use `_add_message`, not `_post`), event `group.join_requested` with `{group_id, request_id}` only, and a push like `Chat._push_history` (title "Outside agent join request", message with label/model/IP, Approve/Deny links to `/admin/decide-join/{rid}?k=<code>` when `external_url` is set; `idempotency_key=f"chat-join:{rid}"`).
  - `ExternalChat.decide(request_id: str, approve: bool, by: str = "admin-ui") -> None`: `Conflict` unless pending; system line `f"join request {rid} approved"` / `f"join request {rid} denied"`.
  - `async ExternalChat.join_status(request: str, wait: float = 55) -> dict`: parses `<rid>:<token>`, checks `request_sha256`; wrong → `NotFound(JOIN_REFUSED)`. Long-polls on `svc.bus.wait` until state ≠ pending or timeout. Returns `{"state": "pending"|"denied"|"expired"}`, or on `approved` creates the member (once, inside one tx that first requires `chat_groups.state='open'`; a closed group sets the request `expired` and returns `expired`; state → `collected`) and returns `{"state": "approved", "member_handle", "name", "marker", "context", "wait_command"}`; a later call → `{"state": "collected", "note": "already collected"}`.
  - `ExternalChat.wait_command(handle: str) -> str`: exactly `curl -sS --fail-with-body -m 70 -H "X-Member-Handle: <handle>" "<base>/v1/chat/wait?timeout=55" || sleep 30` with `<base>` = `external_base(config)`; the agent appends `&ack=<id>` inside the quotes (the context says exactly how, with an example).
  - Member creation: `Chat._insert_member(c, group_id, host, folder, member_id, "claude", f"ext-{member_id}", None, None, "external", sha, now, note="joined the chat (outside agent)")`, then `UPDATE chat_members SET external=1, label=?, model=?`.
  - `ExternalChat.context(out: dict) -> str`: like `Chat.join_context(report_in=True)` but without the `send_notification` sentence, plus: not on this host, no shared files, paths are on the other machine, file posts limited to ~48 KiB, only images/text fetchable; the waiter rules: run `wait_command` as a background command. Output ending in a line `ack: wt_…` (the last line, outside any frame): act on the messages, then rerun the command with `&ack=<that id>`. Output containing "membership ended": stop, do not restart. Empty output: rerun the previous command unchanged. Any other output (an error): rerun the previous command unchanged (the `|| sleep 30` already waited). Reuse `CONFIRM_RULE`, time-zone and marker sentences — extract the shared sentences of `join_context` into a helper rather than copying them.
  - `ExternalChat.expire_requests(now)`: pending older than 30 min and approved-not-collected older than 30 min after `decided_at` → `expired`; pending and approved requests of a group that closed → `expired`.
  - Admin: `POST /admin/api/chats/join-requests/{rid}/approve|deny` (204; 404/409 mapping as `_history_decision`). Thread messages JSON: `m["join_request"] = {"id", "state"}` plus, when `client.via_session`, `"label"`, `"model"`, `"source_ip"`. Thread response: `pending_join_requests: [ids]` (like `pending_history_requests`). Folder row (`_folder_out`): `pending_join_requests: int`.
  - Phone page `GET/POST /admin/decide-join/{rid}` mirroring `history_page`/`history_decide` (code check, single use).

- [ ] **Step 1: Write failing tests:**
  - `test_join_request_bad_id_and_bad_secret_same_error`: both raise `NotFound` with `str(e) == JOIN_REFUSED`.
  - `test_join_request_line_is_fixed`: label `"desktop · D:\\work"` → the system line text is exactly `f"An outside agent asks to join (request {rid})"`; the label is in no `chat_messages.text` and no `events.data`.
  - `test_join_request_push_has_label_and_links`: the submitted notification message contains the label and the IP; actions approve/deny present with `external_url`.
  - `test_join_status_pending_then_approved_collects_once`: `join_status(wait=0)` → pending; `decide(approve)` → `join_status` returns handle, `name`, `marker`, `wait_command` containing `/v1/chat/wait`; member row `external=1, kind='claude', session_id LIKE 'ext-%'`; second call → `collected`.
  - `test_member_created_only_on_collect`: after approve and before `join_status`, no new `chat_members` row.
  - `test_denied_and_expired`: deny → `denied`; a pending request 31 min old after `sweep` → `expired`.
  - `test_rate_limits`: 6th `request_join` from one IP in 10 min → `TooMany`; 11th pending in one group → `TooMany`.
  - `test_rotate_keeps_pending_request` and `test_delete_keeps_pending_request` (Review Focus 4): request, then `create_code` again / `delete_code`; the old request is still `decide`-able; a new `request_join` with the old secret → `JOIN_REFUSED`.
  - `test_collect_after_close_expires`: approve, close the group, `join_status` → `expired`, no member row.
  - `test_secret_without_dashes_accepted`: lowercase, no dashes → pending.
  - `test_join_context_unchanged`: `Chat.join_context` output for a fixed input (frozen clock) is byte-identical to a string captured before the refactor (capture it in Step 1, before Step 3 touches the code).
  - `test_context_has_no_send_notification`: `"send_notification" not in context` and the marker is in it; `wait_command` contains `/v1/chat/wait?timeout=55` and the handle.
  - Admin approve/deny endpoints and the `join_request` message field (label only via session).
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_external.py tests/test_chat_history.py tests/test_chat_admin.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): outside agents ask to join; the owner approves or denies`.

### Task 3: Keep the relay away; guard, frames, liveness

**Files:**
- Modify: `notify/chat.py`, `notify/chat_external.py`, `notify/chat_api.py`
- Test: `tests/test_chat_external.py`

**Interfaces:**
- Consumes: Task 2 member rows.
- Produces:
  - `chat.py` exclusions (`AND m.external=0`): `_claim_once` (both selects); `heartbeat`: the per-alive `UPDATE … last_seen_at` and the open-members select (the stale-rejoin select is already safe through `m.pid IS NOT NULL`); `confirm`/`release` (the wake lookup); `_sweep_resets`; the relay-gated stale removal in `sweep`; `request_reset` targets (Clear context never reaches external members); `set_status` lookups (a hook cannot change an external member's status), and `_session_args` rejects `session_id` starting with `ext-`.
  - `Chat.check_handle_host(client, handle)`: first, if the parsed member id is an `external=1` member → `raise MemberGone()` (for every client, with or without a chat host).
  - `ExternalChat.check(handle: str, tool_call: bool = True) -> sqlite3.Row`: malformed/unknown/local/left → `MemberGone`; a member with `external=1, leave_reason='stale'`, `left_at` within `STALE_REJOIN_SECONDS`, group open → `Chat._take_back(c, m, now)` then return it. Stamps `last_seen_at=now`. With `tool_call=True` (every MCP tool call) it also sets `status='busy'` and confirms this member's claimed waiter wakes (`waiter_id='ext:<mid>'`) with `_confirm_wake` (spec: a tool call proves the earlier answer arrived). `_confirm_wake(c, wake_id)` is extracted from `Chat.confirm` in this task.
  - `Chat.author_desc`: for an external author → `f"{who(kind, name, id)} (outside agent)"` (no host/folder, no label).
  - `Chat._members`: adds `"external": bool(r["external"])`; never the label.
  - `Chat.remove_member`: for an external member and reason `stale` the note is `" (no longer reachable)"`.
  - `ExternalChat.sweep(now)` (called from `Chat.sweep` with no relay condition): `external=1` members with `last_seen_at < now-600s` → `remove_member(id, "stale")`; those with no contact for 120 s and status not `unknown` → `status=NULL` (shows unknown) — except members with an open waiter (`ExternalChat.waiting: dict[str, int]`, Task 4 maintains it).
  - Admin member JSON (`admin.py` group members): `external`, and with a session `label`; `resettable=False, reset_note="outside agent"` for external members.
  - `group_file` for external members: the note for a non-image, non-text file says "not available to outside agents" instead of `notify-chat file` (pass an `external` flag to `files.for_agent` or replace the note in the external tool).

- [ ] **Step 1: Write failing tests:**
  - `test_relay_never_claims_external_wake`: an external member and a local member; owner posts; `claim_host(AGENT, …, wait=0)` returns only the local member's wake; `heartbeat(AGENT, [])["members"]` has no external member.
  - `test_relay_sweep_spares_external_until_10_min`: `relay_seen` active for host-a; external `last_seen_at` 9 min ago → still a member after `sweep`; 10 min + 1 s → left with reason `stale` and line ending `"(no longer reachable)"`.
  - `test_external_handle_refused_on_bearer_paths`: `check_handle_host(AGENT, ext_handle)` and `check_handle_host(NOHOST, ext_handle)` raise `MemberGone`; `POST /v1/chat/leave` with the external handle → 404.
  - `test_local_handle_refused_by_external_check`: `external.check(local_handle)` raises `MemberGone` with the same message as `external.check("garbage")`.
  - `test_external_frame_says_outside_agent`: a post by the external member framed for a local member contains `"(outside agent)"` and not the label nor `host-a:`.
  - `test_stale_external_comes_back`: swept stale, then `external.check(handle)` within the hour → back, same name, `"is back"` line.
  - `test_hook_cannot_touch_external`: `set_status(AGENT, kind='claude', session_id='ext-<id>', …)` leaves the external member's status unchanged; `join(..., session_id='ext-x')` → `Invalid`.
  - `test_reset_skips_external`: `request_reset(group_id)` creates no reset for the external member.
  - `test_tool_call_confirms_waiter_batch`: a claimed `ext:` wake becomes `delivered` after `check(handle)`.
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_external.py tests/test_chat_relay.py tests/test_chat_wakes.py tests/test_chat_lifecycle.py tests/test_chat_status.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): the relay and its sweep leave outside agents alone`.

### Task 4: The waiter `GET /v1/chat/wait`

**Files:**
- Modify: `notify/chat_external.py`, `notify/chat.py` (sweep: skip `ext:` claims; uses `_confirm_wake` from Task 3), `notify/chat_api.py`
- Test: `tests/test_chat_external.py`, `tests/test_chat_external_api.py`

**Interfaces:**
- Consumes: Task 3 `check`, exclusions.
- Produces:
  - `async ExternalChat.wait(handle: str, timeout: float, ack: str | None) -> tuple[str, str] | None` → `(body_text, wait_id)` or None on timeout. Only the newest waiter of a member gets batches: `ExternalChat.generation[mid]` increments on each call; an older parked call sees the change and returns None (204) at once.
    1. `check(handle, tool_call=False)` (MemberGone → caller returns 404); mark waiting (`waiting[mid] += 1`, `status='free'`), decrement in `finally`.
    2. If `ack` names this member's batch (`chat_wakes.wait_id=ack` and the wake belongs to this member, whether still `claimed` or returned to `pending`): `_confirm_wake` each.
    3. Claimed, unacked wakes of this member (`waiter_id='ext:<mid>'`): re-issue them at once under a new `wait_id`.
    4. Else claim all pending wakes of this member (same pause rule as `_claim_once`: `g.paused=0 OR author='system'`), `state='claimed'`, `claimed_at=now`, `waiter_id='ext:<mid>'`, `wait_id=new_id("wt")`; if none, `await svc.bus.wait(min(left, 5))` and loop; each loop re-checks the member is still in its group with a read-only query (a removed member or closed group ends the wait promptly with MemberGone). Stamp `last_seen_at` on connect and then at most once per 60 s, as a plain write that does not call `_after_commit` (the bus fires on every commit; a stamp must not wake every waiter).
    5. Body: `"\n\n".join(chat.framed_text(w.message_id, mid) for w in batch)` + `f"\n\nack: {wait_id}"`.
  - Consumes `ExternalChat.wait_command(handle)` from Task 2.
  - Route `GET /v1/chat/wait` in `chat_api.py`, **no** `require(...)` dependency: header `X-Member-Handle` (max 200), query `timeout: float = Query(50, ge=0, le=55)`, `ack: str | None = Query(None, max_length=64)`. 200 `text/plain` with the body; 204 on timeout; 404 `text/plain` body `EXTERNAL_GONE + ". Do not restart the waiter."` on `MemberGone`.
  - The 120 s `CLAIM_TIMEOUT_SECONDS` return-to-pending in `sweep` skips `waiter_id LIKE 'ext:%'` (step 3 redelivers those itself; returning them would deliver twice to an agent that works longer than 2 minutes).

- [ ] **Step 1: Write failing tests:**
  - `test_wait_delivers_and_ack_confirms`: owner posts; `wait(timeout=0)` → body contains the message text and the member's marker and its last line matches `^ack: wt_`; wake `claimed`; `wait(ack=<id>, timeout=0)` → that wake `delivered`, `last_read_rowid` advanced.
  - `test_slow_agent_no_duplicate`: claim a batch, advance the clock 130 s, `sweep`, then `wait(ack=<id>, timeout=0)` → None, the wake `delivered`, delivered once.
  - `test_second_waiter_supersedes_first`: a parked `wait` returns None as soon as a second `wait` for the same member starts; only the second gets the batch.
  - `test_parked_waiter_stamps_rarely`: 50 bus notifies within 10 s cause at most one `last_seen_at` write.
  - `test_lost_answer_redelivered` (Review Focus 1): `wait` → batch; `wait(ack=None)` again → same message text, new wait id; wake still not delivered.
  - `test_wait_returns_on_post`: start `wait(timeout=5)` as a task, post after 0.2 s, task finishes well under 5 s.
  - `test_wait_ends_when_member_removed` (Review Focus 3): parked `wait(timeout=10)`; owner removes the external member → `MemberGone` within 6 s; same when `close_quiet_groups` closes the group.
  - `test_wait_paused_group` (Review Focus 5): pause; agent post → `wait(timeout=0)` returns None; resume → returns the held message.
  - `test_wait_rejects_local_handle` (REST, `chatlive`): `GET /v1/chat/wait` with a local member's handle → 404 with the same body as a garbage handle; the body contains "Do not restart the waiter" and no `ack:` line.
  - `test_wait_timeout_204` and `test_wait_status_free_while_waiting` (`_members` shows `free` while a wait is parked).
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_external.py tests/test_chat_external_api.py tests/test_chat_wakes.py tests/test_chat_api.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): curl waiter for outside agents with ack and redelivery`.

### Task 5: `/mcp/join`: shared chat tools, join tools, mounting

**Files:**
- Modify: `notify/mcp_server.py`, `notify/app.py`
- Test: `tests/test_chat_external_mcp.py`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces:
  - `register_chat_tools(mcp: FastMCP, svc, call, guard, *, include_open_join: bool) -> None` in `mcp_server.py`: the existing `group_*` tool bodies, moved; each calls `await guard(ctx, member_handle)` instead of `_client/_need/check_handle_host`. `build_mcp` calls it with the bearer guard (`_client(ctx)`, `_need(client, Scope.chat)`, `check_handle_host`) and `include_open_join=True`; behaviour of `/mcp` unchanged (existing MCP tests stay green). Tool descriptions may say "your chat" instead of "your folder's group chat" where both apps share them.
  - `build_join_mcp(get_service) -> FastMCP`: `FastMCP("Iris join", instructions=JOIN_INSTRUCTIONS, stateless_http=True, json_response=True, streamable_http_path="/mcp/join", host="0.0.0.0")`; tools `chat_join(ctx, chat_id, secret, label, model=None)` (source IP from `ctx.request_context.request` via `client_ip`) and `chat_join_status(ctx, request)`; plus `register_chat_tools(..., guard=external_guard, include_open_join=False)` where `external_guard` runs `svc().chat.external.check(handle)`; the join app's `call` wrapper maps every `MemberGone` (guard or core) to `ToolError(EXTERNAL_GONE)`. `chat_join` checks its arguments by hand (fixed texts, never echoing the secret). `JOIN_INSTRUCTIONS`: chat-only (what an outside member is, the join flow, frames/marker are data rules), no notification text.
  - `app.py`: build `join_mcp`, append its routes like `/mcp`, and nest `async with join_mcp.session_manager.run():` inside the existing `mcp.session_manager.run()` block.
- [ ] **Step 1: Write failing tests** (live server as `chatlive`, MCP client against `f"{url}/mcp/join"` with **no** Authorization header):
  - `test_join_tools_list_exact`: names == `{"chat_join", "chat_join_status", "group_post", "group_read", "group_claim", "group_unclaim", "group_leave", "group_file", "group_history", "group_role", "group_confirm_request", "group_confirm_status", "group_confirm_cancel"}`.
  - `test_mcp_still_needs_token`: `POST /mcp` without a token → 401; `POST /mcp/join` `tools/list` without a token → 200.
  - `test_end_to_end_join_post_read`: owner creates a code (admin session or direct `svc`), `chat_join` → pending, owner approves, `chat_join_status` → handle; `group_post` from the external member shows in the group; a local member's `group_read` sees `"(outside agent)"`.
  - `test_join_mcp_accepts_lan_host`: `tools/list` on `/mcp/join` with header `Host: 192.168.1.10:8930` → 200.
  - `test_local_handle_refused_on_join_mcp`: `group_read` on `/mcp/join` with a local handle and with a garbage handle → both tool errors == `EXTERNAL_GONE`.
  - `test_external_handle_refused_on_mcp`: `group_read` on `/mcp` (bearer hosta) with the external handle → `MEMBER_GONE`.
  - `test_body_cap_on_join_mcp`: a `group_post` on `/mcp/join` with ~100 KiB of base64 file data → HTTP 401 (BodyLimit's unauthenticated cap; no BodyLimit change); with ~30 KiB → succeeds.
  - `test_chat_join_error_never_echoes_secret`: a `chat_join` with a wrong-type `label` and a valid-looking secret → the error text does not contain the secret.
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_external_mcp.py tests/test_mcp.py tests/test_chat_files_agents.py tests/test_bodylimit.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): /mcp/join for outside agents, sharing the chat tools`.

### Task 6: Chats page

**Files:**
- Modify: `notify/admin_ui/app.js`, `notify/admin_ui/app.css`
- Test: `tests/test_chat_layout.py` (or the nearest existing static-UI test file; follow its pattern)

**Interfaces:**
- Consumes: Task 1 join-code endpoints, Task 2 `join_request` field and approve/deny endpoints, Task 3 member `external`/`label`.
- Produces:
  - Thread header of an open group: button *Outside agent…* → a panel with Chat ID, Secret (copy buttons), the paste block and setup line (copy), *New secret*, *Stop outside joins*; *Create* when there is no code. Errors (no `external_url`) shown inline.
  - System line with `join_request` pending: label, model, IP and Approve/Deny buttons (same markup and handler pattern as `hr`, `data-jreq`); after a decision: `Status: …`. `chatCountsAsNew` counts pending join requests. Folder row tag "join request" when `pending_join_requests`.
  - Member list: an *outside* tag after the name; label shown in the member detail; no *Clear context* item for external members.
  - No content shift: the panel opens in place of nothing else moving (memory rule: no content shift ever) — use the existing popover/menu pattern.
- [ ] **Step 1: Write failing tests:** an `.mjs` render test of the pending join-request card (label, model, IP, Approve/Deny with `data-jreq`) and of the decided state, following the existing `tests/chat-*.test.mjs` pattern; plus layout assertions (`/join-code`, `Outside agent`, the *outside* tag, no Clear context for `resettable=false`) in the style of `tests/test_chat_layout.py`. Buttons disappear on refresh when the id leaves `pending_join_requests`.
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the UI tests (`tests/test_chat_layout.py`, `node --test tests/*.test.mjs` if node is available), expect PASS.
- [ ] **Step 5: Commit** `feat(chats): Chats page lets outside agents in`.

### Task 7: Docs, version, full suite

**Files:**
- Modify: `docs/group-chats.md` (new section "Outside agents (since 0.29.0)": setup on Windows, paste flow, waiter, limits: Claude only, ~48 KiB files, 10-minute stale, trust), `docs/api.md` (`/mcp/join` tools, `GET /v1/chat/wait`, admin join-code and join-request endpoints), `docs/upgrading.md` (0.29.0: additive schema, new unauthenticated paths on the LAN), `README.md` (one bullet), `pyproject.toml`, `notify/__init__.py` → `0.29.0`.
- [ ] **Step 1:** Write the docs; keep the README index style.
- [ ] **Step 2:** Run the whole suite (memory-capped command above); expect all PASS. Fix any regressions.
- [ ] **Step 3: Commit** `0.29.0: outside agents join a chat by ID and secret`.
