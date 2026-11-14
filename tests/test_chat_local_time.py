"""Chat frames and the start-up context state times in the household zone, so agents on a UTC host don't."""

from __future__ import annotations

from notify.chat import frame, history_frame, local_stamp
from tests.test_chat_core import FOLDER, svc  # noqa: F401
from tests.test_chat_optin import pres

MSG = {"id": "msg_1", "author": "claude", "text": "hi"}


def test_local_stamp_converts_to_the_household_zone(monkeypatch):
    monkeypatch.setenv("TZ", "Europe/Amsterdam")
    assert local_stamp("2026-11-14T08:51:09.729008Z") == "2026-11-14T09:51:09+01:00"   # winter: CET
    assert local_stamp("2026-07-01T22:30:00Z") == "2026-07-02T00:30:00+02:00"          # summer: CEST, next day
    monkeypatch.delenv("TZ")
    assert local_stamp("2026-11-14T08:51:09.729008Z") == "2026-11-14T08:51:09+00:00"


def test_local_stamp_leaves_what_is_not_a_time(monkeypatch):
    monkeypatch.setenv("TZ", "Europe/Amsterdam")
    for raw in ("2026", "now", "?", ""):
        assert local_stamp(raw) == raw


def test_frame_headers_show_local_time(monkeypatch):
    monkeypatch.setenv("TZ", "Europe/Amsterdam")
    head = frame(MSG, "claude", "2026-11-14T08:51:09.729008Z").split("\n")[0]
    assert head == "[Iris group chat · msg_1 · 2026-11-14T09:51:09+01:00 · from claude]"
    head = history_frame(MSG, "claude", "2026-11-14T08:51:09Z", "2026-11-14T08:00:00Z", "2026-11-14T09:00:00Z")
    assert head.split("\n")[0] == ("[history · closed session 2026-11-14T09:00:00+01:00–2026-11-14T10:00:00+01:00"
                                   " · msg_1 · 2026-11-14T09:51:09+01:00 · from claude]")


def test_start_up_context_names_the_zone(svc, monkeypatch):
    monkeypatch.setenv("TZ", "Europe/Amsterdam")
    svc.chat.set_folder("host-a", FOLDER, True)
    text = pres(svc, "s1")["context"]
    assert "Europe/Amsterdam" in text and "UTC" in text
    assert "state times in that zone" in text
