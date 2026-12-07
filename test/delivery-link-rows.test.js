'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fileKey } = require('../renderer/delivery-link-rows');
const { parse } = require('../renderer/local-file-links');

test('registered native paths and their workspace-relative, file URL and WSL drive spellings agree', () => {
  const cwd = 'D:/Work/QA', target = 'd:/work/qa/out/报告 #1?.md';
  for (const href of ['out/%E6%8A%A5%E5%91%8A%20%231%3F.md', './tmp/../out/报告%20%231%3F.md',
    'file:///D:/Work/QA/out/报告%20%231%3F.md', '/mnt/d/Work/QA/out/报告%20%231%3F.md',
    'D:%5cWORK%5cQA%5cout%5c报告%20%231%3F.md', '//wsl.localhost/Ubuntu/mnt/d/work/qa/out/报告%20%231%3F.md']) {
    assert.equal(fileKey(parse(href).path, cwd), target, href);
  }
  assert.equal(fileKey('test.md', 'D:/'), 'd:/test.md');
  assert.equal(fileKey('test.md', '/'), '/test.md');
  assert.equal(fileKey('test.md', '//Server/Share'), '//server/share/test.md');
  assert.equal(fileKey('/mnt/d'), 'd:/');
  assert.equal(fileKey('/MNT/d/report.md'), '/MNT/d/report.md');
});

test('WSL distribution names share aliases while Linux path components and workspaces stay distinct', () => {
  const unc = String.raw`\\wsl$\Ubuntu\home\User`, file = '//wsl.localhost/ubuntu/home/User/Report.md';
  for (const value of ['Report.md', '/home/User/Report.md', file, '//WSL$/UBUNTU/home/User/Report.md']) {
    assert.equal(fileKey(value, unc), file);
  }
  for (const value of ['/home/User/report.md', '/home/user/Report.md', '//wsl$/Debian/home/User/Report.md']) {
    assert.notEqual(fileKey(value, unc), file);
  }
  assert.notEqual(fileKey('report.md', 'D:/One'), fileKey('report.md', 'D:/Two'));
  assert.notEqual(fileKey('Report.md', '/work'), fileKey('report.md', '/work'));
});

test('ambiguous, nonlocal and above-root paths never produce a match', () => {
  for (const value of ['/../file', 'D:/../file', '//server/share/../other/file', '//server/../file',
    'D:ambiguous.md', 'https://example.com/Report.md', 'javascript:alert(1)', 'unrooted.md', null, 5, 'bad\0name']) {
    assert.equal(fileKey(value), null, value);
  }
});
