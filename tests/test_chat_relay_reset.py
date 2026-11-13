"""The relay's context reset. The pure checks always run; the real-tmux checks (a private tmux server with a fake
prompt program: /clear is typed and submitted only into an empty input line, text typed there is never sent and stays)
run only with IRIS_TMUX_TESTS=1, because they start and drive a tmux server."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time

import pytest

from tests.test_chat_relay_codex import relay

tmux_only = pytest.mark.skipif(not shutil.which("tmux") or os.environ.get("IRIS_TMUX_TESTS") != "1",
                               reason="drives a tmux server: run with IRIS_TMUX_TESTS=1")

FAKE = r'''
import sys
out = open(sys.argv[1], "a")
while True:
    sys.stdout.write("> "); sys.stdout.flush()
    line = sys.stdin.readline()
    if not line:
        break
    out.write(line); out.flush()
'''


def test_input_line_check():
    top = "\u256d" + "\u2500" * 20 + "\u256e"
    box = "\u2502 > {}          \u2502"
    before = f"history\n{top}\n" + box.format("") + "\n"
    # Claude: border above, the input line, then a suggestion list under it
    assert relay._input_holds_clear(before, f"history\n{top}\n" + box.format("/clear") + "\n  /clear  clear the context")
    # Claude with a placeholder in the empty line
    assert relay._input_holds_clear(f"{top}\n" + box.format('Try "fix lint"'), f"{top}\n" + box.format("/clear"))
    assert relay._input_holds_clear("\u203a ", "\u203a /clear")  # Codex, nothing above
    # text was there: the changed line is "half/clear"
    assert not relay._input_holds_clear("> half", "> half/clear")
    # an earlier /clear in the history is not the input line
    assert not relay._input_holds_clear("> /clear\n> half", "> /clear\n> half/clear")
    # a two-line draft: /clear alone on its second line, the first line above it is the draft
    assert not relay._input_holds_clear(f"{top}\n\u2502 > fix the tests \u2502\n\u2502   \u2502",
                                        f"{top}\n\u2502 > fix the tests \u2502\n\u2502   /clear \u2502")
    assert not relay._input_holds_clear("x", "x")


def test_input_line_check_suggestions_above_the_box():
    """Claude Code 2.1.322 (captured 2026-11-12): the suggestion list opens above the input box, so the first changed
    line with /clear is the suggestion row, not the input line."""
    rule = "─" * 40
    sugg = "  ❯ /clear                     Start a new session with empty context; previous sess"
    before = "\n".join(["history", "", rule, "❯ Try \"how do I log an error?\"", rule,
                        "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 2 agents"])
    after = "\n".join(["history", sugg, rule, "❯ /clear", rule,
                       "  ⏵⏵ auto mode on (shift+tab to cycle)"])
    assert relay._input_holds_clear(before, after)
    # the same screen with a draft in the input: never sent
    assert not relay._input_holds_clear(before.replace("Try \"how do I log an error?\"", "half"),
                                        after.replace(" /clear", " half/clear"))
    # a two-line draft under the suggestions: the line above the input's /clear is the draft
    assert not relay._input_holds_clear("\n".join(["", rule, "❯ fix", rule]),
                                        "\n".join([sugg, rule, "❯ fix", "  /clear", rule]))


def test_codex_refuses_when_it_cannot_tell_which_window(monkeypatch):
    me = os.getpid()
    base = {"kind": "codex", "pid": me, "pid_start": relay.pid_start(me), "folder": "/srv/app", "shared_process": True}
    monkeypatch.setattr(relay, "_codex_tuis", lambda folder: [111])
    monkeypatch.setattr(relay, "_environ", lambda pid: {"TMUX_PANE": "%1", "TMUX": "/tmp/x,1,0"})
    monkeypatch.setattr(relay, "_pane_of", lambda pid: None)
    assert relay.do_reset({**base, "codex_members": 2}) == "not_found", "two Codex members on one app-server"
    monkeypatch.setattr(relay, "_codex_tuis", lambda folder: [111, 222])
    assert relay.do_reset({**base, "codex_members": 1}) == "not_found", "two windows in the folder"
    monkeypatch.setattr(relay, "_codex_tuis", lambda folder: [111])
    monkeypatch.setattr(relay, "_environ", lambda pid: {})
    assert relay.do_reset({**base, "codex_members": 1}) == "not_tmux"


# fictional thread ids (UUIDv7, as Codex makes them); Codex 0.169 shows 29 characters of one in a title, then "..."
WREN, LARK = "01a1d000-1111-7222-8333-444455556666", "01a1d000-1111-7222-8333-777788889999"


def cut(tid: str) -> str:
    return tid[:29] + "..."


@pytest.fixture
def two_codex_windows(monkeypatch):
    """Two Codex members in one folder, one app-server, two tmux windows titled the way Codex titles them with
    terminal_title = ["activity", "project-name", "thread-id"]: %5 shows Wren's thread, %8 Lark's."""
    me = os.getpid()
    titles = {"%5": f"\u2839 iris | {cut(WREN)}", "%8": f"iris | {cut(LARK)}"}
    loaded = {WREN, LARK, "01a1d999-0000-7000-8000-000000000000"}
    sent: list[tuple] = []
    state = {"on_wait": None}
    monkeypatch.setattr(relay, "_codex_tuis", lambda folder: [111, 222])
    monkeypatch.setattr(relay, "_environ", lambda pid: {"TMUX_PANE": "%x", "TMUX": "/tmp/x,1,0"})
    monkeypatch.setattr(relay, "_pane_of", lambda pid: ("/tmp/x", {111: "%5", 222: "%8"}[pid]))
    monkeypatch.setattr(relay, "codex_loaded_thread_ids", lambda pid, *_: loaded)

    def tmux(sock, *args):
        if args[0] == "display-message" and args[-1] == "#{pane_title}":
            if titles[args[3]] is None:
                return subprocess.CompletedProcess(args, 1, "", "no pane")
            return subprocess.CompletedProcess(args, 0, titles[args[3]] + "\n", "")
        if args[0] == "display-message":
            return subprocess.CompletedProcess(args, 0, "0\n", "")  # not in copy mode
        if args[0] == "capture-pane":  # an empty Codex input line, then /clear in it once typed
            typed = any(a[0] == "send-keys" and a[1] == args[2] and "-l" in a for a in sent)
            return subprocess.CompletedProcess(args, 0, "\u203a /clear" if typed else "\u203a ", "")
        sent.append(args)
        return subprocess.CompletedProcess(args, 0, "", "")
    monkeypatch.setattr(relay, "_tmux", tmux)
    monkeypatch.setattr(relay.time, "sleep", lambda s: state["on_wait"] and state["on_wait"]())
    base = {"kind": "codex", "pid": me, "pid_start": relay.pid_start(me), "folder": "/srv/app",
            "shared_process": True, "codex_members": 2}
    return base, titles, loaded, sent, state


def keys(sent):
    return [(a[2], a[-1]) for a in sent if a[0] == "send-keys"]


def test_codex_window_is_the_one_whose_title_names_the_thread(two_codex_windows):
    base, titles, loaded, sent, state = two_codex_windows
    assert relay.do_reset({**base, "session_id": LARK}) == "reset"
    assert keys(sent) == [("%8", "/clear"), ("%8", "Enter")]
    sent.clear()
    titles["%5"] = WREN  # a title not cut short
    assert relay.do_reset({**base, "session_id": WREN}) == "reset"
    assert keys(sent) == [("%5", "/clear"), ("%5", "Enter")]


def test_codex_window_title_must_name_the_thread_itself(two_codex_windows):
    """Reviews 2026-11-13 (Heather): only the thread-id item of the current title counts; unsure sends no keys."""
    base, titles, loaded, sent, state = two_codex_windows
    assert relay.do_reset(base) == "not_found", "no session id"
    assert relay.do_reset({**base, "session_id": "01a1d000-1111-7222-8333-000000000000"}) == "not_found"
    for title in ["iris",  # thread-id not configured
                  "01a1d000-1111-7222-8333-...",  # cut before the last group
                  WREN[:28],  # a prefix not marked as cut short
                  WREN + "f", "x" + WREN, WREN + "...",  # no token boundary
                  f"{WREN} | iris",  # the id in another item than the last
                  f"iris | {cut(LARK)}"]:  # /resume: Wren's old window now shows Lark's thread
        titles["%5"] = title
        assert relay.do_reset({**base, "session_id": WREN}) == "not_found", title
    assert relay.do_reset({**base, "session_id": LARK}) == "not_found", "two windows name Lark's thread: no guess"
    titles["%5"] = None  # tmux could not say
    assert relay.do_reset({**base, "session_id": WREN}) == "not_found"
    assert keys(sent) == []


def test_codex_cut_title_must_fit_one_loaded_thread_only(two_codex_windows):
    base, titles, loaded, sent, state = two_codex_windows
    other = WREN[:29] + "aaaaaaa"  # another thread with the same 29 first characters
    loaded.add(other)
    titles["%8"] = f"iris | {cut(other)}"
    assert relay.do_reset({**base, "session_id": WREN}) == "not_found"
    loaded.discard(other)
    loaded.discard(WREN)  # the server does not list it: a cut title proves nothing
    assert relay.do_reset({**base, "session_id": WREN}) == "not_found"
    assert keys(sent) == []


def test_codex_window_that_switches_thread_gets_no_more_keys(two_codex_windows, monkeypatch):
    base, titles, loaded, sent, state = two_codex_windows
    found = relay._thread_windows

    def switch_after_discovery(*a):
        out = found(*a)
        titles["%5"] = f"iris | {cut(LARK)}"
        return out
    monkeypatch.setattr(relay, "_thread_windows", switch_after_discovery)
    assert relay.do_reset({**base, "session_id": WREN}) == "not_found"
    assert keys(sent) == [], "switched before /clear was typed"
    monkeypatch.setattr(relay, "_thread_windows", found)
    titles["%5"], titles["%8"] = f"iris | {cut(WREN)}", "iris"
    state["on_wait"] = lambda: titles.update({"%5": f"iris | {cut(LARK)}"})
    assert relay.do_reset({**base, "session_id": WREN}) == "not_found"
    assert keys(sent) == [("%5", "/clear")], "switched during the wait: no Enter, no backspaces"


def test_the_only_text_the_relay_types_is_hard_coded():
    src = (relay.__file__ and open(relay.__file__).read())
    assert 'CLEAR = "/clear"' in src
    body = src[src.index("def type_clear"):src.index("def do_reset")]
    assert '"-l", CLEAR' in body and body.count('"-l"') == 1, "send-keys -l only ever with CLEAR"


def test_gone_and_unknown_kinds_never_touch_tmux(monkeypatch):
    calls = []
    monkeypatch.setattr(relay, "_tmux", lambda *a: calls.append(a))
    me = os.getpid()
    assert relay.do_reset({"kind": "claude", "pid": me, "pid_start": "999"}) == "gone"
    assert relay.do_reset({"kind": "other", "pid": me, "pid_start": relay.pid_start(me)}) == "not_found"
    assert relay.do_reset({"kind": "codex", "pid": me, "pid_start": relay.pid_start(me), "folder": "rel"}) == "not_found"
    assert calls == []


def test_a_claude_outside_tmux_is_not_tmux(monkeypatch):
    monkeypatch.setattr(relay, "_environ", lambda pid: {})
    me = os.getpid()
    assert relay.do_reset({"kind": "claude", "pid": me, "pid_start": relay.pid_start(me)}) == "not_tmux"


@pytest.fixture
def pane(tmp_path):
    sock = f"/tmp/claude-1026/tmx-{os.getpid()}"
    prog = tmp_path / "fake.py"
    prog.write_text(FAKE)
    got = tmp_path / "got.txt"
    got.write_text("")
    subprocess.run(["tmux", "-S", sock, "new-session", "-d", "-x", "80", "-y", "10", sys.executable, str(prog),
                    str(got)], check=True, timeout=10)
    pid = int(subprocess.run(["tmux", "-S", sock, "display-message", "-p", "-t", "%0", "#{pane_pid}"],
                             capture_output=True, text=True, timeout=5).stdout.strip())
    time.sleep(0.5)
    yield sock, pid, got
    subprocess.run(["tmux", "-S", sock, "kill-server"], timeout=10)


def _wake(pid):
    return {"type": "reset", "reset_id": "rst_1", "kind": "claude", "pid": pid, "pid_start": relay.pid_start(pid),
            "folder": "/srv/app", "shared_process": False}


@tmux_only
def test_an_empty_input_line_gets_clear_and_enter(pane):
    sock, pid, got = pane
    assert relay.do_reset(_wake(pid)) == "reset"
    time.sleep(0.4)
    assert got.read_text() == "/clear\n"


@tmux_only
def test_text_typed_there_is_never_sent(pane):
    sock, pid, got = pane
    subprocess.run(["tmux", "-S", sock, "send-keys", "-t", "%0", "-l", "half a thought"], timeout=5)
    time.sleep(0.3)
    assert relay.do_reset(_wake(pid)) == "typed"
    time.sleep(0.4)
    screen = subprocess.run(["tmux", "-S", sock, "capture-pane", "-p", "-t", "%0"], capture_output=True, text=True,
                            timeout=5).stdout
    assert got.read_text() == "", "nothing submitted"
    assert "> half a thought" in screen and "/clear" not in screen, "their text stays, ours is gone"
