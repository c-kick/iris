import { test } from "node:test";
import assert from "node:assert/strict";
import { enterAction } from "../notify/admin_ui/compose-keys.js";

const key = (k, mods = {}) => ({ key: k, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, ...mods });

test("a phone or tablet keyboard: Enter is a new line, never a send", () => {
  assert.equal(enterAction(key("Enter"), { touch: true }), null);
  assert.equal(enterAction(key("Enter", { shiftKey: true }), { touch: true }), null);
});

test("a hardware keyboard: Enter sends, Shift/Alt+Enter is a new line", () => {
  assert.equal(enterAction(key("Enter"), { touch: false }), "send");
  assert.equal(enterAction(key("Enter", { shiftKey: true }), { touch: false }), null);
  assert.equal(enterAction(key("Enter", { altKey: true }), { touch: false }), null);
});

test("Ctrl/Cmd+Enter sends everywhere", () => {
  for (const touch of [true, false]) {
    assert.equal(enterAction(key("Enter", { ctrlKey: true }), { touch }), "send");
    assert.equal(enterAction(key("Enter", { metaKey: true }), { touch }), "send");
  }
});

test("composing text (IME) and other keys never send", () => {
  assert.equal(enterAction(key("Enter", { isComposing: true }), { touch: false }), null);
  assert.equal(enterAction(key("a"), { touch: false }), null);
});
