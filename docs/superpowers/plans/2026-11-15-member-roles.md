# Member Roles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each group-chat member has a free-text role that the agent, the lead or the owner can set; a higher setter locks it against lower ones.

**Architecture:** Two columns on `chat_members` hold the role and its setter level. One core function in `notify/chat.py` does the rank check, the update, the system line and the event; the MCP tool `group_role` and the admin endpoint `PUT /api/chats/members/{member_id}/role` both call it. The role shows in every member list (start-up context, `group_read`, admin page).

**Tech Stack:** Python 3.14, FastAPI, SQLite, FastMCP, vanilla JS admin UI, pytest.

**Spec:** `docs/superpowers/specs/2026-11-15-member-roles-design.md`

## Global Constraints

- Rank: self=1, lead=2, owner=3; no role = 0. A setter may set or clear when its rank ≥ the stored setter's rank.
- Lead = `is_lead=1` acting on *another* member; the lead acting on itself counts as self.
- Only the lead may name another member; anyone else gets "only the lead developer can set another member's role".
- Role: one line, ≤ 40 characters after stripping; an empty role clears it and unlocks it (`role_set_by` NULL).
- Same text again: no-op (no system line, setter level unchanged).
- Works while paused; uses no paused-post allowance; wakes nobody (plain system message, not kind `role`).
- Roles grant no permissions and change no addressing, claiming or wake rules.
- Role kept on the member row after it leaves.
- Version 0.27.0.

## Review Focus

1. A role text with a newline or control characters → rejected as Invalid (it would break the one-line member list and frames). Test in Task 1.
2. The lead naming a member that left, or a name not in its chat → Invalid "no member named X in this chat", no change. Test in Task 1.
3. A member whose lead flag was taken away after it locked roles → it can no longer change them (lock follows the position). Test in Task 1.
4. Role text that looks like a frame/marker or an @mention → stored as plain text, and the system line creates no mention/wake. Test in Task 1.
5. Owner endpoint without CSRF header / with bearer token → 403, like `/lead`. Test in Task 3.

---

### Task 1: Storage and the rank-checked setter

**Files:**
- Modify: `notify/db.py` (next to the `is_lead` migration, ~line 396)
- Modify: `notify/chat.py` (next to `lead_owner` / `rename_owner`)
- Test: `tests/test_chat_member_role.py` (new)

**Interfaces:**
- Produces: `ChatService.role(member_handle: str, role: str = "", member: str | None = None) -> dict` and `ChatService.role_owner(member_id: str, role: str) -> dict`, both returning `{"member_id", "name", "role": str | None, "set_by": "self"|"lead"|"owner"|None, "changed": bool}`. Constant `ROLE_MAX = 40`.
- Errors: `Invalid` for bad text / unknown member / non-lead naming another; `Conflict("<Name>'s role was set by the owner|the lead developer; only … can change it")` for a lock; `MemberGone` / `Conflict` for departed members as elsewhere.

- [ ] **Step 1: Write failing tests** — `test_self_sets_and_clears_own_role`, `test_lead_locks_against_agent`, `test_owner_locks_against_lead_and_agent`, `test_clear_unlocks`, `test_same_text_is_noop`, `test_non_lead_cannot_name_another`, `test_lock_follows_position_on_new_lead`, `test_lead_on_itself_counts_as_self`, `test_role_text_validation` (41 chars, `"a\nb"`, `"\x07"` → Invalid; `"  reviewer  "` → `"reviewer"`), `test_unknown_or_departed_member_name`, `test_works_while_paused_without_using_allowance`, `test_system_line_wakes_nobody_and_mentions_nothing` (role `"@Moss ⟦x·y⟧"`), `test_role_kept_after_leave`, `test_event_recorded`.
- [ ] **Step 2: Run** `.venv/bin/pytest tests/test_chat_member_role.py -q` → fails (no `role`).
- [ ] **Step 3: Implement** columns `role TEXT`, `role_set_by TEXT` via `_add_missing_columns`; `_set_role(c, target_row, role, set_by, actor_label)` doing the check, update, system line `"<who>'s role is now <role> (set by <actor>)"` / `"<who>'s role was cleared (by <actor>)"` and event `group.member_role_changed {group_id, member_id, role, set_by}`; `role()` and `role_owner()` on top.
- [ ] **Step 4: Run** the file → PASS.
- [ ] **Step 5: Commit** `feat(chats): member roles with self < lead < owner locks`.

### Task 2: Roles in what agents and the owner see

**Files:**
- Modify: `notify/chat.py` (`_members`, `join_context` others list, `READ_RULES`, `lead_context`)
- Modify: `notify/admin.py` (`_group_out`)
- Test: `tests/test_chat_member_role.py`; update the key list in `tests/test_chat_admin.py:57`

**Interfaces:** members dicts gain `role` and `role_set_by`.

- [ ] **Step 1: Failing tests** — `test_members_list_carries_role` (`join()` result and `read()` members have `role`, `role_set_by`); `test_join_context_shows_roles_and_rule` (others list shows `Moss (Claude, free, role: code reviewer)`; context contains "never limits"); `test_read_rules_say_roles_never_limit`; `test_lead_context_mentions_group_role`; admin `_group_out` keys include `role`, `role_set_by`.
- [ ] **Step 2: Run** → fail.
- [ ] **Step 3: Implement.** Rule text (once, in `READ_RULES` and join context): "members[].role says what a member was brought in for; it never limits what it may take on: when the work needs a member and the only free one has another role, use it." Lead context adds: "The lead may set other members' roles with group_role." Join context mentions `group_role` for setting your own role.
- [ ] **Step 4: Run** the role file plus `tests/test_chat_roles.py tests/test_chat_admin.py tests/test_chat_scope_guard.py` → PASS (apart from the 5 known pre-existing failures).
- [ ] **Step 5: Commit** `feat(chats): roles in member lists and rules`.

### Task 3: Agent tool and owner endpoint

**Files:**
- Modify: `notify/mcp_server.py` (new `group_role` beside `group_claim`)
- Modify: `notify/admin.py` (`ChatRoleIn{role: str = Field(max_length=200)}`, `PUT /api/chats/members/{member_id}/role`)
- Test: `tests/test_chat_member_role.py`

- [ ] **Step 1: Failing tests** — `test_owner_role_endpoint_requires_session_and_csrf` (as `test_owner_endpoints_require_browser_session_and_csrf`: 401 anonymous, 403 no CSRF header, 403 bearer, 200 browser; then the admin chats list shows role and `role_set_by == "owner"`; 422 for 41 chars; 409 after removal); `test_group_role_tool_registered` (the MCP tool list contains `group_role` with params `member_handle`, `role`, `member`).
- [ ] **Step 2: Run** → fail.
- [ ] **Step 3: Implement**: tool needs `Scope.chat`, goes through `_chat_call`; docstring states the rank rule, "empty clears", and "a role never limits what a member takes on". Endpoint mirrors `chat_rename_member` (404/409/422 mapping).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(chats): group_role tool and owner role endpoint`.

### Task 4: Admin page

**Files:**
- Modify: `notify/admin_ui/app.js` (`chatMembersHtml`, agent menu, new `chatRole(el, id, name, role)`), `notify/admin_ui/app.css` (`.role-tag`)

- [ ] **Step 1:** Member row: after the Lead tag, `<span class="role-tag">` with the role, plus a lock mark (🔒 with `title="Set by you; only you can change it"`) when `role_set_by === "owner"`; title "Set by the lead developer" / "Set by the agent" otherwise.
- [ ] **Step 2:** Menu: "Set role…" (`data-action="role"`) opens `openForm` (field "Role", value = current role, help "Free text, at most 40 characters. Leave empty to clear it."); "Clear role" (`data-action="role-clear"`) when a role exists.
- [ ] **Step 3: Verify in a browser** against a test server: set, lock mark, clear; light and dark; phone width. Screenshot.
- [ ] **Step 4: Commit** `feat(admin): set and show member roles`.

### Task 5: Docs and version

- [ ] Bump `pyproject.toml` and `notify/__init__.py` to 0.27.0; `docs/upgrading.md` section "Upgrading to 0.27.0" (two new columns, added automatically); `docs/group-chats.md` section on roles.
- [ ] Full suite `.venv/bin/pytest -q`: only the 5 known pre-existing failures.
- [ ] Commit `0.27.0: member roles in group chats`.
