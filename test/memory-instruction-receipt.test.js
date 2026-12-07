'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(undo) {
  const element = () => ({
    children: [], append(child) { this.children.push(child); },
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, handler) { this[type] = handler; },
    remove() { this.removed = true; },
  });
  const window = { api: { memory: { undo } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../renderer/memory-instruction-receipt.js'), 'utf8'),
    { window, document: { createElement: element } });
  return window.RelayMemoryReceipts;
}

test('chat displays the fact and scope, routes undo to the original turn, and shows the acknowledgement', async () => {
  const calls = [], ui = fixture(async (...args) => { calls.push(args); return { ok: true }; });
  const receipt = { owner: 'memory', fact: '周四发布', file: 'fact.md', revision: 'rev', projectId: 'p',
    undoId: 'token', undoExpiresAt: new Date(Date.now() + 300000).toISOString(), previousFact: '周五发布' };
  const identity = { conversationId: 'chat', runId: 'run', turnTs: 'start' };
  const row = ui.render(receipt, identity);
  const [label, button] = row.children;
  assert.match(label.textContent, /已更正本项目记忆.*周四发布/);
  assert.equal(button.textContent, '撤销');
  await button.click();
  assert.deepEqual(calls, [['fact.md', 'token', 'rev', identity]]);
  assert.equal(receipt.undone, true);
  assert.equal(label.textContent, '已撤销这次记忆变更');
  assert.equal(button.removed, true);
  assert.equal(ui.render(receipt, identity).children.length, 1);
});

test('old, ambiguous and skill-only turns expose only their applicable controls', () => {
  const ui = fixture(() => assert.fail('unavailable'));
  assert.equal(ui.render({ owner: 'skill', fact: '示例' }), null);
  assert.equal(ui.render({ owner: 'ordinary' }), null);
  assert.equal(ui.render({ owner: 'clarify', message: '要保存哪一条？' }).children[0].textContent, '要保存哪一条？');
  const expired = ui.render({ owner: 'memory', fact: '周四发布', file: 'f', revision: 'r', undoId: 'u',
    undoExpiresAt: '2000-01-01T00:00:00Z' });
  assert.match(expired.children[0].textContent, /全局记忆.*周四发布/);
  assert.equal(expired.children.length, 1);
});
