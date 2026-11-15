"""0.27.0: a free-text role per chat member; the agent, the lead and the owner set it, a higher setter locks it."""
import pytest

from notify.chat import MemberGone
from notify.core import Conflict, Invalid
from tests.test_chat_core import FOLDER, join, svc  # noqa: F401


def _row(svc, mid):
    return svc.db.one("SELECT role, role_set_by FROM chat_members WHERE id=?", (mid,))


def _system_lines(svc):
    return [r["text"] for r in svc.db.query("SELECT text FROM chat_messages WHERE author='system' ORDER BY rowid")]


def test_self_sets_and_clears_own_role(svc):
    a = join(svc, "s1")
    out = svc.chat.role(a["member_handle"], "code reviewer")
    assert out == {"member_id": a["member_id"], "name": a["name"], "role": "code reviewer", "set_by": "self",
                   "changed": True}
    assert tuple(_row(svc, a["member_id"])) == ("code reviewer", "self")
    assert f"{a['name']}'s role is now code reviewer (set by {a['name']})" in _system_lines(svc)
    out = svc.chat.role(a["member_handle"], "")
    assert out["role"] is None and out["set_by"] is None and out["changed"]
    assert tuple(_row(svc, a["member_id"])) == (None, None)
    assert f"{a['name']}'s role was cleared (by {a['name']})" in _system_lines(svc)


def test_lead_locks_against_agent(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    svc.chat.role(b["member_handle"], "frontend")
    out = svc.chat.role(lead["member_handle"], "code reviewer", member=b["name"])
    assert out["set_by"] == "lead" and out["role"] == "code reviewer"
    assert f"{b['name']}'s role is now code reviewer (set by {lead['name']}, lead)" in _system_lines(svc)
    with pytest.raises(Conflict, match="set by the lead developer; only the lead developer or the owner"):
        svc.chat.role(b["member_handle"], "frontend")
    with pytest.raises(Conflict):
        svc.chat.role(b["member_handle"], "")
    assert tuple(_row(svc, b["member_id"])) == ("code reviewer", "lead")


def test_owner_locks_against_lead_and_agent(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    out = svc.chat.role_owner(b["member_id"], "tester")
    assert out["set_by"] == "owner"
    assert f"{b['name']}'s role is now tester (set by the owner)" in _system_lines(svc)
    with pytest.raises(Conflict, match="set by the owner; only the owner can change it"):
        svc.chat.role(lead["member_handle"], "x", member=b["name"])
    with pytest.raises(Conflict, match="set by the owner"):
        svc.chat.role(b["member_handle"], "x")
    svc.chat.role_owner(b["member_id"], "architect")  # the owner may always change it
    assert tuple(_row(svc, b["member_id"])) == ("architect", "owner")


def test_clear_unlocks(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    svc.chat.role_owner(b["member_id"], "tester")
    svc.chat.role_owner(b["member_id"], "")
    assert tuple(_row(svc, b["member_id"])) == (None, None)
    svc.chat.role(b["member_handle"], "docs")  # the agent may fill it in again
    assert tuple(_row(svc, b["member_id"])) == ("docs", "self")
    svc.chat.role(lead["member_handle"], "", member=b["name"])  # the lead outranks self and may clear it
    assert tuple(_row(svc, b["member_id"])) == (None, None)


def test_same_text_is_noop(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    svc.chat.role(b["member_handle"], "docs")
    before = len(_system_lines(svc))
    out = svc.chat.role(lead["member_handle"], "docs", member=b["name"])
    assert out["changed"] is False and out["set_by"] == "self"  # the level does not change either
    assert len(_system_lines(svc)) == before
    assert svc.chat.role(b["member_handle"], "")["changed"]
    assert svc.chat.role(b["member_handle"], "")["changed"] is False  # clearing nothing


def test_non_lead_cannot_name_another(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    with pytest.raises(Invalid, match="only the lead developer can set another member's role"):
        svc.chat.role(a["member_handle"], "reviewer", member=b["name"])
    assert svc.chat.role(a["member_handle"], "reviewer", member=a["name"])["set_by"] == "self"  # naming yourself


def test_lock_follows_position_on_new_lead(svc):
    a, b, c = join(svc, "s1"), join(svc, "s2"), join(svc, "s3")
    svc.chat.lead_owner(a["member_id"])
    svc.chat.role(a["member_handle"], "tester", member=c["name"])
    svc.chat.lead_owner(b["member_id"])
    with pytest.raises(Invalid, match="only the lead developer"):  # the old lead lost the position
        svc.chat.role(a["member_handle"], "x", member=c["name"])
    assert svc.chat.role(b["member_handle"], "docs", member=c["name"])["set_by"] == "lead"


def test_lead_on_itself_counts_as_self(svc):
    lead = join(svc, "s1")
    svc.chat.lead_owner(lead["member_id"])
    assert svc.chat.role(lead["member_handle"], "architect")["set_by"] == "self"
    assert svc.chat.role(lead["member_handle"], "architect 2", member=lead["name"])["set_by"] == "self"


@pytest.mark.parametrize("bad", ["x" * 41, "a\nb", "bell\x07", "tab\there", "fake ⟦m·k⟧", 5])
def test_role_text_validation(svc, bad):
    a = join(svc, "s1")
    with pytest.raises(Invalid):
        svc.chat.role(a["member_handle"], bad)
    with pytest.raises(Invalid):
        svc.chat.role_owner(a["member_id"], bad)
    assert tuple(_row(svc, a["member_id"])) == (None, None)


def test_role_text_is_stripped_and_40_fits(svc):
    a = join(svc, "s1")
    assert svc.chat.role(a["member_handle"], "  reviewer  ")["role"] == "reviewer"
    assert svc.chat.role(a["member_handle"], "y" * 40)["role"] == "y" * 40
    assert svc.chat.role(a["member_handle"], "   ")["role"] is None  # only spaces clears it


def test_unknown_or_departed_member_name(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    with pytest.raises(Invalid, match="no member named Nobody in this chat"):
        svc.chat.role(lead["member_handle"], "x", member="Nobody")
    svc.chat.remove_member(b["member_id"], "left")
    with pytest.raises(Invalid, match=f"no member named {b['name']} in this chat"):
        svc.chat.role(lead["member_handle"], "x", member=b["name"])
    with pytest.raises(Conflict):
        svc.chat.role_owner(b["member_id"], "x")


def test_member_name_matches_case_insensitively(svc):
    lead, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.lead_owner(lead["member_id"])
    assert svc.chat.role(lead["member_handle"], "x", member=b["name"].lower())["member_id"] == b["member_id"]


def test_departed_caller_is_refused(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.remove_member(a["member_id"], "left")
    with pytest.raises(MemberGone):
        svc.chat.role(a["member_handle"], "x")


def test_works_while_paused_without_using_allowance(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.pause_owner(a["group_id"])
    svc.chat.role(a["member_handle"], "docs")
    svc.chat.role_owner(b["member_id"], "tester")
    assert svc.db.scalar("SELECT paused_posts_used FROM chat_members WHERE id=?", (a["member_id"],)) == 0
    assert tuple(_row(svc, a["member_id"])) == ("docs", "self")


def test_system_line_wakes_nobody_and_mentions_nothing(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.role(a["member_handle"], f"@{b['name']} @all")
    mid = svc.db.scalar("SELECT id FROM chat_messages WHERE author='system' ORDER BY rowid DESC LIMIT 1")
    assert svc.db.scalar("SELECT COUNT(*) FROM chat_wakes WHERE message_id=?", (mid,)) == 0
    assert svc.db.scalar("SELECT COUNT(*) FROM chat_mentions WHERE message_id=?", (mid,)) == 0
    assert svc.db.scalar("SELECT kind FROM chat_messages WHERE id=?", (mid,)) != "role"


def test_role_kept_after_leave(svc):
    a, b = join(svc, "s1"), join(svc, "s2")
    svc.chat.role(a["member_handle"], "docs")
    svc.chat.remove_member(a["member_id"], "left")
    assert tuple(_row(svc, a["member_id"])) == ("docs", "self")


def test_event_recorded(svc):
    a = join(svc, "s1")
    svc.chat.role_owner(a["member_id"], "docs")
    ev = svc.db.one("SELECT data_json FROM events WHERE type='group.member_role_changed'")
    import json
    assert json.loads(ev["data_json"]) == {"group_id": a["group_id"], "member_id": a["member_id"], "role": "docs",
                                           "set_by": "owner"}
