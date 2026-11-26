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
const card = vm.runInNewContext(`${fn('chatJoinCardHtml')}\nchatJoinCardHtml`, { esc, when: (t) => `at ${t}` });
const msg = (state, extra = {}) => ({
  id: 'm1', author: 'system', created_at: '2026-11-26T10:00:00Z', text: 'An outside agent asks to join',
  join_request: { id: 'jr1', state, label: 'Windows <desk>', model: 'Claude Opus', source_ip: '192.168.1.50', ...extra },
});

test('a pending join request shows who asks and offers Approve and Deny', () => {
  const html = card(msg('pending'));
  assert.match(html, /Windows &lt;desk&gt;/, 'label, escaped');
  assert.match(html, /Claude Opus/);
  assert.match(html, /192\.168\.1\.50/);
  assert.match(html, /data-jreq="jr1" data-act="approve"/);
  assert.match(html, /data-jreq="jr1" data-act="deny"/);
  assert.match(html, /data-jcard="jr1"/);
});

test('a decided join request shows its status and no buttons', () => {
  const html = card(msg('approved'));
  assert.match(html, /Status: approved/);
  assert.doesNotMatch(html, /data-jreq=/);
  assert.doesNotMatch(html, /<button/);
});

test('a join request seen without the owner details still renders', () => {
  const html = card({ ...msg('pending'), join_request: { id: 'jr2', state: 'pending' } });
  assert.match(html, /data-jreq="jr2"/);
  assert.doesNotMatch(html, /undefined|null/);
});

test('a pending join request counts as new; a decided one does not', () => {
  const counts = vm.runInNewContext(`${source.match(/const chatCountsAsNew = .*;/)[0]}\nchatCountsAsNew`);
  assert.equal(counts(msg('pending')), true);
  assert.equal(counts(msg('approved')), false);
  assert.equal(counts({ author: 'system', text: 'x' }), false);
});

test('buttons vanish when the id leaves pending_join_requests', () => {
  assert.match(source, /pending_join_requests \|\| \[\]\)\.includes\(n\.dataset\.jcard\)/);
  assert.match(source, /\/chats\/join-requests\/\$\{encodeURIComponent\(/);
});
