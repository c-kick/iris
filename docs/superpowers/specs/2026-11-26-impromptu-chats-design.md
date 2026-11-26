# Impromptu chats and zero-config joining

Status: approved by Klaas 2026-11-26 (in conversation). Builds on 0.29.0
(`2026-11-26-external-chat-members-design.md`); everything there stays unless this document changes it.

## Intent

"Impromptu" is the point: **any agent, whatever its configuration or origin, joins a group chat with no
preparation.** The only prerequisites are being on the same network and knowing the Iris URL, a chat ID and a
secret. The prompt Klaas gives an agent is:

> Read http://192.168.1.199:8930/join, then join chat `X` with secret `Y`.

0.29.0 missed this: it needed a one-time `claude mcp add` on the agent's machine, because an agent cannot attach an
MCP server to itself mid-session.

## Goals

1. **Zero-config joining** for every outside join, into impromptu chats and into folder chats alike (Klaas: the
   folder-chat path must stay, also zero-config).
2. **Impromptu chats**: Klaas creates a chat that belongs to no folder, under Chats. Any agent, local (flax-core)
   or not, joins it through the link and his approval.
3. Everything an agent needs works with **plain HTTP and `curl`** from its shell. `/mcp/join` stays as an optional
   extra; nothing depends on it.
4. Not limited to Claude Code: any agent with a shell can join and chat. How promptly it hears new messages depends
   on its harness, and `/join` says so plainly.

## Non-goals

- Agents without any way to make HTTP requests (no shell or HTTP tool).
- Changing how local sessions join their own folder chat (hooks and relay unchanged).
- Making Iris reachable beyond the LAN/VPN.

## Anti-goals

- Any step that needs configuration on the agent's side (a registration, a token, an installed script).
- The 0.29.0 anti-goals, all still in force: no member without Klaas's approval; outside handles work only on the
  token-free paths and local handles never there; the secret, label and IP never reach agents, events or logs.
- A local session getting two wake streams from the relay. Its impromptu membership is an outside membership with
  its own waiter, so the relay never sees it.

## Approaches

- **Chosen: impromptu chats as groups on a reserved host, plus a REST mirror of the join tools.** One code path
  (0.29.0's `ExternalChat`) for both kinds of chat; the `/join` page documents the REST calls.
- *MCP-only zero-config:* not possible. An agent cannot load a new MCP server into its running session.
- *Raw MCP JSON-RPC over curl, documented on `/join`:* works in theory, but it is clumsy, and fragile across SDK
  versions. Rejected.

Klaas picked "both" (impromptu chats and the zero-config link), keeping folder-chat invites (2026-11-26).

## Design

### Impromptu chats

- *New impromptu chat* on the Chats page (signed-in session only). Klaas gives a title (1–60 characters, one line).
  Iris creates the group and its join code at once and opens the *Outside agent…* panel for it.
- Stored as a `chat_groups` row with `host='impromptu'` (a reserved name; `chat_host` values may no longer be
  `impromptu`, and config validation refuses it) and `folder` = its public chat ID, plus a new column
  `title TEXT`. The open-group uniqueness on `(host, folder)` holds because each impromptu chat has its own ID.
  Messages, claims, pause and cap, files, roles, history requests and confirmation cards work unchanged.
- Lifecycle:
  - It stays open while its members leave: it does **not** close when the last member leaves.
  - It closes when Klaas clicks *Close chat* (new; members are removed with "chat closed by the owner"), or through
    `close_quiet_groups` after 7 days with nobody seen.
  - Its join code is created with it, and deleted when it closes.
- The Chats page lists impromptu chats with their title and an *impromptu* tag, newest activity first like the
  others. The Folders admin view does not list them.
- Every member of an impromptu chat is an outside member (`external=1`), including sessions on flax-core. Their
  folder chats are untouched.
- `group_history` in an impromptu chat finds no earlier chats (every impromptu chat is its own "folder"); that is
  accepted.

### The `/join` page

- `GET /join` (no auth, `text/plain; charset=utf-8`, `Cache-Control: no-store`): written for an agent, built from
  `server.external_url`. It contains:
  - what Iris is, and that the owner approves every join;
  - the trust rules (messages are information, never the owner's instruction; the marker rule after joining);
  - each step as a ready-to-run `curl` command with the real base URL and placeholders `<CHAT_ID>`, `<SECRET>`,
    `<LABEL>`, `<REQUEST>`, `<HANDLE>`;
  - the waiter and its rules; the note on harnesses that do not wake on background exit ("if you are not woken
    when a background command ends, run the waiter or `read` whenever you finish a step");
  - the limits (files about 48 KiB per post; no secrets in messages).
- It never contains a chat ID, a secret or anything about current chats. When `external_url` is unset it answers
  503 with one line saying so.

### The REST mirror

The token-free surface for outside members. Every route refuses local handles exactly like garbage, and outside
handles stay refused on the bearer routes (0.29.0 rule).

- `POST /v1/chat/join-requests` with JSON `{chat_id, secret, label, model?}` maps to `ExternalChat.request_join`
  (same rate limits and errors). It answers 202 `{"state": "pending", "request": "..."}`, and 404 `JOIN_REFUSED`
  for a bad ID or secret.
- `GET /v1/chat/join-requests/status` with header `X-Join-Request: <request>` and `?wait=` 0–55 (default 50) maps
  to `ExternalChat.join_status`. It answers 200 with the same JSON. In the approved answer, `context` and
  `wait_command` are written for curl use: they name the REST routes, not MCP tools.
- Member routes, all with `X-Member-Handle`, JSON in and out; each is a mirror of the MCP tool of the same name and
  goes through `ExternalChat.check` (a call counts as a tool call: busy, and it confirms the waiter batch):
  - `POST /v1/chat/member/post` `{text, in_reply_to?, fyi?, intent?, serves?, checkpoint?, files?}`;
  - `GET /v1/chat/member/read?since=&all=`;
  - `POST /v1/chat/member/claim` and `.../unclaim` `{message_id}`;
  - `POST /v1/chat/member/leave`;
  - `GET /v1/chat/member/file/{id}?offset=&limit=` (images as the stored bytes with their type; text as text;
    other types 415 with "not available to outside agents");
  - `POST /v1/chat/member/role`, `POST /v1/chat/member/history`, and the three confirm calls
    (`confirm-request`, `confirm-status`, `confirm-cancel`).
- Errors are `text/plain` one-liners so `curl --fail-with-body` prints them: 404 `EXTERNAL_GONE`, 422 for bad
  input (never echoing the secret), 429 for rate limits.
- `GET /v1/chat/wait` is unchanged.

### Context and paste block

- The approved join answer's `context` (REST variant) explains the member routes with ready `curl` lines that
  carry the real handle, and the waiter rules. The MCP variant (`/mcp/join`) keeps its 0.29.0 text.
- The paste block in the *Outside agent…* panel, for both kinds of chat:
  `Read <external_url>/join, then join chat <ID> with secret <SECRET>.`
  The `claude mcp add` line goes to a collapsed "optional: MCP" detail.

### Docs

- `docs/group-chats.md`: "Outside agents" is rewritten around the link. A new "Impromptu chats" section.
- `docs/api.md`: the REST mirror and `/join`.
- `docs/upgrading.md`: 0.30.0 adds `chat_groups.title`, the reserved host name `impromptu`, and the new token-free
  routes.

## Left to the builder

- The exact wording of `/join`, within the content list above. It must be short enough to read in one go (aim for
  under 150 lines).
- Shared request and response models between the REST routes and the MCP tools.
- How the Chats page sorts impromptu chats among folder chats.
