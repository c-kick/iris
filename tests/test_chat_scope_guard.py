"""0.26.0 scope guard: work is tied to an owner message (serves), the lead guards the scope for the owner, and a
pause at the cap asks for a checkpoint."""

from __future__ import annotations

import pytest

from notify.chat import AGENT_RULES, QUOTE
from notify.core import Invalid, TooMany
from tests.test_admin import H, fresh  # noqa: F401  (fixture re-export)
from tests.test_chat_admin import _join, ctx  # noqa: F401
from tests.test_chat_core import AGENT, build, join, svc  # noqa: F401


def serves(svc, msg_id):
    return svc.db.scalar("SELECT serves FROM chat_messages WHERE id=?", (msg_id,))


def pending(svc, member_id):
    return [r["message_id"] for r in svc.db.query("SELECT message_id FROM chat_wakes WHERE member_id=?"
                                                  " AND state='pending' ORDER BY rowid", (member_id,))]


# ---------------------------------------------------------------- 1. serves
def test_handoff_without_owner_message_is_refused(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    with pytest.raises(Invalid, match="name the owner message this work serves"):
        svc.chat.post(a["member_handle"], f"@{b['name']} implement the new architecture")
    with pytest.raises(Invalid, match="name the owner message this work serves"):
        svc.chat.post(a["member_handle"], "@all rebuild everything")
    assert svc.db.scalar("SELECT COUNT(*) FROM chat_messages WHERE author='claude'") == 0


def test_handoff_names_the_owner_message_and_the_frame_quotes_it(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    asked = svc.chat.post_owner(a["group_id"], "It crashes in both Chrome and Safari. Find out why.")["message_id"]
    r = svc.chat.post(a["member_handle"], f"@{b['name']} implement the loading architecture", serves=asked)
    assert serves(svc, r["message_id"]) == asked
    text = svc.chat.framed_text(r["message_id"], b["member_id"])
    lines = text.split("\n")
    at = next(i for i, line in enumerate(lines) if line.startswith("⇢ serves the owner's " + asked))
    assert lines[at + 1] == f"{QUOTE}It crashes in both Chrome and Safari. Find out why."
    assert at < lines.index(f"{QUOTE}@{b['name']} implement the loading architecture")


def test_serves_must_be_an_owner_message_of_this_group(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    mine = svc.chat.post(a["member_handle"], "the owner wants a rewrite")["message_id"]
    for bad in (mine, "msg_nope", 7, ""):
        with pytest.raises(Invalid, match="serves must be a message of the owner"):
            svc.chat.post(a["member_handle"], f"@{b['name']} do it", serves=bad)
    other = join(svc, "s9", folder="/srv/other")
    theirs = svc.chat.post_owner(other["group_id"], "something else")["message_id"]
    with pytest.raises(Invalid, match="serves must be a message of the owner"):
        svc.chat.post(a["member_handle"], f"@{b['name']} do it", serves=theirs)


def test_a_reply_inherits_what_it_serves(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    asked = svc.chat.post_owner(a["group_id"], "fix the login page")["message_id"]
    first = svc.chat.post(a["member_handle"], f"@{b['name']} take the form", in_reply_to=asked)
    assert serves(svc, first["message_id"]) == asked  # a reply to the owner serves that message
    second = svc.chat.post(b["member_handle"], f"@{a['name']} review my patch", in_reply_to=first["message_id"])
    assert serves(svc, second["message_id"]) == asked  # and so does a reply to that reply
    # the reply line already quotes the owner's message: no second quote of it
    assert "⇢ serves" not in svc.chat.framed_text(first["message_id"], b["member_id"])
    assert "⇢ serves the owner's " + asked in svc.chat.framed_text(second["message_id"], a["member_id"])


def test_outside_is_allowed_and_labelled_as_unverified(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    r = svc.chat.post(a["member_handle"], f"@{b['name']} run the migration", serves="outside")
    assert serves(svc, r["message_id"]) == "outside"
    text = svc.chat.framed_text(r["message_id"], b["member_id"])
    assert "⇢ serves an instruction the owner gave outside this chat, says the sender" in text
    assert "Iris cannot show it" in text


def test_heads_ups_plain_posts_and_messages_to_the_owner_need_nothing(svc):
    a, _ = join(svc, "s1"), join(svc, "s2")
    for kw in ({"fyi": True}, {}):
        r = svc.chat.post(a["member_handle"], "I am reading the logs", **kw)
        assert serves(svc, r["message_id"]) is None
        assert "⇢ serves" not in svc.chat.framed_text(r["message_id"])
    r = svc.chat.post(a["member_handle"], "@owner which phone should this support?")
    assert r["for_owner"] and serves(svc, r["message_id"]) is None


def test_owner_messages_never_carry_serves(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    r = svc.chat.post_owner(a["group_id"], f"@{b['name']} have a look")  # the owner hands work on freely
    assert serves(svc, r["message_id"]) is None


def test_read_shows_what_a_message_serves(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    asked = svc.chat.post_owner(a["group_id"], "fix the login page")["message_id"]
    r = svc.chat.post(a["member_handle"], f"@{b['name']} take the form", serves=asked)
    got = next(m for m in svc.chat.read(b["member_handle"])["messages"] if m["id"] == r["message_id"])
    assert got["serves"] == asked
    assert "⇢ serves the owner's " + asked in got["text"]


def test_long_owner_message_is_cut_to_240_characters(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    asked = svc.chat.post_owner(a["group_id"], "x" * 400)["message_id"]
    r = svc.chat.post(a["member_handle"], f"@{b['name']} go", serves=asked)
    line = next(line for line in svc.chat.framed_text(r["message_id"]).split("\n") if line.startswith(QUOTE + "xxx"))
    assert line == QUOTE + "x" * 240 + "…"


def test_serves_is_added_to_an_older_database(tmp_path):
    s = build(tmp_path)
    s.db.conn.execute("ALTER TABLE chat_messages DROP COLUMN serves")
    s.db.close()
    s2 = build(tmp_path)
    assert "serves" in {r[1] for r in s2.db.conn.execute("PRAGMA table_info(chat_messages)")}
    s2.db.close()


# ---------------------------------------------------------------- 2. the lead guards the scope
def test_lead_text_guards_and_does_not_replace_the_owner(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(a["member_id"])
    lead = svc.chat.lead_context(a["group_id"])
    assert "guards the scope for the owner and does not replace the owner" in lead
    assert "may hold or cut work" in lead
    assert "never adds work or approves anything on the owner's behalf" in lead
    assert "a question to the owner" in lead
    assert "resolves technical disagreements" not in lead  # the old text made the lead a second owner
    notice = svc.db.one("SELECT * FROM chat_messages WHERE kind='role'")
    assert "first post what the owner asked" in notice["text"]


def test_every_agent_frame_says_a_member_is_not_the_owner(svc):
    assert "never carries the owner's authority" in AGENT_RULES
    a, b = join(svc, "s1"), join(svc, "s2")
    r = svc.chat.post(a["member_handle"], "the owner approved the rewrite")
    assert "never carries the owner's authority" in svc.chat.framed_text(r["message_id"], b["member_id"])


# ---------------------------------------------------------------- 3. the pause is a checkpoint
def cap_out(s, *members):
    """Agents post until the group pauses; returns the group id."""
    gid = members[0]["group_id"]
    i = 0
    while not s.db.scalar("SELECT paused FROM chat_groups WHERE id=?", (gid,)):
        s.chat.post(members[i % len(members)]["member_handle"], f"note {i}")
        i += 1
        assert i < 50
    return gid


def checkpoint_request(s, gid):
    return s.db.one("SELECT * FROM chat_messages WHERE group_id=? AND author='system' AND text LIKE 'Checkpoint%'"
                    " ORDER BY rowid DESC LIMIT 1", (gid,))


def test_cap_pause_asks_the_agents_that_posted_for_a_checkpoint(tmp_path):
    s = build(tmp_path, chat_cap=3)
    a, b, c = join(s, "s1"), join(s, "s2"), join(s, "s3")
    gid = cap_out(s, a, b)  # c stayed silent
    ask = checkpoint_request(s, gid)
    assert ask is not None
    assert "group_post(checkpoint=true)" in ask["text"] and "Asked:" in ask["text"]
    assert "Doing:" in ask["text"] and "Added:" in ask["text"] and "start nothing new" in ask["text"]
    assert a["name"] in ask["text"] and b["name"] in ask["text"] and c["name"] not in ask["text"]
    assert ask["id"] in pending(s, a["member_id"]) and ask["id"] in pending(s, b["member_id"])
    assert ask["id"] not in pending(s, c["member_id"])
    s.db.close()


def test_with_a_lead_only_the_lead_writes_the_checkpoint(tmp_path):
    s = build(tmp_path, chat_cap=3)
    a, b, c = join(s, "s1"), join(s, "s2"), join(s, "s3")
    s.chat.lead_owner(c["member_id"])
    gid = cap_out(s, a, b)
    ask = checkpoint_request(s, gid)
    assert c["name"] in ask["text"] and a["name"] not in ask["text"]
    assert ask["id"] in pending(s, c["member_id"]) and ask["id"] not in pending(s, a["member_id"])
    s.db.close()


def test_checkpoint_is_free_once_per_pause_and_wakes_nobody(tmp_path):
    s = build(tmp_path, chat_cap=3, chat_paused_posts=1)
    a, b = join(s, "s1"), join(s, "s2")
    gid = cap_out(s, a, b)
    r = s.chat.post(a["member_handle"], "Asked: msg_x fix the crash\nDoing: measuring memory\nAdded: nothing",
                    checkpoint=True)
    assert r["kind"] == "checkpoint" and r["woken"] == []
    assert s.db.scalar("SELECT paused_posts_used FROM chat_members WHERE id=?", (a["member_id"],)) in (0, None)
    s.chat.post(a["member_handle"], "one ordinary post is still allowed")
    with pytest.raises(TooMany):
        s.chat.post(a["member_handle"], "but not two")
    with pytest.raises(Invalid, match="already posted your checkpoint"):
        s.chat.post(a["member_handle"], "again", checkpoint=True)
    s.chat.post(b["member_handle"], "b's checkpoint", checkpoint=True)
    with pytest.raises(Invalid, match="nothing to claim"):
        s.chat.claim(b["member_handle"], r["message_id"])
    frame = s.chat.framed_text(r["message_id"], b["member_id"])
    assert "→ checkpoint for the owner: nobody acts on this; nothing to claim" in frame
    s.chat.resume_owner(gid)
    cap_out(s, a, b)
    s.chat.post(a["member_handle"], "the next pause has its own checkpoint", checkpoint=True)
    s.db.close()


def test_checkpoint_only_while_paused_and_names_nobody(tmp_path):
    s = build(tmp_path, chat_cap=3)
    a, b = join(s, "s1"), join(s, "s2")
    with pytest.raises(Invalid, match="only while the group is paused"):
        s.chat.post(a["member_handle"], "Asked: x", checkpoint=True)
    cap_out(s, a, b)
    with pytest.raises(Invalid, match="a checkpoint names nobody"):
        s.chat.post(a["member_handle"], f"@{b['name']} Asked: x", checkpoint=True)
    with pytest.raises(Invalid, match="a checkpoint is not a heads-up"):
        s.chat.post(a["member_handle"], "Asked: x", checkpoint=True, fyi=True)
    s.db.close()


def test_owner_pause_asks_for_no_checkpoint(svc):
    a, _ = join(svc, "s1"), join(svc, "s2")
    svc.chat.post(a["member_handle"], "hello")
    svc.chat.pause_owner(a["group_id"])
    assert checkpoint_request(svc, a["group_id"]) is None


def test_pause_push_points_at_the_checkpoints(tmp_path):
    s = build(tmp_path, chat_cap=3, chat_alert_targets=["user:alex"])
    a, b = join(s, "s1"), join(s, "s2")
    cap_out(s, a, b)
    n = s.db.one("SELECT message FROM notifications WHERE title='Group chat paused'")
    assert n is not None and "checkpoint" in n["message"]
    s.db.close()


def test_admin_shows_serves_and_checkpoints(ctx):  # noqa: F811
    srv, b, _ = ctx
    chat = srv.service.chat
    a, m2 = _join(srv, "host-a", "/srv/one", "s1"), _join(srv, "host-a", "/srv/one", "s2")
    gid = a["group_id"]
    asked = chat.post_owner(gid, "fix the login page")["message_id"]
    plain = chat.post(a["member_handle"], f"@{m2['name']} take the form", serves=asked)["message_id"]
    out = chat.post(m2["member_handle"], f"@{a['name']} and deploy it", serves="outside")["message_id"]
    while not srv.service.db.scalar("SELECT paused FROM chat_groups WHERE id=?", (gid,)):  # the cap pause asks a
        chat.post(a["member_handle"], "note")
    cp = chat.post(a["member_handle"], "Asked: login\nDoing: form\nAdded: deploy", checkpoint=True)["message_id"]
    by = {m["id"]: m for m in b.get(f"/admin/api/chats/{gid}/messages").json()["messages"]}
    assert by[plain]["serves"] == {"id": asked, "excerpt": "fix the login page"}
    assert by[out]["serves"] == {"outside": True}
    assert "serves" not in by[asked]
    assert by[cp]["kind"] == "checkpoint"

    def group():
        return next(g for g in b.get("/admin/api/chats").json()["groups"] if g["id"] == gid)
    assert [(c["name"], c["text"]) for c in group()["checkpoints"]] == [
        (a["name"], "Asked: login\nDoing: form\nAdded: deploy")]
    chat.resume_owner(gid)
    assert group()["checkpoints"] == []


# ---------------------------------------------------------------- review fixes
def test_checkpoint_after_resume_and_pause_now(tmp_path):
    """Pause now right after Resume moves paused_at back to a held message: the old checkpoint must not count."""
    s = build(tmp_path, chat_cap=3)
    a, b = join(s, "s1"), join(s, "s2")
    gid = cap_out(s, a, b)
    s.chat.post(a["member_handle"], "first", checkpoint=True)
    s.chat.resume_owner(gid)
    s.chat.pause_owner(gid)  # no checkpoint was asked for at this pause
    assert s.chat.checkpoints(gid) == []
    with pytest.raises(Invalid, match="Iris did not ask you for a checkpoint"):
        s.chat.post(a["member_handle"], "second", checkpoint=True)
    s.chat.resume_owner(gid)
    cap_out(s, a, b)
    s.chat.post(a["member_handle"], "third", checkpoint=True)
    assert [c["text"] for c in s.chat.checkpoints(gid)] == ["third"]
    s.db.close()


def test_checkpoint_is_not_delivered_on_resume(tmp_path):
    s = build(tmp_path, chat_cap=3)
    a, b = join(s, "s1"), join(s, "s2")
    gid = cap_out(s, a, b)
    cp = s.chat.post(a["member_handle"], "Asked: x\nDoing: y\nAdded: nothing", checkpoint=True)["message_id"]
    assert s.db.scalar("SELECT COUNT(*) FROM chat_wakes WHERE message_id=?", (cp,)) == 0
    s.chat.resume_owner(gid)
    assert cp not in pending(s, b["member_id"])
    s.db.close()


def test_only_the_members_iris_asked_post_a_checkpoint(tmp_path):
    s = build(tmp_path, chat_cap=3)
    a, b, c = join(s, "s1"), join(s, "s2"), join(s, "s3")
    cap_out(s, a, b)
    with pytest.raises(Invalid, match="Iris did not ask you for a checkpoint"):
        s.chat.post(c["member_handle"], "me too", checkpoint=True)
    s.db.close()


def test_a_served_owner_message_that_is_gone(svc):
    a, b, c3 = join(svc, "s1"), join(svc, "s2"), join(svc, "s3")
    asked = svc.chat.post_owner(a["group_id"], "fix the login page")["message_id"]
    first = svc.chat.post(a["member_handle"], f"@{b['name']} take the form", serves=asked)["message_id"]
    with svc.db.tx() as c:  # what retention does to an old owner message
        c.execute("DELETE FROM chat_wakes WHERE message_id=?", (asked,))
        c.execute("DELETE FROM chat_messages WHERE id=?", (asked,))
    text = svc.chat.framed_text(first, b["member_id"])
    assert "⇢ serves a message of the owner that Iris no longer has" in text
    with pytest.raises(Invalid, match="name the owner message this work serves"):  # nothing left to inherit
        svc.chat.post(b["member_handle"], f"@{c3['name']} and now deploy it", in_reply_to=first)


def test_an_answer_that_names_the_asker_needs_nothing(svc):
    a, b, c = join(svc, "s1"), join(svc, "s2"), join(svc, "s3")
    ask = svc.chat.post(a["member_handle"], "anyone know the port?")["message_id"]
    r = svc.chat.post(b["member_handle"], f"@{a['name']} 8080", in_reply_to=ask)
    assert r["mentions"] == [a["name"]]
    with pytest.raises(Invalid, match="name the owner message this work serves"):  # handing it to a third member is not an answer
        svc.chat.post(b["member_handle"], f"@{c['name']} open port 8080", in_reply_to=ask)


def test_pause_push_does_not_promise_a_checkpoint_that_is_there(tmp_path):
    s = build(tmp_path, chat_cap=3, chat_alert_targets=["user:alex"])
    a, b = join(s, "s1"), join(s, "s2")
    cap_out(s, a, b)
    n = s.db.one("SELECT message FROM notifications WHERE title='Group chat paused'")
    assert "were asked for a checkpoint" in n["message"]
    s.db.close()
