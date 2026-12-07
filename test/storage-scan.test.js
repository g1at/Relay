'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { scanStorage, isWithinDirectory } = require('../src/main/storage/storage-scan');
const { conversationFolder } = require('../src/main/projects/workspace-identity');

const a = '10000000-0000-4000-8000-000000000001', b = 'old-chat';
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-storage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  function write(name, data) {
    const file = at(name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  }
  const userDataDir = at('user');
  fs.mkdirSync(userDataDir);
  return { at, write, run: (input, options) => scanStorage({ userDataDir, ...input }, options) };
}
function byCategory(report, id) { return report.categories.find(row => row.id === id); }
function consistent(report) {
  for (const key of ['bytes', 'files']) {
    for (const list of [report.locations, report.categories]) assert.equal(list.reduce((sum, row) => sum + row[key], 0), report[key]);
    for (const cat of report.categories) assert.equal(cat.entries.reduce((sum, row) => sum + row[key], 0), cat[key]);
  }
}

test('counts dedicated roots and historical layouts once without walking projects or changed defaults', async t => {
  const f = fixture(t), base = f.at('old-work'), cwd = path.join(base, a);
  const scratchRoot = f.at('user', 'conversation-scratch'), scratchDir = path.join(scratchRoot, a);
  const external = f.at('private-project');
  const appFiles = {
    ['user/history/' + a + '.json']: '123', ['user/history/' + a + '.json.parts/turn']: '1234',
    'user/history/.search-index/part': '1', 'user/history.json.bak-1': '12',
    'user/browser/session/Service Worker/store/data': '123', 'user/browser/profile.json': '12',
    'user/sdk-runtime/tmp/run/temp': '1234', 'user/attachments/a': '1', 'user/reference_images/ref': '12',
    'user/generated_images/picture': '1234567', 'user/task-ledger/runs/one': '123',
    ['user/conversation-scratch/' + a + '/process.log']: '12345',
    ['old-work/' + a + '/outputs/sheet.xlsx']: '123456', ['old-work/' + a + '/old.csv']: '1234',
    'external-memory/entry.md': '1',
  };
  for (const [file, data] of Object.entries(appFiles)) f.write(file, data);
  f.write('private-project/application.js', 'unrelated source');
  f.write('private-project/outputs/input.docx', 'original reference');
  f.write('new-work/unregistered/outputs/foreign', 'foreign');
  const progress = [];
  const result = await f.run({ workspaceRoot: f.at('new-work'), scratchRoot: f.at('other-scratch'),
    locations: [{ conversationId: a, cwd, managed: true, managedRoot: base, scratchDir, scratchRoot, scratchRootReal: scratchRoot },
      { conversationId: b, cwd, managed: false, outputDir: path.join(cwd, 'outputs') },
      { conversationId: 'project', cwd: external, managed: false, outputDir: external }],
    extraRoots: [{ path: f.at('external-memory'), label: '长期记忆', category: 'other' },
      { path: f.at('absent'), label: '运行日志', category: 'other', optional: true }],
  }, { onProgress: value => progress.push(value) });
  assert.equal(result.files, Object.keys(appFiles).length);
  assert.equal(result.bytes, Object.values(appFiles).join('').length);
  assert.equal(result.partial, false);
  assert.equal(result.locations.length, 4);
  assert.equal(progress.at(-1).bytes, result.bytes);
  assert.equal(byCategory(result, 'history').bytes, 10);
  assert.equal(byCategory(result, 'history').entries.find(row => row.conversationId === a).bytes, 7);
  const output = byCategory(result, 'output');
  assert.equal(output.bytes, 13);
  assert.deepEqual(output.entries.find(row => row.path === path.join(cwd, 'outputs')).conversationIds, [a, b]);
  assert.equal(byCategory(result, 'process').entries[0].conversationId, a);
  assert.ok(result.locations.some(row => row.path === cwd));
  assert.equal(fs.existsSync(f.at('other-scratch')), false);
  consistent(result);
});

test('counts current, previous and authenticated migration allocations and refuses redirected roots', async t => {
  const f = fixture(t), folder = conversationFolder(b), token = 'a'.repeat(32);
  const old = f.at('old'), current = f.at('current'), target = f.at('target');
  const sourceDir = path.join(current, folder), targetDir = path.join(target, folder);
  const stagingName = '.relay-migrate-' + folder + '-' + token;
  const stagingDir = path.join(target, stagingName);
  f.write('old/' + folder + '/old.txt', '111');
  f.write('current/' + folder + '/data', '222');
  f.write('target/' + stagingName + '/data', '222');
  const marker = JSON.stringify({ conversationId: b, token, source: sourceDir, target: targetDir });
  f.write('target/' + stagingName + '/.relay-migration-' + token + '.json', marker);
  const record = { conversationId: b, scratchRoot: current, scratchRootReal: current, scratchDir: sourceDir,
    scratchPrevious: [{ root: old, realRoot: old, dir: path.join(old, folder) }],
    scratchMigration: { token, sourceDir, targetDir, stagingDir, root: target, realRoot: target } };
  const result = await f.run({ locations: [record] });
  assert.equal(result.partial, false);
  assert.equal(result.bytes, 9 + Buffer.byteLength(marker));
  assert.equal(byCategory(result, 'process').entries.length, 3);
  assert.equal(fs.existsSync(targetDir), false);
  f.write('target/' + stagingName + '/.relay-migration-' + token + '.json', '{}');
  const bad = await f.run({ locations: [{ ...record, scratchRootReal: old },
    { conversationId: a, managed: true, cwd: f.at('user'), managedRoot: f.at('arbitrary') }] });
  assert.equal(bad.partial, true);
  assert.equal(bad.bytes, 3);
  assert.ok(bad.issues.some(i => i.path === stagingDir));
  consistent(bad);
});

test('hardlinked files are counted once and linked directories are never followed', async t => {
  const f = fixture(t), file = f.write('user/attachments/report', 'hello');
  f.write('outside/private', 'foreign data');
  fs.linkSync(file, f.at('user/alias'));
  fs.symlinkSync(f.at('outside'), f.at('user/linked-project'), process.platform === 'win32' ? 'junction' : 'dir');
  const hardlinks = new Set();
  const result = await f.run({ locations: [{ conversationId: a, managed: true, cwd: f.at('gone', a) }] }, { hardlinks });
  assert.equal(result.files, 1);
  assert.equal(result.bytes, 5);
  assert.equal(result.partial, true);
  assert.equal(hardlinks.size, 1);
  assert.ok(result.issues.some(i => i.code === 'ENOENT' && i.path === f.at('gone', a)));
  assert.equal(isWithinDirectory(f.at('user'), f.at('user-extra', 'report')), false);
  consistent(result);
});

test('retains only dedicated outputs of a surviving fork and excludes a nested user project', async t => {
  const f = fixture(t), cwd = f.at('removed-owner', a), outputDir = path.join(cwd, 'outputs');
  f.write('removed-owner/' + a + '/outputs/art.md', 'aaa');
  f.write('removed-owner/' + a + '/source.md', 'original');
  const nested = path.join(outputDir, 'existing-project');
  f.write('removed-owner/' + a + '/outputs/existing-project/repo.txt', 'original');
  const result = await f.run({ locations: [{ conversationId: b, cwd, managed: false, outputDir,
    browseScope: { cwd, outputDir, realCwd: cwd, realOutput: outputDir } },
    { conversationId: 'external', cwd: nested, outputDir: nested, managed: false }] });
  assert.equal(result.partial, false);
  assert.equal(result.bytes, 3);
  assert.deepEqual(byCategory(result, 'output').entries[0].conversationIds, [b]);
  assert.equal(result.locations.some(row => row.path === cwd), false);
  consistent(result);
});
