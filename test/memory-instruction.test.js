'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseMemoryInstruction, describeMemoryFact } = require('../src/main/memory/memory-instruction');

const projects = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
const inA = { projectId: 'a', projects: () => projects };
const inB = { projectId: 'b', projects: () => projects };
const weekly = { name: 'weekly-report', displayName: '周报', callName: 'weekly' };
const skills = () => [weekly, { name: 'minutes', displayName: '会议纪要' }];

test('remember grants exactly the user-supplied statement and excludes a separate task', () => {
  const intent = parseMemoryInstruction('请记住，A 项目的例会是周四。顺便帮我查一下日历。', inA);
  assert.equal(intent.route, 'memory');
  assert.equal(intent.operation, 'remember');
  assert.equal(intent.fact, 'A 项目的例会是周四');
  assert.equal(intent.quote, intent.fact);
  assert.equal(intent.projectId, 'a');
  assert.equal(intent.scope, 'project');
  assert.equal(intent.type, 'project');
  const negative = parseMemoryInstruction('记住，我不喝咖啡。');
  assert.equal(negative.fact, '我不喝咖啡。');
  assert.equal(negative.scope, 'global');
});

test('current project owns a declaration and a correction; other projects and global cannot claim it', () => {
  const old = parseMemoryInstruction('记住，A 项目的例会是周四。', inA);
  assert.equal(old.value, '周四');
  for (const source of ['A 项目例会以后改到周五。','更正，A 项目例会从周四改到周五。','A 项目例会不是周四，是周五。']) {
    const next = parseMemoryInstruction(source, inA);
    assert.equal(next.operation, 'correct');
    assert.equal(next.value, '周五');
    assert.equal(next.subject, old.subject);
    assert.deepEqual(describeMemoryFact(next.fact, next.scopeProjectName), { subject: old.subject, value: '周五' });
    assert.ok(!next.fact.includes('周四'));
    if (source.includes('周四')) assert.equal(next.previousValue, '周四');
    assert.equal(parseMemoryInstruction(source, inB).route, 'clarify');
    assert.equal(parseMemoryInstruction(source, {}).route, 'clarify');
  }
  assert.equal(parseMemoryInstruction('记住，这个项目的例会在周四。', inA).projectId, 'a');
  assert.equal(parseMemoryInstruction('记住，这个项目的例会在周四。').route, 'clarify');
  assert.equal(parseMemoryInstruction('记住，尚未绑定的项目每周开一次会。', inA).route, 'clarify');
  assert.equal(parseMemoryInstruction('记住，B 的例会在周四。', inA).route, 'clarify');
  assert.equal(parseMemoryInstruction('记住，B 的例会在周四。', { projects }).route, 'clarify');
  assert.equal(parseMemoryInstruction('本项目的例会改到周五。', inA).subject, old.subject);
  assert.equal(parseMemoryInstruction('记住，本项目例会在周四。', inA).subject,
    parseMemoryInstruction('A 项目的例会改到周五。', inA).subject);
  assert.notEqual(describeMemoryFact('B 项目的例会在周四', 'A').subject, old.subject);
});

test('grants do not inherit example, assistant, temporary, unclear or multiple statements', () => {
  const rejected = [
    '记住了吗？', '记住这段记录：如果我说「我的昵称是阿岚」', '请记住：这次周报先列结论。',
    '请记住下面这段，见附件', '记住，我叫小林，邮箱是工作邮箱。', '记住，我叫小林。我的例会在周二。',
    '记住：A 项目例会是周四和我喜欢看电影。','remember my name is Jo and my favorite color is green.',
    '记住：我的称呼是阿岚，同时以后用周报技能时先列结论。','不要记住我今天的安排。','更正，上述说法。',
    '记住：以下是测试，我的例会是周三。', '记住，“我叫小林”。','记住我上面说的。',
    '更正，我不喝咖啡，我喝茶。','这次不用记住。','你还记得我的例会是周几吗？'
  ];
  for (const source of rejected) assert.notEqual(parseMemoryInstruction(source, inA)?.route, 'memory', source);
  assert.equal(parseMemoryInstruction({ role:'assistant', text:'记住，我叫小林。' }, inA), null);
});

test('action requests change documents or schedules without claiming a memory correction', () => {
  for (const source of ['帮我把代码改成异步。', '把报告标题改到第二行。', '请把会议改到周五。', '将例会改到周五。']) {
    assert.equal(parseMemoryInstruction(source, inA), null, source);
  }
});

test('a named skill owns its procedure; with the same skill selected a personal statement is still memory', () => {
  const context = { ...inA, selectedSkill: weekly, skills };
  const target = parseMemoryInstruction('以后使用周报技能时，把未定日期的事项单列。', context);
  assert.equal(target.route, 'skill');
  assert.equal(target.skillName, weekly.name);
  assert.ok(target.rule.includes('未定日期'));
  assert.equal(parseMemoryInstruction('以后使用周报技能时按日期排序。', {skills}).skillName, weekly.name);
  assert.equal(parseMemoryInstruction('以后使用会议纪要技能时按日期排序。', context).skillName, null);
  assert.equal(parseMemoryInstruction('记住，我的称呼是阿岚。', context).route, 'memory');
  assert.equal(parseMemoryInstruction('以后都这样做。', context).route, 'skill');
});

test('literal English corrections preserve previous value for matching, never for active recall', () => {
  const original = parseMemoryInstruction('Remember that the weekly meeting is on Thursday.');
  const next = parseMemoryInstruction('The weekly meeting moved from Thursday to Friday.');
  assert.equal(next.subject, original.subject);
  assert.equal(next.previousValue, original.value);
  assert.equal(next.previousValueLiteral, 'Thursday');
  assert.equal(next.value, 'friday');
  assert.ok(!next.fact.includes('Thursday'));
});

test('a request to correct the stored form of address matches the original personal field', () => {
  const first = parseMemoryInstruction('记住，我的称呼是阿岚。');
  const correction = parseMemoryInstruction('请把我的称呼改成阿兰。');
  assert.equal(correction.operation, 'correct');
  assert.equal(correction.subject, first.subject);
  assert.equal(correction.fact, '我的称呼是阿兰');
});

test('a supplied previous value retains the original capitalization', () => {
  const next = parseMemoryInstruction('更正，默认分支从 Release 改为 Beta。', inA);
  assert.equal(next.previousValueLiteral, 'Release');
  assert.equal(next.previousValue, 'release');
  assert.equal(describeMemoryFact('默认分支是 RELEASE。', 'A', true).value, 'RELEASE');
  assert.equal(describeMemoryFact('默认分支是 RELEASE。', 'A').value, 'release');
});

test('ordinary sends bypass catalog access and reading before the grant is bounded', () => {
  const unneeded = () => assert.fail('ordinary messages must not read either catalog');
  assert.equal(parseMemoryInstruction('帮我写周报。', {projects: unneeded, skills: unneeded}), null);
  assert.equal(parseMemoryInstruction('记住，我叫阿岚。', {projects: unneeded, skills: unneeded}).route, 'memory');
});
