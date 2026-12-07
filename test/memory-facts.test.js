'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createHash } = require('node:crypto');
const { MemoryStore } = require('../src/main/memory/memory-store');
const { identifyFact } = require('../src/main/memory/memory-facts');
const { parseMemoryInstruction } = require('../src/main/memory/memory-instruction');
const { serializeMemoryFrontmatter } = require('../src/main/memory/memory-schema');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-fact-'));
  t.after(() => fs.rmSync(dir, { force:true, recursive:true }));
  let clock = Date.parse('2025-05-01T10:00:00Z'), run = 0;
  const open = () => new MemoryStore({ dir, now: () => clock });
  let store = open();
  function source(text, at=clock) {
    return {kind:'conversation',conversationId:'example-'+(++run),turnId:'turn-'+run,turnIndex:0,role:'user',quote:text,
      at:new Date(at).toISOString(), revision:createHash('sha256').update(text).digest('hex')};
  }
  function suggest(text, projectId='a', at=clock) {
    return store.proposeLearning({file:'learned-'+(run+1)+'.md',type:'project',name:'模型摘要'+run,description:'会议',body:text,sources:[source(text,at)]},
      {context:{projectId,projectName:projectId.toUpperCase()}});
  }
  function direct(text, projectId='a') {
    const grant=parseMemoryInstruction(text,{projectId,projectName:projectId.toUpperCase()});
    return store.applyExplicitFact(grant,{conversationId:'explicit',runId:'request-'+(++run),turnIndex:0,userText:text,at:clock});
  }
  return {get store(){return store;},dir,suggest,source,direct, next(){return ++clock;},get now(){return clock;},restart(){store=open();}};
}

test('one scoped candidate across ten chats retains its revision and independent evidence through approval', t=>{
  const f=fixture(t), first=f.suggest('本项目例会是周四。');
  for(let i=1;i<10;i++) assert.equal(f.suggest(i%2?'本项目的例会定在星期四。':'例会在周四。').file,first.file);
  const list=f.store.list();
  assert.equal(list.length,1); assert.equal(list[0].revision,first.revision);
  assert.equal(list[0].evidenceCount,10); assert.equal(f.store.read(first.file).meta.sources.length,10);
  const approved=f.store.setStatus(first.file,'active');
  f.next(); f.restart();
  const repeat=f.suggest('本项目例会是周四。');
  assert.equal(repeat.revision,approved.revision); assert.equal(repeat.meta.status,'active');
  const fromModel=f.store.write('different-name.md','例会在星期四。',{actor:'model',memoryType:'project',context:{projectId:'a',sourceRef:'conversation:m/run:1'}});
  assert.equal(fromModel.file,first.file); assert.equal(fromModel.deduplicated,true);
  assert.equal(f.store.read(first.file).evidenceCount,12);
  f.store.undo(approved.file,approved.undoId,{expectedRevision:approved.revision});
  assert.equal(f.store.read(first.file).revision,first.revision);
  assert.equal(f.store.read(first.file).evidenceCount,12);
});

test('ignores persist across sources and restart, undo and explicit instructions can override them',t=>{
  const f=fixture(t), a=f.suggest('例会是周四。'), dismissed=f.store.setStatus(a.file,'expired');
  f.restart();f.next();
  assert.equal(f.suggest('本项目例会在星期四。').suppressed,'ignored');
  assert.equal(f.suggest('本项目例会在星期四。','b').meta.status,'draft');
  f.store.undo(a.file,dismissed.undoId);
  assert.equal(f.suggest('例会定在星期四。').file,a.file);
  f.store.setStatus(a.file,'expired');f.store.archive(a.file);f.restart();
  assert.equal(f.suggest('本项目例会在星期四。').suppressed,'ignored');
  const instruction=f.direct('记住，本项目例会是周四。');
  assert.equal(f.store.read(instruction.file,{actor:'model',context:{projectId:'a'}}).meta.status,'active');
});

test('old evidence cannot reopen a correction; later conflicting evidence is one linked review; undo remains valid',t=>{
  const f=fixture(t);
  const before=f.direct('记住，本项目例会是周四。'), beforeTime=f.now;
  f.next();const corrected=f.direct('更正，本项目例会从周四改到周五。');
  assert.equal(f.suggest('例会是周四。','a',beforeTime).suppressed,'stale');
  f.next();
  assert.equal(f.suggest('例会定在星期五。').file,before.file);
  const saturday=f.suggest('本项目例会是周六。');
  assert.deepEqual(saturday.meta.replaces,[{file:before.file,revision:corrected.revision}]);
  assert.equal(f.suggest('例会定在星期六。').file,saturday.file);
  f.store.undo(before.file,corrected.undoId,{expectedRevision:corrected.revision});
  assert.equal(f.store.read(before.file).revision,before.revision);
  assert.equal(f.store.read(saturday.file).meta.status,'superseded');
  assert.equal(f.suggest('本项目例会是周五。','a',beforeTime).suppressed,'stale');
});

test('approving a new value retires only other drafts with that exact base; undo restores the group',t=>{
  const f=fixture(t), base=f.direct('记住，本项目例会是周四。');
  f.next();const friday=f.suggest('例会在周五。'), monday=f.suggest('例会是周一。'), other=f.suggest('例会在周一。','b');
  const adopted=f.store.setStatus(friday.file,'active');
  assert.equal(f.store.read(base.file).meta.status,'superseded');
  assert.equal(f.store.read(monday.file).meta.status,'superseded');
  assert.equal(f.store.read(other.file).meta.status,'draft');
  f.store.undo(friday.file,adopted.undoId);
  assert.equal(f.store.read(base.file).revision,base.revision);
  assert.equal(f.store.read(monday.file).revision,monday.revision);
});

test('compacting old drafts is bounded and idempotent, while exact text matching preserves distinctions',t=>{
  const f=fixture(t), bodies=['例会是周四。','本项目例会定在星期四。','例会在周四。','例会在每月第一个周四。'];
  for (let i=0;i<bodies.length;i++) {
    const body=bodies[i],meta={scope:'project',projectId:'a',type:'project',name:'例会',status:'draft',confidence:'inferred',sources:[f.source(body)]};
    fs.writeFileSync(path.join(f.dir,'legacy-'+i+'.md'),serializeMemoryFrontmatter(meta)+'\n'+body);
  }
  assert.deepEqual(f.store.compactDuplicateDrafts({limit:1}),{changed:1,remaining:true});
  assert.deepEqual(f.store.compactDuplicateDrafts({limit:1}),{changed:1,remaining:false});
  assert.deepEqual(f.store.compactDuplicateDrafts(),{changed:0,remaining:false});
  assert.deepEqual(f.store.list().map(r=>r.meta.sources.length).sort(),[1,3]);
  const key=text=>identifyFact({scope:'project',projectId:'a'},text).key;
  for(const [a,b] of [['Foo是1','foo是1'],['例会是周四','例会不是周四'],['我的分支是Release','我的分支是release'],['压力是2 Pa','压力是2 kPa']]){
    assert.notEqual(key(a),key(b));
  }
  const technical = text => identifyFact({scope:'project', projectId:'a'}, text, 'Foo').key;
  assert.notEqual(technical('FooBar是1'), technical('fooBar是1'));
});

test('whole evidenced user observations can skip inference and assistant quotations cannot grant a match',t=>{
  const f=fixture(t),record=f.suggest('例会是周四。'), text='本项目例会定在星期四。', source=f.source(text);
  assert.deepEqual(f.store.observeKnownFacts([{text,source},{text,source:{...source,role:'assistant'}},{text:'未提及的信息。',source}],
    {context:{projectId:'a'}}),['matched',null,null]);
  assert.equal(f.store.read(record.file).evidenceCount,2);
});

test('complete repeat instructions ignore generated titles; standalone values keep their subjects', t => {
  const f = fixture(t), text = '以后用紫色表格汇总测试结果。';
  const first = f.suggest(text);
  assert.equal(f.suggest(text).file, first.file);
  assert.equal(f.store.observeKnownFact({ text, source: f.source(text) }, { context: { projectId: 'a' } }), 'matched');
  const field = '【图表来源】依提交顺序逐项列出图表来源，若使用公开资料，应提供资料名称。';
  const original = f.suggest(field);
  assert.equal(f.suggest(field).file, original.file);
  function observe(text) { return f.store.observeKnownFact({text, source: f.source(text)}, {context:{projectId:'a'}}); }
  assert.equal(observe(field), 'matched');
  assert.equal(observe(field + '另一个字段必须使用不同单位。'), null);
  assert.equal(observe(field.replace('应提供', '无需提供')), null);
  f.store.setStatus(original.file, 'expired');
  f.store.archive(original.file);
  f.restart();
  assert.equal(observe(field), 'ignored');
  const noon = f.suggest('中午十二点。');
  assert.notEqual(f.suggest('中午十二点。').file, noon.file);
});

test('ignoring a named project fact applies to the same project after an archive and restart', t => {
  const f = fixture(t), text = '北辰项目例会在周四。', context = { projectId: 'workspace-01', projectName: '北辰' };
  const candidate = f.store.proposeLearning({ file: 'orion.md', type: 'project', name: '例会', description: '例会', body: text, sources: [f.source(text)] }, { context });
  f.store.setStatus(candidate.file, 'expired');
  f.store.archive(candidate.file);
  f.restart();
  const plain = '本项目例会在星期四。';
  assert.equal(f.store.observeKnownFact({ text: plain, source: f.source(plain) }, { context: { projectId: context.projectId } }), 'ignored');
  assert.equal(f.store.observeKnownFact({ text: plain, source: f.source(plain) }, { context: { projectId: 'other' } }), null);
});

test('different conditions and measurement units do not propose replacing the active fact', t => {
  const f = fixture(t);
  f.direct('记住，本项目例会是周四。');
  f.direct('记住，本项目压力是2 Pa。');
  f.next();
  for (const text of ['例会在每月第一个周四。', '例会在周四（仅开发版）。', '压力是2 kPa。', '例会不是周四。', '例会在非周四。']) {
    assert.deepEqual(f.suggest(text).meta.replaces, [], text);
  }
});

test('old confirmed copies can be restored, pinned notes stay pinned and different metadata survives', t => {
  const f = fixture(t), body = '例会在周四。';
  const meta = {scope:'project', projectId:'a', type:'project', name:'例会', status:'active', confidence:'user_confirmed'};
  function legacy(file, extra = {}, summary = meta) {
    fs.writeFileSync(path.join(f.dir, file), serializeMemoryFrontmatter({...summary, sources:[f.source(body)]}, extra) + '\n' + body);
  }
  legacy('old.md');
  legacy('pinned.md', {}, { ...meta, core: true });
  legacy('custom.md', { owner: 'team-b' });
  legacy('other.md', {}, { ...meta, projectId: 'b' });
  assert.deepEqual(f.store.compactDuplicateDrafts(), { changed: 1, remaining: false });
  assert.equal(f.store.read('pinned.md').evidenceCount, 2);
  assert.equal(f.store.read('pinned.md').meta.core, true);
  assert.deepEqual(f.store.list().map(item => item.file).sort(), ['custom.md', 'other.md', 'pinned.md']);
  const [archived] = f.store.archived();
  assert.equal(archived.file, 'old.md');
  assert.equal(f.store.restoreArchived(archived.file, archived.archiveId).meta.status, 'active');
});

test('source counts exceed the bounded sample and survive correction and undo; interrupted purge removes every version', t => {
  const f = fixture(t), first = f.direct('记住，A项目例会是周四。');
  for (let n = 0; n < 36; n++) f.suggest('例会在周四。');
  assert.equal(f.store.read(first.file).evidenceCount, 37);
  assert.equal(f.store.read(first.file).meta.sources.length, 32);
  const before = f.now;
  f.next();
  const corrected = f.direct('更正，A项目例会从周四改到周五。');
  assert.equal(f.suggest('本项目例会是周四。', 'a', before).suppressed, 'stale');
  f.next();
  f.suggest('本项目例会是周五。');
  assert.equal(f.store.read(first.file).evidenceCount, 2);
  f.store.undo(first.file, corrected.undoId);
  assert.equal(f.store.read(first.file).evidenceCount, 37);
  const dir = f.store.factEvidence.directory(first.file);
  f.store.factEvidence.forget = () => { throw new Error('simulated I/O failure'); };
  assert.throws(() => f.store.remove(first.file, { permanent: true }), { code: 'MEMORY_PURGE_PENDING' });
  f.restart();
  assert.deepEqual(f.store.list(), []);
  assert.equal(fs.existsSync(dir), false);
});
