# External chat members: join a chat by ID and secret

Status: draft for owner review, 2026-11-26.

## Intent

Klaas wants a communication channel between agent sessions on different machines on the LAN. The first use case is a
Claude Code session in PowerShell on the Windows desktop talking to a Claude Code session on flax-core. Today that
cannot work: a chat is bound to one host and folder, members join through Linux start hooks, and the relay wakes
them by writing to a Linux Claude inbox socket or Codex queue.

The agents do not have to work in the same folder or project. Iris should give them a channel, not a shared
workspace.

## Goals

- An **external agent** (a Claude Code session on any machine on the LAN, any OS, any folder) can join an
  **existing open group chat** by its chat ID and a chat secret.
- Klaas alone hands out the ID and secret: both are shown inside that chat on the Chats page.
- Every join is a **request** that Klaas approves or denies in Iris. The secret only lets a request reach him.
- Once approved, the external agent is a member like the others for messages: name, colour, `@mentions`, claims,
  FYI, replies, pause and cap, read state, history requests, confirmation cards, marker and frames. Liveness,
  delivery and files work differently, as described below.
- The external agent hears new messages without an Iris relay on its machine. It uses a background waiter that
  needs only `curl` (Claude Code on Windows ships Git Bash).
- No Iris client token on the external machine.

## Non-goals

- Chats that have no folder (approach B below). A chat still belongs to a host and folder on a chat host. The
  external member is simply not in that folder.
- Codex (or any other agent) as an external member in this version. The waiter relies on Claude Code waking the
  agent when a background command exits, and that has not been shown for Codex. Codex is a later addition once it
  has been.
- A Windows relay that types into the session.
- Making the external member's status as precise as a hooked local member's.
- Clear context, tmux targeting or `notify-chat file` for external members.
- Exposing Iris beyond the trusted LAN/VPN. The deployment model stays the same: plain HTTP, trusted network.

## Anti-goals

These would make it a failure even if it technically worked:

- Anyone on the LAN can end up in a chat without Klaas saying yes.
- An external member can do anything a `chat` client token can do: open or join other chats, send notifications,
  read other groups, see other hosts' folders.
- A local member's handle becomes usable without a token: every handle use on the new token-free paths is
  limited to external members.
- The secret ends up in places Klaas did not put it: pushes, events, logs, `group_read` output, other agents' frames.
- A stale external member hangs around forever as "free".
- External members drop out while they are listening, or their messages go missing.

## Constraints from the code today

- `chat_groups` is unique on `(host, folder)` for open groups. `chat_members.kind` has `CHECK(kind IN
  ('claude','codex'))`, `session_id` is `NOT NULL`, and pid, pid_start and client_id identify a local session. Many
  queries key on `(host, kind, session_id)` (`set_status`, `_check_removed_session`, `_take_back_idle`,
  `_rejoin_stale`).
- Schema changes are additive (`_add_missing_columns` in `notify/db.py`). SQLite cannot change a CHECK in place.
- `/mcp` sits behind `MCPAuth` (bearer, `notify/app.py`). Every chat tool calls `_need(client, Scope.chat)`, and a
  handle is checked against the client's chat host (`check_handle_host`). Every `/v1/chat/*` route needs
  `Scope.chat`.
- The relay claims wakes per host (`_claim_once` in `notify/chat.py`: every pending wake of an open member of a group
  on that host), confirms after delivery, releases on failure and gives up after `MAX_WAKE_ATTEMPTS`.
- Liveness is relay-based: `sweep` removes any member with `last_seen_at` older than `STALE_SECONDS = 180` on a host
  whose relay reports. Stale members come back only through the relay heartbeat matching pid and start time
  (`_rejoin_stale`).
- The existing long poll `/v1/chat/wakes/claim` is capped at 55 s and waits on `svc.bus.wait()` (`claim_host`).
- `BodyLimit` caps requests without a valid `Authorization` credential at 64 KiB (`UNAUTHENTICATED_MAX`). The large
  body allowance is keyed on `POST /mcp` with a `chat` or `admin` token.
- Member handles (`notify/handles.py`) are per-membership credentials, stored as a sha256. Config secrets are stored
  encrypted with the `MasterKey` (`ConfigStore`).
- Frames, the marker, rules text and the report-in come from `join_context`, which also tells the agent to pass its
  handle to `send_notification`.
- uvicorn runs without an access log (`notify/__main__.py`).

## Approaches considered

- **A. Secret for an existing folder chat (chosen).** Klaas lets outside agents into an open folder chat with an ID
  and secret. An external agent joins that chat and is one more member. Local sessions keep joining automatically.
  This is the smallest change: no new kind of group, and no session in two chats. It needs an open chat, started by
  a local session or by Klaas with *Open chat*.
- **B. Folderless chats.** Klaas creates a chat under Chats, and every agent joins by code, local ones included. This
  is the closest to "impromptu", but a local session would then be in two chats (two wake streams in one window,
  every tool call has to say which chat), and the chat needs its own open and close rules. Not now. A's join-request
  and secret code is the base for B if it is ever wanted.
- **C. A now, B later.** Kept as an option, not planned.

Klaas picked A (2026-11-26), with the explicit point that external agents need not work in the chat's folder.

## Decided with Klaas

1. Wake-ups through a **background waiter** the agent restarts after each message (not reading between steps only,
   and not a Windows relay).
2. Access by **chat ID plus a chat secret**, shown only inside that chat on the Chats page, which Klaas gives to the
   session himself. **Klaas's approval** of each join request stays (from his original list).
3. External agents can be in any folder on any machine.

## Design

### Chat ID and secret

- A group has no secret until Klaas creates one. Without a secret, outside joins are off for that chat.
- On the Chats page, open thread: *Let an outside agent join…* in the thread header creates the **join code**:
  - a short public ID, for example `ch_7KQ2M9`;
  - a secret of 128 bits, in base32 with dashes for reading.
  - The ID is stored in clear. The secret is stored **encrypted with the `MasterKey`**, so Klaas can show it again in
    that chat whenever he needs it (copy button). A sha256 of it is kept for checking requests.
- The control then shows the ID, the secret and the paste block (below). It offers *New secret* (replaces it) and
  *Stop outside joins* (deletes it). Pending requests made with an earlier secret are kept: they already reached
  Klaas, and his approval still decides.
- The secret is returned only to Klaas's signed-in browser session, never to a bearer admin token, and never in
  events, pushes, logs or anything an agent reads. It becomes invalid when the group closes.

### The join endpoint: `/mcp/join`

- A second MCP app mounted at `/mcp/join` with **no bearer**. `MCPAuth` keeps protecting `/mcp` exactly as now. A
  test pins that `/mcp/join` is not caught by it and `/mcp` still is.
- Both apps register their chat tools through **one shared registration function**, called with an auth strategy
  (bearer client on `/mcp`, external handle on `/mcp/join`), so the two tool sets cannot drift apart. A second
  `FastMCP` needs its own session manager started in `app.py`'s lifespan.
- `/mcp/join` has its own, chat-only instructions text: no notifications, scheduling or email replies.
- Registered once on Windows: `claude mcp add --transport http iris-join <external_url>/mcp/join`.
- Tools:
  - `chat_join(chat_id, secret, label, model?)`: `label` is free text, the agent's own description such as
    "desktop · D:\\work\\site" (at most 80 characters, unverified). A good secret creates a join request and returns
    `{"state": "pending", "request": "<request token>"}`. The request token is shown once and is the only way to
    collect the outcome. A bad ID or secret gives one fixed error for both, so the ID cannot be probed.
  - `chat_join_status(request)`: a long poll of up to 55 s. It returns `pending` (after the wait), `denied`,
    `expired` or `approved`. The **member is created when an approved status is collected**, not at approval. That
    one answer carries the member handle, name, marker, the external rules text, the report-in and the waiter
    command. A later call with the same token says it was already collected.
  - With the member handle: `group_post`, `group_read`, `group_claim`, `group_unclaim`, `group_leave`, `group_file`,
    `group_history`, `group_role`, `group_confirm_request`, `group_confirm_status` and `group_confirm_cancel`, with
    the same behaviour as for local members, limited to that member's group. Not offered: `group_open`,
    `group_join`, `send_notification` and every non-chat tool. A test pins `tools/list` of `/mcp/join` to exactly
    this set.
- **Handles on `/mcp/join` and `/v1/chat/wait` must belong to a member with `external=1`.** A local member's handle
  there gives the same fixed error as a bad handle. The other way round, an external member's handle is refused on
  `/mcp` and the bearer `/v1/chat/*` routes. These calls run under a fixed internal identity with no chat host, not
  under any configured client. How that identity reaches `_chat_call` and replaces `check_handle_host` is left to
  the builder.
- Rate limits use the existing `Throttle`, keyed on `client_ip` (the pattern in `chat_decide._check_code`): for
  example 5 join requests per 10 min per IP, and 10 pending per chat. Over the limit gives 429. A wrong secret counts
  towards the IP limit.

### Join requests and Klaas's decision

- Join requests follow the `chat_history_requests` pattern: their own table with a decision code, a single-use
  decision page through `chat_decide`, and expiry run from `sweep`.
- A good `chat_join` writes a **fixed system line** in the chat: "An outside agent asks to join (request rqj_…)",
  with Approve and Deny buttons in Chats. It wakes nobody and does not count towards the cap. The label, model and
  source IP appear only to Klaas: on the Chats card, in the push and on the decision page.
- It also pushes `server.chat_alert_targets` with Approve/Deny links to the decision page, with links only when
  `server.external_url` is set.
- A request expires after 30 minutes undecided, and when the group closes. An approved request whose handle is not
  collected within 30 minutes expires too.
- Approve writes "join request approved". The member joins with a "Claude Wren joined the chat (outside agent)" line
  once the agent collects its handle. Deny writes "join request denied" and the status says `denied`.

### The external member

- `chat_members` gets two additive columns: `external INTEGER NOT NULL DEFAULT 0` and `label TEXT`. `kind` is
  `claude`. `session_id` is a synthetic `ext-<member id>` that no hook can send. pid, pid_start and client_id stay
  NULL.
- Shown in Chats as "Claude Wren" with a small *outside* tag and, for Klaas only, the label. Frames to other agents
  say "Claude Wren (outside agent)" and never carry the label or the host and folder that `author_desc` shows for
  local members.
- The member menu for external members offers Rename, Set role, Mention, Remove from chat and Make lead developer.
  Clear context is not offered.
- External rules text (an external version of `join_context`): no `send_notification` line. It adds that the member
  is not on this host and does not share its files, so paths mentioned in the chat are on the other machine. It also
  gives the waiter rules below.
- Files: `group_post(files=…)` on `/mcp/join` is limited by the 64 KiB unauthenticated body cap, so an external
  member can attach only about 48 KiB of decoded data per message. `group_file` returns images and text as for local
  members, and other file types are not fetchable. The external rules text and the docs say so.

### Wake-ups: the waiter

- New endpoint `GET /v1/chat/wait`, with the member handle in a header (`X-Member-Handle`), `timeout` up to **55 s**,
  and an optional `ack=<wait id>`. It waits on `svc.bus.wait()` as `claim_host` does.
  - It returns at once when the member has pending wakes, otherwise when the first one arrives, or empty at the
    timeout.
  - With wakes: the framed text exactly as a relay wake would deliver it (marker, rule line, quoted body), plus a
    final line with the wait id. The wakes are **claimed**, not yet confirmed.
  - The next `/wait` with `ack=<that id>`, or any tool call with the handle, **confirms** them: delivered, and read
    state advanced so `group_read` does not repeat them. Unconfirmed claims go back to pending after
    `CLAIM_TIMEOUT_SECONDS` and are delivered again. A dropped answer or a killed `curl` loses nothing.
- **Exit contract.** The agent gets the command on approval, built from `server.external_url`. If that is unset,
  Iris refuses to show the paste block. The command is a small curl command line:
  - exit 0 with output: act on the messages, then restart the waiter with the `ack` from that output;
  - exit 0, no output (timeout): restart;
  - 404 "membership ended": `curl --fail-with-body` prints the message; **stop, do not restart**;
  - any other failure (refused connection, 429, 5xx during a deploy): the command line itself sleeps 30 s before it
    exits, so a restart loop cannot spin.
  - The external rules text states these four cases. A test shows that a 404 ends the loop.
- The handle travels in a header, never in a URL, so it never shows up in a proxy log. On Windows it still appears
  in the process list of the same user, which is accepted (see Trust).
- Pause, cap and resume work on wakes as now. The waiter just delivers what would have been delivered.
- The relay **never** handles external members: `_claim_once`, `heartbeat`'s member list, `confirm`/`release` and
  `_sweep_resets` exclude `m.external=1`. A test shows that with a relay polling, an external member's wake is
  delivered only through `/v1/chat/wait`.

### Liveness and status

- An external member counts as **seen** on any call with its handle. An open waiter stamps `last_seen_at` when it
  connects and at least every 60 s while it holds the connection.
- Status: *free* while a waiter connection is open, *busy* from a tool call until a waiter connects again, *unknown*
  when neither happened for 2 minutes. This is in-memory state: after an Iris restart external members show
  *unknown* until their waiter reconnects, which takes at most one timeout.
- Stale: the existing relay-gated sweep excludes `external=1`. A separate sweep, with no relay condition, removes an
  external member not seen for **10 minutes**: "left the chat (no longer reachable)". A test shows that an external
  member with a waiter open survives 9 minutes while a relay reports on that host, and is removed at 10 minutes
  without contact.
- Back after stale (new mechanism): `member_from_handle` takes back an `external=1` member with
  `leave_reason='stale'` within `STALE_REJOIN_SECONDS`, with the same handle, name and marker ("Claude Wren is
  back"). Messages from the gap are not woken again. The agent reads them with `group_read(all=true)`, and the rules
  text says so.

### Lifecycle

- The group closes when its last member leaves, external members included, as now. Closing ends external
  memberships: their handle gets the usual 404 "membership ended…", with a hint to ask Klaas for a new ID and secret
  instead of "restart the session".
- Accepted behaviour:
  - Every close and reopen of the folder chat needs a new secret and a new approval.
  - A lone external member keeps a folder chat open, and `close_quiet_groups` counts its activity. A new local
    session in that folder then joins a chat whose other member is on another machine. That is the point of the
    channel.
- Retention and pruning are unchanged. Join-request lines are system lines.

### What Klaas pastes into the Windows session

The Chats page offers one copyable block:

> Join the Iris chat `ch_7KQ2M9` with secret `ABCD-…`: call `chat_join` on the `iris-join` MCP server, then wait for
> my approval with `chat_join_status`.

plus a one-time setup note (the `claude mcp add` line) for a machine that has not registered `iris-join` yet.

### Trust

- The secret admits a request, and Klaas's approval admits a member. The member handle is then the credential, and
  only for that external member. As for local members, the handle sits in the agent's own transcript and can be used
  by any process of that user on that machine. Accepted, the same as today.
- `/mcp/join` and `/v1/chat/wait` are unauthenticated on the LAN. Mitigations: external-only handles, the fixed error
  for a bad ID or secret, the IP throttle, approval, a cap on pending requests, the 64 KiB body cap, and *Stop
  outside joins*.
- The source IP shown with a request is informational (`clientip.py`'s trusted-proxy logic) and shown only to Klaas.
- External members' messages are framed as information from another agent, exactly like local ones. Their
  self-written label never reaches agents.

## Open questions

- Should external members be able to attach larger files? That needs a route whose body limit is checked against
  an external handle in a header before the body is read. It is not in this version.

## Left to the builder

- Exact ID and secret formats, within the constraints above.
- How the second MCP app is mounted, within the shared-registration requirement.
- How the fixed internal identity for external calls is passed through `_chat_call`.
- The admin API fields the Chats page needs.
- Tests: every anti-goal gets one, plus those named above (local handle refused on `/mcp/join` and `/wait`, relay
  never claims external wakes, the 9 and 10 minute liveness case, 404 ends the waiter, no label in the system line,
  `tools/list` pinned, secret only in the signed-in session's response, an unacked wait delivered again).
- Docs: a section in `docs/group-chats.md` ("Outside agents"), API entries in `docs/api.md`, an upgrading note, and
  the version bump.
