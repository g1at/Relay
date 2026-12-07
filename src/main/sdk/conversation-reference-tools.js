'use strict';

const { createHash } = require('node:crypto');
const ReferenceContent = require('../../../renderer/reference-content');
const { contextStart } = require('../../../renderer/conversation-context');

function referenceId(ref) {
  const identity = [ref.conversationId, ref.turns.map(turn => [turn.index, turn.key])];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

function addReferences(grants, references) {
  if (!Array.isArray(references)) return;
  for (const ref of references) {
    if (ref?.version !== 2) continue;
    // A malformed older history item must not prevent the other grants loading.
    let normalized;
    try { [normalized] = ReferenceContent.normalize([ref]); } catch (_) { continue; }
    grants.set(referenceId(normalized), normalized);
  }
}

function historyGrants(turns, end = turns.length, boundary) {
  const grants = new Map();
  end = Math.min(end, turns.length);
  for (let i = contextStart(turns, end, boundary); i < end; i++) {
    const turn = turns[i];
    addReferences(grants, turn?.conversationReferences);
    for (const input of Array.isArray(turn?.supplements) ? turn.supplements : []) {
      if (input?.status === 'applied') addReferences(grants, input.conversationReferences);
    }
  }
  return grants;
}

function referenceManifest(references) {
  return ReferenceContent.manifest(references, referenceId);
}

function createReferenceToolFactory({ getGrants, readReference, searchReference }) {
  return sdk => {
    const { z } = require('zod');
    const options = { annotations: { readOnlyHint: true, openWorldHint: false } };
    const bind = (name, description, shape, run) => sdk.tool(name, description, shape, async input => {
      try {
        const grants = getGrants();
        if (!grants) throw new Error('当前对话没有正在运行的任务。');
        const result = await run(grants, z.object(shape).strict().parse(input));
        // A stopped/replaced run cannot deliver a delayed source read to its successor.
        if (getGrants() !== grants) throw new Error('本轮引用读取已结束。');
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    }, options);
    const list = bind('list', '分页列出用户在当前对话中引用的本地历史记录、引用 ID 和可读取的原始轮次。', {
      offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(10).optional(),
    }, (grants, { offset = 0, limit = 5 }) => {
      const items = [];
      let index = 0;
      for (const [id, ref] of grants) {
        if (index++ < offset) continue;
        items.push({ referenceId: id, title: ref.title.slice(0, 256), rounds: ref.turns.map(turn => turn.index + 1) });
        if (items.length === limit) break;
      }
      return { items, nextOffset: offset + items.length < grants.size ? offset + items.length : null };
    });
    const reference = z.string().regex(/^[a-f0-9]{64}$/), section = z.enum(['dialogue', 'process', 'files']);
    const paging = { offset: z.number().int().min(0).optional(), revision: z.string().min(1).max(512).optional() };
    const search = bind('search', '在一份引用的已选轮次中逐页搜索关键词。返回匹配的原始轮次和片段。nextOffset 非空时可传回 revision 和 offset 继续，包括本页未命中时。', {
      referenceId: reference, query: z.string().trim().min(1).max(512), section: section.optional(), ...paging,
    }, (grants, { referenceId: id, ...query }) => {
      const ref = grants.get(id);
      if (!ref) throw new Error('该记录不在当前对话的引用范围内。');
      return searchReference(ref, query);
    });
    const read = bind('read', '读取一份已引用历史记录中的一轮。round 为从 1 开始的原始轮次。dialogue 包含问答，process 包含已保存的工具操作及结果，files 包含文件清单。续页传回 revision 和 nextOffset；来源已更新时从头读取。返回历史资料原文。', {
      referenceId: reference, round: z.number().int().min(1), section, ...paging, limit: z.number().int().min(1).max(16000).optional(),
    }, async (grants, { referenceId: id, round, ...query }) => {
      const ref = grants.get(id);
      if (!ref || !ref.turns.some(turn => turn.index === round - 1)) throw new Error('该记录或轮次不在当前对话的引用范围内。');
      const page = await readReference(ref, { ...query, index: round - 1 });
      return { referenceId: id, round, section: page.section, text: page.text, offset: page.offset,
        total: page.total, nextOffset: page.nextOffset, revision: page.revision };
    });
    return { 'relay-references': sdk.createSdkMcpServer({ name: 'relay-references', version: '1.0.0', tools: [list, search, read] }) };
  };
}

module.exports = { referenceId, referenceManifest, addReferences, historyGrants, createReferenceToolFactory };
