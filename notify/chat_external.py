"""Outside agents in a group chat: join codes, join requests, the external guard, the waiter and the stale sweep.

An outside agent (a Claude Code session on another machine) joins an open folder chat with a chat ID and a secret
the owner hands out, and the owner approves every request. It is a member like the others for messages, but it
has no hooks and no relay: it hears the chat through a `curl` long poll (`/v1/chat/wait`) and its handle is the
only credential, valid on the token-free paths only (never on `/mcp` or the bearer routes).
"""

from __future__ import annotations

import base64
import secrets
import sqlite3
from typing import TYPE_CHECKING, Any

from .auth import hash_token
from .core import Invalid, NotFound, external_base
from .db import dumps, iso, now_iso

if TYPE_CHECKING:
    from .chat import Chat
    from .store import MasterKey

SECRET_BYTES = 16  # 128 bits
ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"  # base32


def _new_secret() -> str:
    """26 base32 characters (128 bits), dashes every 4 for reading aloud and typing."""
    raw = base64.b32encode(secrets.token_bytes(SECRET_BYTES)).decode().rstrip("=")
    return "-".join(raw[i:i + 4] for i in range(0, len(raw), 4))


class ExternalChat:
    def __init__(self, chat: Chat):
        self.chat = chat
        # set by app.py once the service is built (the key lives with the config store); None: codes cannot be made
        self.master_key: MasterKey | None = None

    @property
    def db(self):
        return self.chat.db

    # ------------------------------------------------------------------ join codes
    @staticmethod
    def normalise_secret(s: str) -> str:
        """Spaces and dashes dropped, upper case, dashes back every 4 characters (what show_code displays)."""
        raw = "".join(ch for ch in s if ch not in " -\t\r\n").upper()
        return "-".join(raw[i:i + 4] for i in range(0, len(raw), 4))

    def paste_block(self, chat_id: str, secret: str) -> tuple[str, str]:
        """(the text the owner pastes to the agent, the one-time `claude mcp add` line)."""
        base = external_base(self.chat.svc.config)
        if not base:
            raise Invalid("server.external_url is not set")
        paste = (f"Join the Iris chat `{chat_id}` with secret `{secret}`: call `chat_join` on the `iris-join` MCP "
                 "server, then wait for my approval with `chat_join_status`.")
        return paste, f"claude mcp add --transport http iris-join {base}/mcp/join"

    def _code_out(self, chat_id: str, secret: str) -> dict[str, Any]:
        paste, setup = self.paste_block(chat_id, secret)
        return {"chat_id": chat_id, "secret": secret, "paste": paste, "setup": setup}

    def create_code(self, group_id: str) -> dict[str, Any]:
        """The group's join code: new, or (on an existing one) the same public ID with a new secret."""
        if self.master_key is None:
            raise Invalid("no master key")
        if not external_base(self.chat.svc.config):
            raise Invalid("server.external_url is not set")
        secret = _new_secret()
        enc, sha = self.master_key.encrypt(secret), hash_token(secret)
        with self.db.tx() as c:
            g = c.execute("SELECT state FROM chat_groups WHERE id=?", (group_id,)).fetchone()
            if g is None:
                raise NotFound("group not found")
            if g["state"] != "open":
                raise Invalid("group is closed")
            have = c.execute("SELECT public_id FROM chat_join_codes WHERE group_id=?", (group_id,)).fetchone()
            if have is not None:
                chat_id = have["public_id"]
                c.execute("UPDATE chat_join_codes SET secret_enc=?, secret_sha256=?, created_at=? WHERE group_id=?",
                          (enc, sha, now_iso(), group_id))
            else:
                while True:  # a public ID taken by another group: draw again
                    chat_id = "ch_" + "".join(secrets.choice(ID_ALPHABET) for _ in range(6))
                    if c.execute("SELECT 1 FROM chat_join_codes WHERE public_id=?", (chat_id,)).fetchone() is None:
                        break
                c.execute("INSERT INTO chat_join_codes(group_id, public_id, secret_enc, secret_sha256, created_at)"
                          " VALUES (?, ?, ?, ?, ?)", (group_id, chat_id, enc, sha, now_iso()))
            # the event names the group only: the secret never leaves the response to the signed-in page
            self.chat._event(c, "group.join_code_set", "admin-ui", {"group_id": group_id})
        return self._code_out(chat_id, secret)

    def show_code(self, group_id: str) -> dict[str, Any] | None:
        row = self.db.one("SELECT public_id, secret_enc FROM chat_join_codes WHERE group_id=?", (group_id,))
        if row is None or self.master_key is None:
            return None
        return self._code_out(row["public_id"], self.master_key.decrypt(row["secret_enc"]))

    def delete_code(self, group_id: str) -> None:
        """Stop outside joins. Requests already made stay decidable: they reached the owner."""
        with self.db.tx() as c:
            if c.execute("DELETE FROM chat_join_codes WHERE group_id=?", (group_id,)).rowcount:
                self.chat._event(c, "group.join_code_removed", "admin-ui", {"group_id": group_id})
