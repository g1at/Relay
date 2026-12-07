'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CHARS, MAX_TURNS, normalize, withReferences, manifest } = require('../renderer/reference-content');

function source(conversationId, texts) {
  return { conversationId, title: '资料', scope: 'all',
    turns: texts.map((user, index) => ({ index, user, assistant: '' })) };
}

test('citation budgets apply across all sources, accept the exact limits and never truncate', () => {
  const first = source('A', ['x'.repeat(MAX_CHARS - 1)]);
  const second = source('B', ['y']);
  assert.deepEqual(normalize([first, second]), [first, second]);
  second.turns[0].assistant = 'z';
  assert.throws(() => normalize([first, second]), /12 万字符/);
  const many = source('C', Array(MAX_TURNS).fill('x'));
  assert.deepEqual(normalize([many]), [many]);
  assert.throws(() => normalize([many, second]), /512 轮/);
});

test('references require distinct sources and increasing original round numbers', () => {
  const a = source('A', ['x', 'y']);
  assert.throws(() => normalize([a, a]), /引用对话无效/);
  a.turns.reverse();
  assert.throws(() => normalize([a]), /轮次无效/);
  assert.deepEqual(normalize(undefined), []);
  assert.equal(withReferences('请继续', []), '请继续');
});

test('live references only carry locators and attach independently from the user prompt and legacy quotes', () => {
  const legacy = source('old', ['历史中保存的正文']);
  const key = 'a'.repeat(64);
  const link = { version: 2, conversationId: 'new', title: '会议记录', scope: 'selected',
    turns: [0, 2, 3, 4].map(index => ({ index, key, user: '预览正文', process: '预览日志' })) };
  const [ref] = normalize([link]);
  assert.deepEqual(ref.turns, link.turns.map(({ index, key }) => ({ index, key })));
  const prompt = '按我写的要求处理。';
  assert.equal(withReferences(prompt, [ref]), prompt);
  assert.equal(withReferences(prompt, [ref, legacy]), withReferences(prompt, [legacy]));
  assert.equal(manifest([legacy]), '');
  const description = manifest([ref, legacy], () => 'this-reference');
  assert.match(description, /this-reference/);
  assert.match(description, /会议记录/);
  assert.match(description, /1, 3–5/);
  assert.doesNotMatch(description, /预览|历史中保存的正文|按我写的要求处理/);
  for (const invalid of [{ ...link, version: 3 }, { ...link, conversationId: '../new' },
    { ...link, turns: [{ index: 0, key: '' }] }, { ...link, turns: [{ index: -1, key }] }]) {
    assert.throws(() => normalize([invalid]), /无效/);
  }
});
