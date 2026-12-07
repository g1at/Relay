'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { scanProjectOutputs } = require('../src/main/storage/project-outputs');

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-project-outputs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'relay'), history = path.join(userDataDir, 'history'), cwd = path.join(root, 'project');
  await Promise.all([fs.mkdir(history, { recursive: true }), fs.mkdir(cwd)]);
  const write = (file, data) => fs.writeFile(file, JSON.stringify(data));
  const file = id => path.join(history, id + '.json');
  const location = id => ({ conversationId: id, managed: false, cwd, outputDir: cwd });
  function turn(id, runId, files) {
    return { runId, ts: runId, deliverables: { version: 1, conversationId: id, runId, turnTs: runId,
      status: 'complete', complete: true, items: files.map(([filename, source = 'write-tool']) => ({ path: filename, size: 1, source })) } };
  }
  return { root, userDataDir, history, cwd, file, write, location, turn };
}

test('project output usage measures only present registered files in the project and shares their ownership', async t => {
  const { root, userDataDir, cwd, file, write, location, turn } = await setup(t);
  const result = path.join(cwd, 'a.txt'), reference = path.join(cwd, 'b.txt'), external = path.join(root, 'outside.txt');
  const managed = path.join(cwd, 'scratch'), missing = path.join(cwd, 'gone');
  await fs.mkdir(managed);
  const processFile = path.join(managed, 'tmp.txt');
  await Promise.all([fs.writeFile(result, '12345'), fs.writeFile(reference, 'abc'), fs.writeFile(external, 'not ours'), fs.writeFile(processFile, 'process')]);
  await write(file('one'), { id: 'one', turns: [turn('one', 'r1', [[result], [reference, 'final-reference'], [missing], [external], [processFile]]),
    { ts: 'old', output: '[ignored](file:///unverified)' }] });
  await write(file('two'), { id: 'two', turns: [turn('two', 'r2', [[result, 'output-delta'], [missing]])] });
  const usage = await scanProjectOutputs({ userDataDir, locations: [location('one'), location('two')], managedRoots: [managed] });
  assert.equal(usage.bytes, 8);
  assert.equal(usage.files, 2);
  assert.equal(usage.legacyTurns, 1);
  assert.equal(usage.missingFiles, 1);
  assert.equal(usage.partial, false);
  assert.deepEqual(usage.entries[0].conversationIds, ['one', 'two']);
  assert.deepEqual(usage.entries[0].sources, ['output-delta', 'write-tool']);
});

test('reads only current manifest parts, verifies per-turn identities, and leaves historical files untouched', async t => {
  const { userDataDir, cwd, file, write, location, turn } = await setup(t);
  const historyFile = file('chat'), parts = historyFile + '.parts', baseline = randomUUID(), blob = randomUUID();
  const first = path.join(cwd, 'first.csv'), second = path.join(cwd, 'second.txt'), obsolete = path.join(cwd, 'obsolete.txt');
  await fs.mkdir(parts);
  await Promise.all([first, second, obsolete].map(p => fs.writeFile(p, '123')));
  await write(path.join(parts, baseline), { id: 'chat', turns: [turn('chat', 'one', [[first]]), turn('chat', 'two', [[obsolete]])] });
  await write(path.join(parts, blob), turn('chat', 'two', [[second]]));
  const manifest = { $relayHistory: 3, record: { id: 'chat' }, base: baseline,
    turns: [{ runId: 'one', ts: 'one', baseIndex: 0 }, { runId: 'two', ts: 'two', blob }] };
  await write(historyFile, manifest);
  const scan = () => scanProjectOutputs({ userDataDir, locations: [location('chat')] });
  const usage = await scan();
  assert.deepEqual(usage.entries.map(e => e.path).sort(), [first, second].sort());
  assert.equal(usage.bytes, 6);
  assert.equal(usage.partial, false);
  manifest.turns[1].ts = 'stale';
  await write(historyFile, manifest);
  assert.equal((await scan()).partial, true);
  assert.equal((await fs.readdir(parts)).length, 2);
});

test('metadata scan never decodes large message bodies or treats nested delivery examples as receipts', async t => {
  const { userDataDir, cwd, file, write, location, turn } = await setup(t);
  const measured = path.join(cwd, 'measured'), quoted = path.join(cwd, 'quoted');
  await Promise.all([fs.writeFile(measured, 'ok'), fs.writeFile(quoted, 'source')]);
  const actual = turn('one', 'r1', [[measured]]);
  const example = turn('one', 'r2', [[quoted]]);
  actual.output = JSON.stringify(example) + '🧭'.repeat(400000);
  await write(file('one'), { id: 'one', turns: [actual, { runId: 'r2', ts: 'r2', toolOutput: example }] });
  const originalParse = JSON.parse;
  t.mock.method(JSON, 'parse', (text, reviver) => {
    assert.ok(text.length < 4096, 'only small record metadata should reach the JS decoder');
    return originalParse(text, reviver);
  });
  const result = await scanProjectOutputs({ userDataDir, locations: [location('one')] });
  assert.equal(result.partial, false);
  assert.equal(result.bytes, 2);
  assert.equal(result.legacyTurns, 1);
});

test('reports partial coverage for detached drives, incomplete or mismatched snapshots, and keeps other results', async t => {
  const { userDataDir, cwd, root, file, write, location, turn } = await setup(t);
  const valid = path.join(cwd, 'report.pdf'), fake = path.join(cwd, 'not-delivered');
  await fs.writeFile(valid, 'ok');
  await fs.writeFile(fake, 'do not count');
  const incomplete = turn('ok', 'current', [[valid]]);
  incomplete.deliverables.complete = false;
  await write(file('ok'), { id: 'ok', turns: [incomplete, turn('foreign', 'bad', [[fake]]), turn('ok', 'dupe', [[fake]]), turn('ok', 'dupe', [])] });
  const offline = path.join(root, 'unmounted');
  const usage = await scanProjectOutputs({ userDataDir, locations: [location('ok'), { ...location('offline'), cwd: offline, outputDir: offline }] });
  assert.equal(usage.bytes, 2);
  assert.equal(usage.partial, true);
  assert.deepEqual(new Set(usage.issues.map(i => i.code)), new Set(['ENOENT','INVALID_DELIVERY_SNAPSHOT','DELIVERY_SNAPSHOT_PARTIAL']));
});

test('skips symbolic files and redirected subdirectories, and counts hardlinked aliases only once', async t => {
  const { root, userDataDir, cwd, file, write, location, turn } = await setup(t);
  const shared = path.join(cwd, 'original'), alias = path.join(cwd, 'hardlink'), redirected = path.join(cwd, 'link'), linkDir = path.join(cwd, 'sub');
  const outside = path.join(root, 'outside'), fromOutside = path.join(outside, 'file');
  await fs.mkdir(outside);
  await fs.writeFile(shared, '123456');
  await fs.writeFile(fromOutside, 'ignored');
  try { await fs.link(shared, alias); await fs.symlink(shared, redirected); await fs.symlink(outside, linkDir, 'dir'); }
  catch (error) { if (['EPERM','ENOTSUP'].includes(error.code)) return t.skip('file links unavailable'); throw error; }
  await write(file('chat'), { id: 'chat', turns: [turn('chat', 'run', [[alias], [shared], [redirected], [path.join(linkDir, 'file')]])] });
  const input = { userDataDir, locations: [location('chat')] };
  assert.equal((await scanProjectOutputs(input)).bytes, 6);
  const stat = await fs.lstat(shared, { bigint: true });
  const usage = await scanProjectOutputs(input, { hardlinks: new Set([String(stat.dev) + ':' + String(stat.ino)]) });
  assert.equal(usage.files, 0);
});

test('a registered user project nested in a managed parent can report receipts outside its own managed subdirectories', async t => {
  const { root, userDataDir, cwd, file, write, location, turn } = await setup(t);
  const nestedScratch = path.join(cwd, 'scratch'), projectFile = path.join(cwd, 'results'), scratchFile = path.join(nestedScratch, 'build');
  await fs.mkdir(nestedScratch);
  await fs.writeFile(projectFile, '123');
  await fs.writeFile(scratchFile, '456');
  await write(file('one'), { id: 'one', turns: [turn('one', 'r1', [[projectFile],[scratchFile]])] });
  const usage = await scanProjectOutputs({ userDataDir, locations: [location('one')], managedRoots: [root, nestedScratch] });
  assert.equal(usage.bytes, 3);
  assert.equal(usage.entries[0].path, projectFile);
});
