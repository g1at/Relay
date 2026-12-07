'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SkillDraftService } = require('../src/main/skills/skill-draft-service');
const { reportGeneratedDrafts, withSkillValidationFeedback } = require('../src/main/skills/skill-draft-feedback');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-skill-summary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new SkillDraftService({ skillsDir: path.join(dir, 'live'), draftsDir: path.join(dir, 'inbox') });
  const live = path.join(service.skillsDir, 'guide'), stage = path.join(dir, 'stage');
  function write(where, body) {
    fs.mkdirSync(where, { recursive: true });
    fs.writeFileSync(path.join(where, 'SKILL.md'), '---\nname: guide\ndescription: 整理资料\n---\n# 流程\n' + body);
  }
  return { live, stage, write, service, create: () => service.createDraft({ skillName: 'guide', stagingDir: stage }) };
}

test('inbox quotes the changed prose and derives it on demand for legacy candidates', t => {
  const { live, stage, write, service, create } = fixture(t);
  write(live, '阅读会议材料。\n- 记录讨论时间。');
  write(stage, '阅读会议材料。\n```text\n显示调试行。\n```\n- **列出负责人和截止日期。**');
  const draft = create();
  assert.equal(draft.behaviorSummary, '列出负责人和截止日期。');
  assert.equal(service.listSummaries()[0].behaviorSummary, draft.behaviorSummary);
  const file = path.join(service.draftRecordsDir, draft.id, 'record.json');
  const record = JSON.parse(fs.readFileSync(file)); delete record.behaviorSummary;
  fs.writeFileSync(file, JSON.stringify(record));
  assert.equal(service.listSummaries()[0].behaviorSummary, '更新 SKILL.md');
  assert.equal(service.reviewCandidates([draft.id])[0].behaviorSummary, draft.behaviorSummary);
});

test('removed instructions, template-only changes and long documents have verifiable summaries', t => {
  const { live, stage, write, create } = fixture(t);
  write(live, '保留说明。\n列出页码。'); write(stage, '保留说明。');
  assert.equal(create().behaviorSummary, '移除要求：列出页码。');
  write(stage, '保留说明。\n列出页码。');
  fs.mkdirSync(path.join(stage, 'assets'));
  fs.writeFileSync(path.join(stage,'assets','template.csv'), 'person,date');
  assert.equal(create().behaviorSummary, '新增 assets/template.csv');
  fs.unlinkSync(path.join(stage,'assets','template.csv'));
  write(stage, '很长的正文。'.repeat(36000));
  assert.equal(create().behaviorSummary, '更新 SKILL.md');
});

test('invalid generation feeds actionable diagnostics back and never prompts for adoption', async t => {
  const { stage, write, service, create } = fixture(t);
  write(stage,'请阅读[模板](references/missing.md)。');
  const draft = create(), events = [];
  assert.deepEqual(reportGeneratedDrafts([draft], (type, data) => events.push([type,data.draft.id])), { ready: 0, repair: 1 });
  assert.deepEqual(events, [['skillDraft.created', draft.id]]);
  assert.match(await withSkillValidationFeedback('任务', service), /BROKEN_REFERENCE.*references\/missing.md/);
  service.reject(draft.id, '不再考虑');
  assert.equal(await withSkillValidationFeedback('任务', service), '任务');
  assert.deepEqual(reportGeneratedDrafts([create()], () => assert.fail('suppressed candidate generated an event')), { ready: 0, repair: 0 });
});

test('generation notifications count distinct publishable skills and preserve candidate updates', () => {
  const ready = { skillName: 'notes', status: 'draft', canPublish: true };
  const events = [];
  const counts = reportGeneratedDrafts([ready, ready, { ...ready, deduplicated: true },
    { ...ready, canPublish: false, readiness: 'stale' }], type => events.push(type));
  assert.deepEqual(counts, {ready: 1, repair: 0});
  assert.deepEqual(events, ['skillDraft.created','skillDraft.created','skillDraft.updated','skillDraft.created']);
});
