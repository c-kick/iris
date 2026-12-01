"""0.31.0: the identifiers kept from hnl-notify become iris; old data, secrets and host paths keep working."""
from __future__ import annotations

import base64
import importlib.machinery
import importlib.util
import json
import secrets
from pathlib import Path

import pytest
from cryptography.exceptions import InvalidTag

from notify.config import NotifyConfig
from notify.db import Database, now_iso
from notify.store import ConfigStore, MasterKey

ROOT = Path(__file__).resolve().parent.parent


def script(name: str):
    loader = importlib.machinery.SourceFileLoader(name.replace("-", "_"), str(ROOT / "scripts" / name))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def legacy_encrypt(key: MasterKey, plaintext: str) -> str:
    """What MasterKey.encrypt wrote before 0.31.0."""
    nonce = secrets.token_bytes(12)
    return base64.b64encode(nonce + key._aead.encrypt(nonce, plaintext.encode(), b"hnl-notify")).decode()


# ------------------------------------------------------------------ stored secrets
def test_new_secrets_use_the_iris_associated_data(tmp_path):
    key = MasterKey(tmp_path / "k")
    token = key.encrypt("s3cret")
    raw = base64.b64decode(token)
    assert key._aead.decrypt(raw[:12], raw[12:], b"iris") == b"s3cret"
    with pytest.raises(InvalidTag):
        key._aead.decrypt(raw[:12], raw[12:], b"hnl-notify")
    assert key.decrypt_checked(token) == ("s3cret", False)


def test_legacy_secrets_still_decrypt_and_a_wrong_key_still_fails(tmp_path):
    key = MasterKey(tmp_path / "k")
    old = legacy_encrypt(key, "s3cret")
    assert key.decrypt(old) == "s3cret" and key.decrypt_checked(old) == ("s3cret", True)
    with pytest.raises(InvalidTag):
        MasterKey(tmp_path / "other").decrypt(old)


def _legacy_config(db: Database, key: MasterKey) -> None:
    """A configuration as 0.30.0 stored it: a pushover app token encrypted with the old associated data."""
    data = NotifyConfig.model_validate({"providers": {"po": {"type": "pushover", "app_token": "a" * 30}}}) \
        .model_dump(mode="json", exclude={"missing_env"})
    data["providers"]["po"]["app_token"] = {"$enc": legacy_encrypt(key, "a" * 30)}
    with db.tx() as c:
        c.execute("INSERT INTO settings(key, value, updated_at) VALUES ('config', ?, ?)", (json.dumps(data), now_iso()))


def test_load_reencrypts_a_legacy_configuration_once(tmp_path):
    db, key = Database(str(tmp_path / "n.sqlite3")), MasterKey(tmp_path / "k")
    _legacy_config(db, key)
    cfg = ConfigStore(db, key).load()
    assert cfg.providers["po"].model_dump()["app_token"] == "a" * 30
    stored = json.loads(db.scalar("SELECT value FROM settings WHERE key='config'"))
    assert key.decrypt_checked(stored["providers"]["po"]["app_token"]["$enc"]) == ("a" * 30, False)
    before = db.scalar("SELECT updated_at FROM settings WHERE key='config'")
    ConfigStore(db, key).load()  # nothing legacy left: not written again
    assert db.scalar("SELECT updated_at FROM settings WHERE key='config'") == before


def test_join_codes_are_reencrypted(tmp_path):
    db, key = Database(str(tmp_path / "n.sqlite3")), MasterKey(tmp_path / "k")
    with db.tx() as c:
        c.execute("INSERT INTO chat_groups(id, host, folder, state, cap) VALUES ('g1', 'h', '/f', 'open', 20)")
        c.execute("INSERT INTO chat_join_codes(group_id, public_id, secret_enc, secret_sha256, created_at)"
                  " VALUES ('g1', 'ch_x', ?, 'sha', ?)", (legacy_encrypt(key, "join-secret"), now_iso()))
    store = ConfigStore(db, key)
    assert store.reencrypt_legacy() == 1 and store.reencrypt_legacy() == 0
    assert key.decrypt_checked(db.scalar("SELECT secret_enc FROM chat_join_codes")) == ("join-secret", False)


# ------------------------------------------------------------------ stored identity
def test_database_migrates_the_system_identity_once(tmp_path):
    path = str(tmp_path / "n.sqlite3")
    db = Database(path)
    rows = [("n1", "hnl-notify", "hnl-notify"), ("n2", "hnl-notify", "hnl-notify/device-check"),
            ("n3", "claude-code", "claude-code:hnl-notify-e2e"), ("n4", "hnl-trader", "hnl-notifyx"),
            ("n5", "hnl-trader", "hnl-notify-bot/x")]
    with db.tx() as c:
        c.execute("DELETE FROM meta WHERE key='system_identity'")  # as a 0.30.0 database
        for nid, client, source in rows:
            c.execute("INSERT INTO notifications(id, client_id, source, title, message, severity, targets_json,"
                      " status, created_at, updated_at) VALUES (?, ?, ?, 't', 'm', 'normal', '[]', 'dispatched', ?, ?)",
                      (nid, client, source, now_iso(), now_iso()))
            c.execute("INSERT INTO events(type, client_id, source, created_at) VALUES ('x', ?, ?, ?)",
                      (client, source, now_iso()))
    db.close()
    db = Database(path)
    want = {"n1": ("iris", "iris"), "n2": ("iris", "iris/device-check"),
            "n3": ("claude-code", "claude-code:hnl-notify-e2e"),  # a sender's own label stays
            "n4": ("hnl-trader", "hnl-notifyx"), "n5": ("hnl-trader", "hnl-notify-bot/x")}
    got = {r["id"]: (r["client_id"], r["source"]) for r in db.query("SELECT id, client_id, source FROM notifications")}
    assert got == want
    assert sorted((r["client_id"], r["source"]) for r in db.query("SELECT client_id, source FROM events")) == \
        sorted(want.values())
    # once: a row written with the old name afterwards (it cannot be, but) is not touched by the next start
    with db.tx() as c:
        c.execute("UPDATE notifications SET source='hnl-notify' WHERE id='n1'")
    db.close()
    assert Database(path).scalar("SELECT source FROM notifications WHERE id='n1'") == "hnl-notify"


def test_no_hnl_notify_left_in_service_code():
    """Only the deliberate legacy spots may still name it: the migration constant and its docstring, the secret fallback and the chat
    filter that neutralises old frame lines in quoted text."""
    allowed = {"notify/config.py": 1, "notify/db.py": 2, "notify/store.py": 1, "notify/chat.py": 4}
    for p in sorted((ROOT / "notify").rglob("*")):
        if p.suffix not in {".py", ".js", ".html", ".css"} or "__pycache__" in p.parts:
            continue
        rel = str(p.relative_to(ROOT))
        assert p.read_text().count("hnl-notify") == allowed.get(rel, 0), rel


# ------------------------------------------------------------------ agent hosts
@pytest.mark.parametrize("name", ["notify-chat", "chat-relay"])
def test_scripts_read_iris_config_and_fall_back_per_file(tmp_path, monkeypatch, name):
    mod = script(name)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("NOTIFY_URL", raising=False)
    old, new = tmp_path / ".config" / "hnl-notify", tmp_path / ".config" / "iris"
    old.mkdir(parents=True)
    (old / "url").write_text("http://old:1\n")
    (old / "chat-token").write_text("tok-old\n")
    assert mod.settings(None, None) == ("http://old:1", "tok-old")
    new.mkdir()
    (new / "chat-token").write_text("tok-new\n")
    assert mod.settings(None, None) == ("http://old:1", "tok-new")  # per file: the url is still only in the old one
    (new / "url").write_text("http://new:1\n")
    assert mod.settings(None, None) == ("http://new:1", "tok-new")


def test_notify_chat_moves_the_old_state_folder(tmp_path, monkeypatch):
    nc = script("notify-chat")
    monkeypatch.setenv("HOME", str(tmp_path))
    old = tmp_path / ".cache" / "hnl-notify-chat"
    old.mkdir(parents=True, mode=0o700)
    (old / "claude-sess.json").write_text('{"member_handle": "h"}')
    d = nc.state_dir()
    assert d == tmp_path / ".cache" / "iris-chat" and not old.exists()
    assert json.loads(nc.state_path("claude", "sess").read_text()) == {"member_handle": "h"}
    assert (d.stat().st_mode & 0o777) == 0o700


def test_notify_wait_moves_its_old_cache_folder(tmp_path, monkeypatch):
    nw = script("notify-wait")
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path))
    import hashlib
    old = tmp_path / "hnl-notify-wait"
    old.mkdir()
    (old / hashlib.sha256(b"conv:secret").hexdigest()[:32]).write_text("rep_1")
    f = nw.state_file("conv:secret")
    assert f.parent == tmp_path / "iris-wait" and not old.exists() and f.read_text() == "rep_1"
