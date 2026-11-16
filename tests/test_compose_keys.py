"""Enter in the chat composer: a new line on touch keyboards, send on hardware keyboards."""
import re
import shutil
import subprocess
from pathlib import Path

import pytest

APP = Path(__file__).resolve().parent.parent / "notify" / "admin_ui" / "app.js"


def test_enter_action_rules():
    node = shutil.which("node")
    if not node:
        pytest.skip("node not installed")
    result = subprocess.run([node, "--test", str(Path(__file__).with_name("compose-keys.test.mjs"))],
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


def test_composer_uses_enter_action_and_touch_query():
    js = APP.read_text()
    assert re.search(r'import \{[^}]*enterAction[^}]*\} from "\./compose-keys\.js"', js)
    i = js.index("ta.onkeydown = (e) => {")
    body = js[i:js.index("};", i)]
    assert "enterAction(e" in body and "matchMedia(TOUCH_QUERY)" in body
    assert 'e.key === "Enter" && !e.shiftKey' not in js  # the old touch-blind rule is gone
