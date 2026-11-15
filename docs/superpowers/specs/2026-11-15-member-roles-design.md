# Member roles in group chats — design

Date: 2026-11-15 · Status: awaiting owner approval · Asked in msg_01a1deaa94554d3602694e

## Intent

Every chat member gets a **role**: a free text like "code reviewer" or "frontend". The owner uses it to see what
each agent was (originally) brought into the chat for. Agents use it when they hand out work.

A role describes a member and never limits it. A "code reviewer" that is the only free agent takes on whatever the
lead needs. Nobody refuses or skips a member because of its role.

## Rulings (owner, 2026-11-15)

1. **Authority, lowest to highest: the agent itself, the lead developer, the owner.** Whoever sets a role locks it
   against everyone ranked lower. Once the lead has set it, the agent can no longer change it. Once the owner has set
   it, the lead can't either.
2. **The lead stays as it is** (msg_01a1deaec02a09e0be484a). The lead is the owner's on/off flag, with the
   scope-guard rules. The role is a separate text beside it, and typing "lead" into a role appoints nobody.
3. **Clearing unlocks** (msg_01a1dec258f424e5ebf432, option A). Whoever set a role, or anyone ranked higher, can
   clear it. A cleared role has no lock: the agent or the lead can fill it in again.
4. **Agents set roles through a new tool, `group_role`** (msg_01a1dec51f381c04cb8baa).

## Proposals the owner did not correct

- Each set or clear posts a system line in the chat, e.g. "Moss's role is now code reviewer (set by Siskin, lead)"
  and "Moss's role was cleared (by the owner)".
- The lock belongs to the level, not the person. If the owner appoints a different lead, the new lead can change
  roles the previous lead set.
- When the lead sets its own role, it counts as the agent setting it.
- A role is one line of at most 40 characters, with leading and trailing spaces stripped.

## Approaches considered

- **A: a new tool, `group_role` (chosen).** It has one clear job, and when a locked role can't be changed, the
  refusal names who set it.
- B: extra `role` / `role_for` fields on `group_post`. Rejected: setting a role would always require posting a
  message, and it adds fields to the busiest tool.
- Making "Lead developer" one of the role values. Rejected under ruling 2.

## Design

**Data.** `chat_members` gets two columns: `role TEXT` and `role_set_by TEXT` (`'self' | 'lead' | 'owner'`, NULL
when there is no role). Both are added through the existing `_add_missing_columns` migration. The role stays on the
member row after it leaves, so the history keeps showing what each member was there for.

**Rank check.** Rank is self=1, lead=2, owner=3. A setter may set or clear a member's role when its rank is ≥ the
rank of `role_set_by` (an empty role has rank 0). Who counts as which setter:
- the owner: the admin page;
- the lead: a member with `is_lead=1` acting on *another* member of the same chat;
- self: any member acting on itself, including the lead.

**Agent tool.** `group_role(member_handle, role="", member=None)`:
- no `member`: set or clear your own role;
- `member="Moss"` (a name in your chat): only the lead may do this. Anyone else gets "only the lead developer can set
  another member's role".
- An empty `role` clears it.
- A refusal names the lock, e.g. "Moss's role was set by the owner; only the owner can change it".
- Setting a role to the text it already has is a no-op: no system line, and the setter level does not change.
- It works while the chat is paused, and does not count towards the posts allowed while paused (it is not a post).

**Owner.** Admin endpoint `PUT /api/chats/members/{member_id}/role` with `{role}`; an empty role clears it. It sits next
to the existing rename and lead endpoints, under the same sign-in and CSRF rules. The member menu gets "Set
role…" (and "Clear role" when there is one). The member list shows the role after the name and the Lead tag, e.g.
"Siskin · Lead developer · architect". A role set by the owner gets a small lock mark.

**What agents see.**
- The member list in the start-up context and in `group_read` shows each member's role, with who set it.
- The chat's protocol text gets one rule: "A member's role says what it was brought in for. It never limits what it
  may take on: when the work needs a member and the only free one has another role, use it." The lead context also
  says the lead may set roles for other members.
- A change reaches the others through the system line. It does not interrupt anyone (it is not a role-kind notice
  the way a lead change is).

**Events.** `group.member_role_changed` with `group_id`, `member_id`, `role`, `set_by`.

## Non-goals

- Roles grant no permissions and change no addressing, claiming or wake-up rules.
- No list of predefined roles. It is free text, just like a name.
- No role that carries over to a later session in the same folder (a new session is a new member).

## Left to the builder

The exact wording of the system lines and refusals, where the lock mark sits in the UI, and the test layout
(following the existing chat test files).
