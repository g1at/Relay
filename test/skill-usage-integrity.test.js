'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
function scan(projectsRoot, previous = null, memoryDir = null) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../src/main/skills/skill-usage-worker.js'), { workerData: { projectsRoot, previous, memoryDir } });
    worker.once('message', resolve); worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error(`Worker exited ${code}`)); });
  });
}
test('telemetry completeness requires readable roots and parseable complete files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-integrity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missing = await scan(path.join(root, 'missing'));
  assert.equal(missing.complete, false); assert.equal(missing.integrity.directoryErrors, 1);
  assert.equal(JSON.stringify(missing.integrity).includes(root), false);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, '{"type":"user","message":{"content":"hello"}}\n');
  const good = await scan(root); assert.equal(good.complete, true);
  const cached = await scan(root, good.index); assert.equal(cached.complete, true); assert.equal(cached.scannedFiles, 0);
  delete good.index.files['session.jsonl'].complete;
  const legacy = await scan(root, good.index); assert.equal(legacy.complete, true); assert.equal(legacy.scannedFiles, 1);
  fs.appendFileSync(file, '{broken\n');
  const bad = await scan(root, legacy.index); assert.equal(bad.complete, false); assert.equal(bad.integrity.parseErrors, 1);
  const stillBad = await scan(root, bad.index); assert.equal(stillBad.complete, false);
  fs.writeFileSync(file, '{"type":"user","message":');
  const tail = await scan(root); assert.equal(tail.complete, false); assert.equal(tail.integrity.incompleteFiles, 1);
  fs.writeFileSync(file, '{"type":"user","message":{}}');
  assert.equal((await scan(root, tail.index)).complete, true);
});

test('usage scans preserve split UTF-8, cross-record feedback, and byte checkpoints on append', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-usage-chunks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const memoryDir = path.join(root, 'memories');
  const name = '中文技能';
  const timestamp = '2026-11-25T08:30:00Z';
  const assistant = {
    padding: '', timestamp, message: { role: 'assistant', content: [
      { type: 'tool_use', name: 'Skill', input: { skill: name } },
      { type: 'tool_use', name: 'Read', input: { file_path: path.join(memoryDir, '偏好.md') } },
    ] },
  };
  // A single long record with the first byte of the skill name at the
  // end of a read buffer. The unfinished third line is still being written.
  const nameOffset = Buffer.byteLength(JSON.stringify(assistant).split(name)[0]);
  assistant.padding = ' '.repeat(3 * 64 * 1024 - 1 - nameOffset);
  const line = JSON.stringify(assistant);
  const prefix = line + '\r\n\r\n';
  const user = JSON.stringify({ timestamp, message: {
    role: 'user', content: [{ type: 'tool_result', is_error: true }, { type: 'text', text: '不对，请再核对。' }],
  } });
  fs.writeFileSync(file, prefix + user.slice(0, -3));
  const partial = await scan(root, null, memoryDir);
  assert.equal(partial.complete, false);
  assert.equal(partial.integrity.parseErrors, 0);
  assert.equal(partial.index.files['session.jsonl'].offset, Buffer.byteLength(prefix));
  assert.deepEqual(partial.index.files['session.jsonl'].context.activeSkills, [name]);
  assert.deepEqual(partial.index.memories, [{ name: '偏好.md', readCount: 1, lastReadAt: timestamp }]);

  fs.appendFileSync(file, user.slice(-3));
  const complete = await scan(root, partial.index, memoryDir);
  const skill = complete.index.skills[0];
  assert.equal(complete.complete, true, 'final JSON without newline is committed');
  assert.equal(complete.index.files['session.jsonl'].offset, fs.statSync(file).size);
  assert.equal(skill.name, name);
  assert.deepEqual([skill.useCount, skill.correctionCount, skill.toolErrorCount, skill.feedbackOpportunities], [1, 1, 1, 1]);
  assert.deepEqual(complete.index.memories, partial.index.memories);

  const suffix = '\n' + line;
  fs.appendFileSync(file, suffix);
  const appended = await scan(root, complete.index, memoryDir);
  assert.equal(appended.complete, true);
  assert.equal(appended.scannedBytes, Buffer.byteLength(suffix));
  assert.equal(appended.index.skills[0].useCount, 2);
  assert.equal(appended.index.memories[0].readCount, 2);
  const fresh = await scan(root, null, memoryDir);
  assert.deepEqual(appended.index.files, fresh.index.files);

  fs.writeFileSync(file, '\nnull\n{}');
  const truncated = await scan(root, appended.index, memoryDir);
  assert.equal(truncated.complete, true);
  assert.deepEqual(truncated.index.skills, []);
  assert.equal(truncated.index.files['session.jsonl'].offset, fs.statSync(file).size);
});
