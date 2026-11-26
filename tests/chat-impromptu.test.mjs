import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../notify/admin_ui/app.js', import.meta.url), 'utf8');

function fn(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  return source.slice(start, source.indexOf('\n}\n', start) + 2);
}
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ctx = {
  esc, when: (t) => `at ${t}`, chats: { selected: null }, CHAT_WHO: {}, chatPlain: (t) => t,
  chatKey: (g) => JSON.stringify([g.host, g.folder]), chatBellShown: () => false, chatAtShown: () => false,
  chatPresent: () => true, chatAgentCount: () => '2 agents', CHAT_BELL: '', CHAT_ENVELOPE: '', CHAT_AT: '',
};
const titleOf = vm.runInNewContext(`${fn('chatTitleOf')}\nchatTitleOf`, { esc });
ctx.chatTitleOf = titleOf;
const row = vm.runInNewContext(`${fn('chatGroupRow')}\nchatGroupRow`, ctx);
const panelHtml = vm.runInNewContext(`${fn('chatOutsideBodyHtml')}\nchatOutsideBodyHtml`, { esc });

const imp = { host: 'impromptu', folder: 'ab12', title: 'Fix <the> build', impromptu: true, state: 'open', members: [], last_message: null, unread: 0 };
const code = { chat_id: 'ab12', secret: 's3cret', paste: '/join https://x/join/ab12 s3cret', setup: 'claude mcp add iris -- x' };

test('an impromptu list entry shows its title and an impromptu tag, not host and folder', () => {
  const html = row(imp);
  assert.match(html, /Fix &lt;the&gt; build/);
  assert.match(html, /class="outside-tag"[^>]*>impromptu</);
  assert.doesNotMatch(html, /impromptu ·/, 'the reserved host is not shown as the host');
  assert.doesNotMatch(row({ ...imp, impromptu: false, host: 'h', folder: 'f', title: null }), /impromptu</);
});

test('the thread title of an impromptu chat is its title, a folder chat keeps its folder', () => {
  assert.equal(titleOf(imp), 'Fix <the> build');
  assert.equal(titleOf({ folder: 'proj', impromptu: false }), 'proj');
  assert.equal(titleOf({ folder: 'ab12', impromptu: true, title: '' }), 'ab12');
});

test('the panel of an impromptu chat: paste block first, setup line collapsed, no folder-only controls', () => {
  const html = panelHtml(code, true);
  const paste = html.indexOf('aria-label="Paste block"');
  const details = html.indexOf('<details');
  assert.ok(paste > 0 && details > paste, 'paste block comes before the details');
  assert.match(html, /<details>\s*<summary>Optional: MCP setup<\/summary>/);
  assert.ok(html.indexOf('data-copy="setup"') > details, 'setup copy sits inside the details');
  assert.match(html, /data-op="new"/);
  assert.doesNotMatch(html, /data-op="stop"/);
});

test('a folder chat keeps Stop outside joins', () => {
  assert.match(panelHtml(code, false), /data-op="stop"/);
  assert.match(panelHtml(null, false), /data-op="create"/);
});
