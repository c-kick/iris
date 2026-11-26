# Impromptu Chats and Zero-config Joining Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Any agent with a shell joins an Iris chat, impromptu or folder, from "Read <url>/join, then join chat X with secret Y", with no configuration.

**Architecture:** Impromptu chats are `chat_groups` rows on the reserved host `impromptu` (folder = public chat ID, new `title`). A new router `notify/chat_external_api.py` is the REST mirror of the 0.29.0 `/mcp/join` tools, built on the existing `ExternalChat` (`notify/chat_external.py`). `GET /join` serves agent-readable instructions.

**Tech Stack:** Python 3.12, FastAPI, SQLite, vanilla JS admin UI.

**Spec:** `docs/superpowers/specs/2026-11-26-impromptu-chats-design.md` (and 0.29.0's `2026-11-26-external-chat-members-design.md`, still in force).

## Global Constraints

- Work on branch `impromptu-chats` in worktree `/home/klaas/iris/.claude/worktrees/impromptu-chats` (from main 4489314). `.venv` there is a symlink to `/home/klaas/iris/.venv`; never commit it.
- Commits: author Klaas only, **no** `Co-Authored-By` or "Generated with" lines. Do not push or deploy.
- Tests: `systemd-run --user --scope -p MemoryMax=768M -p MemorySwapMax=0 -- .venv/bin/python -m pytest -p no:warnings -o addopts="" <files>`. The full suite does not fit in 768M in one run: run it in two halves (sorted `tests/test_*.py`, split in the middle). These 5 fail on main already and are not ours: `test_frame_header_says_iris`, `test_brand_assets_are_shipped_and_linked`, `test_page_shows_the_model_next_to_the_agent_kind`, `test_no_take_back_when_the_group_closed_or_the_session_joined_again`, `test_start_writes_state_0600_and_context`.
- Reserved host: `IMPROMPTU_HOST = "impromptu"` (in `chat_external.py`). Config validation refuses `chat_host: impromptu`.
- Every token-free route: local handles fail exactly like garbage (`EXTERNAL_GONE`, 404); outside handles stay refused on bearer routes (0.29.0, unchanged).
- Token-free errors are `text/plain` one-liners (so `curl --fail-with-body` prints them); never echo a secret, handle or request token.
- Secret, label and IP never in events, logs, frames, `group_read` or `/join`.
- Version **0.30.0**: `pyproject.toml`, `notify/__init__.py`, `compose.yaml` image tag.
- Every token-free route reads handles, query params and bodies as raw `str`/bytes and validates by hand (FastAPI's `RequestValidationError` handler answers JSON 422, which would break the text/plain rule and make an over-long handle distinguishable from a local one). Over-long or malformed handles → the same 404 `EXTERNAL_GONE`.
- BodyLimit: an unauthenticated body over the cap on `/v1/chat/member/*` or `/v1/chat/join-requests` gets **413 text/plain** "post at most about 48 KiB of files per message" (no `WWW-Authenticate`), not the 401 that tells an agent it needs a token. Other paths keep 401.
- `/join` states that the commands need curl 7.76 or newer (`--fail-with-body`) and gives `-f` as the fallback for older curl.
- Optional MCP setup line gets `--scope user` (it then works in every folder on that machine); update `tests/test_chat_external.py` where it pins the old line.

## Where this plan deviates from the spec

- `/join` carries only the join, status, waiter, read and post commands with placeholders `<CHAT_ID>`, `<SECRET>`, `<LABEL>`, `<REQUEST>`, `<HANDLE>`; claim, unclaim, file, role, history and confirm commands appear in the approved join answer's `context`, which has the real handle and names the id each needs (`<MESSAGE_ID>`, `<FILE_ID>`, `<CONFIRM_ID>`).
- Impromptu chats hide *Stop outside joins* (it would leave the chat open but unjoinable); *New secret* stays.
- `--scope user` on the optional MCP line (not in the spec).

## Setup (before Task 1)

- `git worktree add -b impromptu-chats /home/klaas/iris/.claude/worktrees/impromptu-chats main` and `ln -s /home/klaas/iris/.venv .venv` inside it.

## Review Focus

1. The last member leaves an impromptu chat: it must stay open, and the code keep working (folder chats still close) — Task 1.
2. A flax-core session already in its folder chat joins an impromptu chat through the link: the relay must never claim the impromptu wakes, and its folder membership must be untouched — Task 1 test.
3. A `curl` user copies the `/join` commands verbatim: every command on the page must actually work against the app (run each one in a test, with placeholders filled) — Task 2.
4. A REST call with a local member's handle must be indistinguishable from garbage on every new route — Task 2 (parametrised over all member routes).
5. `/join` with `external_url` unset → 503, not a page with a broken base URL — Task 2.

---

### Task 1: Impromptu chats (backend)

**Files:**
- Modify: `notify/db.py` (`chat_groups.title TEXT` via `_add_missing_columns`), `notify/config.py` (refuse `chat_host == "impromptu"`), `notify/chat_external.py`, `notify/chat.py`, `notify/admin.py`
- Test: `tests/test_chat_impromptu.py`

**Interfaces:**
- Produces:
  - `ExternalChat.create_impromptu(title: str) -> dict`: title `_clean_desc(" ".join(title.split()))`, 1–60 chars else `Invalid`. Order: check `master_key` and `external_base` first (`Invalid`, nothing written); draw the `ch_` id, refusing ids present in `chat_join_codes.public_id` **or** `chat_groups WHERE host='impromptu' AND folder=?` (closed chats too); then in **one transaction** create the group with `Chat._open_or_get(c, IMPROMPTU_HOST, chat_id, "admin-ui", adhoc=False)` (it sets `cap`), set `title`, write the line "impromptu chat opened by the owner", and insert the code row through a helper factored out of `create_code` that takes the transaction and an optional public id. Returns `{"group_id", **code_out}`.
  - `Chat._close_group(c, group_id, line, by)`: the one place that closes a group (state closed, `closed_at`, delete its join code, expire its pending and approved join requests, the line, event `group.closed`). `_close_empty_group`, `close_quiet_groups` and `close_impromptu` use it.
  - `ExternalChat.close_impromptu(group_id: str) -> None`: only for `host=IMPROMPTU_HOST` and open (else `Invalid`/`NotFound`). **Close first**: `_close_group(c, gid, "closed by the owner", "admin-ui")` in one transaction, so no approved request can be collected meanwhile (`_collect` and `wait` already refuse a closed group); then remove each member with `remove_member(id, "closed", keep_open=True)`. `closed` is added only to `remove_member`'s note dict (" (chat closed by the owner)"), **not** to `LEAVE_REASONS` (agents must not be able to leave with it).
  - `Chat.remove_member` / `_close_empty_group` (including the `leave()` idle branch and the draft-lease `draft_closure_pending` path in `sweep`): never close an `IMPROMPTU_HOST` group because it is empty.
  - `close_quiet_groups`: for an `IMPROMPTU_HOST` group with members, after removing them it closes the group itself through `_close_group` (its members' removal no longer closes it), so one sweep closes it with exactly one "closed: nobody seen for 7 days" line.
  - Push texts (`_push_join`, `_push_history`, `_push_pause`) name an impromptu chat by its title ("impromptu chat \"<title>\""), not `impromptu:ch_…`.
  - `Chat.folders()` leaves out `host=IMPROMPTU_HOST`.
  - Admin (`require_session` **and** `_check_browser_mutation`): `POST /admin/api/chats/impromptu` `{title}` → 201 with the create result (`Cache-Control: no-store`), bad title 422, no external_url/master key 409; `POST /admin/api/chats/{group_id}/close` → 204, unknown 404, not impromptu 409, already closed 409. `_group_out` and `_folder_out` gain `title` and `impromptu: bool`.
  - `group_history` in an impromptu chat returns no earlier chats (existing behaviour with a unique folder; just test it).
- [ ] **Step 1: Write failing tests:**
  - `test_create_impromptu`: returns `chat_id` (`^ch_`), secret; group row `host='impromptu'`, `folder == chat_id`, `title` stored; `show_code(group_id)` works.
  - `test_impromptu_title_validation`: empty / 61 chars → `Invalid`.
  - `test_impromptu_stays_open_when_empty` (Review Focus 1): join an outside member (via `request_join`/`decide`/`join_status`), it leaves → group still open, code still there; a folder chat whose last member leaves still closes.
  - `test_close_impromptu`: members removed with "(chat closed by the owner)", group closed, code gone; closing a folder chat through it → `Invalid`.
  - `test_impromptu_quiet_close_7_days`: one outside member, quiet 7 days + 1 s → one sweep closes the chat with exactly one "closed: nobody seen for 7 days" line; also an empty one.
  - `test_create_impromptu_needs_url_and_key`: without `external_url` or master key → `Invalid` and no `chat_groups` row.
  - `test_impromptu_id_never_reused`: monkeypatch the id draw to return a closed impromptu chat's id first → a different id is used.
  - `test_close_then_collect_expires`: approve a request, `close_impromptu`, then `join_status` → `expired`, no member.
  - `test_impromptu_draft_lease_keeps_open`: owner draft lease, last member leaves, lease expires, sweep → still open.
  - `test_push_uses_title`; admin cross-origin POST refused.
  - `test_local_session_joins_impromptu` (Review Focus 2): a local member in its folder chat (hook `join`) also joins an impromptu chat by code (as outside member); `claim_host` for host-a returns no wake of the impromptu chat; its folder membership unchanged.
  - `test_reserved_host_refused`: a config with `chat_host: impromptu` fails validation.
  - `test_folders_hide_impromptu`; admin create/close endpoints (session OK, bearer 403); `_group_out` has `title`, `impromptu`.
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_impromptu.py tests/test_chat_external.py tests/test_chat_lifecycle.py tests/test_chat_admin.py tests/test_config.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): impromptu chats that belong to no folder`.

### Task 2: REST mirror and the `/join` page

**Files:**
- Create: `notify/chat_external_api.py` (router; included in `app.py`)
- Modify: `notify/chat_external.py` (REST context variant, paste block), `notify/app.py`
- Test: `tests/test_chat_external_rest.py`

**Interfaces:**
- Consumes: `ExternalChat.request_join`, `join_status`, `check`, `wait_command`, `context`; `Chat.post/read/claim/unclaim/leave/role/history/confirm_*`, `files.member_get`, `files.for_agent(..., external=True)`.
- Produces:
  - `POST /v1/chat/join-requests` JSON `{chat_id, secret, label, model?}` → 202 `{"state": "pending", "request", "note"}` where `note` names the REST status call (a `variant` argument on `request_join`; the REST body never mentions `chat_join_status`); 404 `JOIN_REFUSED`; 422; 429. Source IP via `clientip.client_ip`. Body parsed by hand (`json.loads(await request.body())`).
  - `GET /v1/chat/join-requests/status` header `X-Join-Request`, `wait: float = Query(50, ge=0, le=55)` → 200 JSON from `join_status(..., variant="rest")`.
  - `ExternalChat.join_status(request, wait, variant: Literal["mcp","rest"] = "mcp")` and `ExternalChat.context(out, variant)`: the REST variant names the REST routes and gives ready `curl` lines with the real handle and base (`curl -sS --fail-with-body -H "X-Member-Handle: <h>" -H "Content-Type: application/json" -d '{"text":"..."}' <base>/v1/chat/member/post`, read, claim), plus the waiter rules; the MCP variant is byte-identical to 0.29.0 (pin it with a test before changing code).
  - Member routes, prefix `/v1/chat/member`, header `X-Member-Handle`, each via `ExternalChat.check(handle)` then the core call, JSON out: `POST /post`, `GET /read`, `POST /claim`, `POST /unclaim`, `POST /leave`, `POST /role`, `POST /history`, `POST /confirm-request`, `POST /confirm-status`, `POST /confirm-cancel`, `GET /file/{file_id}` (image: bytes + content type; text: `text/plain`; other: 415 "not available to outside agents"). `MemberGone` → 404 `EXTERNAL_GONE`; `Invalid` → 422; `Conflict` → 409; `TooMany` → 429; all `text/plain`. `post` files: same `files` shape as MCP; move the validator out of `mcp_server._chat_files` into `notify/chat_files.py` as `decode_post_files(files, limit_text)` raising `Invalid` (MCP wraps it and keeps its wording). `GET /file/{id}`: inside the `FILE_FETCHES` gate; images are the stored bytes with their type; text is a page (`offset`/`limit`), with the next offset in header `X-Next-Offset`; every file response has `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Content-Disposition: attachment`; other types 415.
  - `GET /join` (`text/plain; charset=utf-8`, `Cache-Control: no-store`), text from `ExternalChat.join_page() -> str`, 503 one line when `external_base` is empty. Content per the spec's list; under 150 lines; placeholders `<CHAT_ID>`, `<SECRET>`, `<LABEL>`, `<REQUEST>`, `<HANDLE>`.
  - `ExternalChat.paste_block` → `f"Read {base}/join, then join chat {chat_id} with secret {secret}."`; the setup line stays as the optional MCP line, now with `--scope user`.
- [ ] **Step 1: Write failing tests** (live app as `chatlive` in `tests/test_chat_api.py`, external_url set to the live server's URL):
  - `test_join_page_commands_work` (Review Focus 3): `/join` keeps every command on one line; extract the lines starting with `curl `; run them in this order: join-request, (owner approves via svc), status with `wait=0`, post, read, waiter with `timeout=0`; fill placeholders from the real flow; run with `subprocess.run(cmd, shell=True, timeout=20)` (skip if `curl` missing); each exits 0. Then run the claim and file commands from the approved `context` with real ids.
  - `test_rest_validation_text_plain`: a 300-character handle → 404 `EXTERNAL_GONE` (same as garbage); non-numeric `wait` → 422 text/plain; a 70 KiB post → 413 text/plain without `WWW-Authenticate`; a bad `files` entry → 422.
  - `test_rest_file_headers_and_paging`: image bytes + nosniff/no-store; text paging via `X-Next-Offset`; other type 415.
  - `test_join_page_no_secrets`: after creating codes, `/join` contains no chat ID and no secret.
  - `test_join_page_503_without_url` (Review Focus 5); `monkeypatch.delenv("NOTIFY_EXTERNAL_URL", raising=False)`.
  - `test_rest_full_flow`: join-request → status pending → owner approves → status approved with handle, `context` mentions `/v1/chat/member/post` and not `chat_join_status`; `post` → visible to a local member framed "(outside agent)"; `read`, `claim`, `leave`.
  - `test_rest_local_handle_like_garbage` (Review Focus 4): parametrised over every member route: local handle and garbage give identical status and body.
  - `test_rest_bad_secret_and_rate_limit`: 404 `JOIN_REFUSED` for bad ID/secret; 6th request per IP → 429; non-JSON / wrong types → 422 without the secret in the body.
  - `test_mcp_context_unchanged`: the MCP variant context equals the 0.29.0 text (captured before refactor).
  - `test_paste_block_points_to_join`.
- [ ] **Step 2: Run**, expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `tests/test_chat_external_rest.py tests/test_chat_external.py tests/test_chat_external_api.py tests/test_chat_external_mcp.py tests/test_chat_api.py tests/test_bodylimit.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): zero-config joining over plain HTTP (/join and the REST mirror)`.

### Task 3: Chats page

**Files:** `notify/admin_ui/app.js`, `notify/admin_ui/app.css`, `tests/chat-impromptu.test.mjs`, `tests/test_chat_layout.py`

**Interfaces:** consumes Task 1 admin endpoints and fields, Task 2 paste block (from the join-code response, unchanged shape).
- *New impromptu chat* button on the Chats list (top of the folder list): a small popover with a title field and *Create*; on success the new chat opens with its *Outside agent…* panel showing.
- Impromptu chats in the list show their title (not host/folder) and an *impromptu* tag; their thread header shows the title.
- *Close chat* in the thread header of an open impromptu chat (with `confirm()`).
- The *Outside agent…* panel: the paste block first (now the `/join` line); the `claude mcp add` line under a collapsed `<details>` "Optional: MCP setup".
- For impromptu chats hide the folder-only controls: chats on/off state, the earlier-chats bar (`/api/chats/folder`) and *Stop outside joins*; keep *New secret*.
- No content shift; light and dark mode; agent colours never a status colour.
- [ ] **Step 1: Failing tests:** `.mjs` render tests for an impromptu list entry (title + tag) and the panel order; layout assertions (`/api/chats/impromptu`, `Close chat`, `<details>`).
- [ ] **Step 2: Run**, expect FAIL. **Step 3: Implement.** **Step 4: Run** `node --test tests/*.test.mjs` and `tests/test_chat_layout.py`, expect PASS.
- [ ] **Step 5: Commit** `feat(chats): impromptu chats on the Chats page`.

### Task 4: Docs, version, full suite

- `docs/group-chats.md`: rewrite "Outside agents" around the link (zero-config, any agent with a shell; harness note on waking); new "Impromptu chats (since 0.30.0)". `docs/api.md`: `/join`, `/v1/chat/join-requests*`, `/v1/chat/member/*`, admin impromptu/close. `docs/upgrading.md`: 0.30.0 (column `chat_groups.title`; reserved host `impromptu`: a config with `chat_host: impromptu` now fails at startup, rename such a host before upgrading; new token-free routes; the 413 for oversized unauthenticated member posts). README bullet update. Version 0.30.0 in `pyproject.toml`, `notify/__init__.py`, `compose.yaml`.
- Run the full suite in two halves; only the 5 known failures may fail.
- Commit `0.30.0: impromptu chats; any agent joins with a link, an ID and a secret`.
