// What Enter does in the chat composer. With a hardware keyboard (desktop) Enter sends and Shift+Enter starts a new
// line. On a touch device (no hover, coarse pointer: a phone or tablet keyboard) Enter starts a new line, like in a
// messaging app's multi-line field, and the Send button sends. Ctrl/Cmd+Enter sends everywhere.

export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

/** "send" when this key press should send the message, otherwise null (the textarea handles it: a new line). */
export function enterAction(e, { touch }) {
  if (e.key !== "Enter" || e.isComposing) return null;
  if (e.ctrlKey || e.metaKey) return "send";
  if (touch || e.shiftKey || e.altKey) return null;
  return "send";
}
