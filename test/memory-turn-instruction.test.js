'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { MemoryStore } = require('../src/main/memory/memory-store');
const { evidenceFor } = require('../src/main/memory/memory-learning');
const { explicitSkillInstructionForTurn } = require('../src/main/skills/skill-explicit-instruction');
const { processMemoryTurnInstruction, instructionHint } = require('../src/main/memory/memory-turn-instruction');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-memory-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new MemoryStore({ dir });
  const conversation = { id: 'chat', turns: [] };
  const skills = () => [{ name: 'weekly', displayName: '周报' }];
  function send(user, options = {}) {
    const turnIndex = conversation.turns.length, runId = 'run-' + turnIndex;
    const turn = { user, status: 'complete', assistant: '收到。', runId, ts: new Date().toISOString(), skill: { name: 'weekly' } };
    turn.memoryInstruction = processMemoryTurnInstruction({ turn, conversationId: conversation.id, runId, turnIndex,
      context: { projectId: 'A' }, store, skills, ...options });
    conversation.turns.push(turn);
    return turn;
  }
  return { store, conversation, skills, send };
}

test('one request has one destination, including later background learning with the same selected skill', t => {
  const { conversation, skills, send, store } = fixture(t);
  const memory = send('记住，我的称呼是阿岚。');
  const skill = send('以后使用周报技能时，把未定日期的事项单列。');
  const direct = turn => explicitSkillInstructionForTurn({ conversationId: conversation.id, runId: turn.runId },
    () => ({ ...conversation, turns: conversation.turns.slice(0, conversation.turns.indexOf(turn) + 1) }), skills);
  assert.equal(memory.memoryInstruction.owner, 'memory');
  assert.equal(direct(memory), null);
  assert.equal(skill.memoryInstruction.owner, 'skill');
  assert.equal(direct(skill).skillName, 'weekly');
  const general = send('以后回答先给结论。', { turn: { user: '以后回答先给结论。' } });
  assert.equal(general.memoryInstruction.owner, 'memory');
  const named = send('以后周报按日期排序。', { turn: { user: '以后周报按日期排序。' } });
  assert.equal(named.memoryInstruction.owner, 'skill');
  assert.equal(store.list().length, 2);
  assert.deepEqual(evidenceFor(conversation), []);
});

test('an earlier receipt cannot restore a corrected value on retry, in Plan or in a different project', t => {
  const { send, store } = fixture(t);
  const old = send('记住，本项目例会是周四。').memoryInstruction;
  const next = send('本项目例会以后改到周五。').memoryInstruction;
  assert.equal(next.file, old.file);
  for (const context of [{ projectId: 'A' }, { projectId: 'B' }]) {
    const receipt = send('记住，本项目例会是周四。', { replayed: true, retryReceipt: old, context }).memoryInstruction;
    assert.equal(receipt.undoId, undefined);
    assert.doesNotMatch(instructionHint(receipt, true), /周四/);
  }
  assert.equal(send('本项目例会以后改到周一。', { readOnly: true }).memoryInstruction.owner, 'ordinary');
  assert.equal(store.read(next.file).revision, next.revision);
  store.undo(next.file, next.undoId, { expectedRevision: next.revision });
  assert.equal(store.read(old.file).revision, old.revision);
});
