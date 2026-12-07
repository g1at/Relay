'use strict';

const { validConversationId } = require('../projects/workspace-identity');
const { fieldsForTurn, matchRange, normalize: normalizeSearch } = require('../../../renderer/history-search-text');
const { MAX_TURNS } = require('../../../renderer/reference-content');
const Output = require('../../../renderer/assistant-output');
const { validDeliverySnapshot } = require('./history-record');
const { createHash } = require('node:crypto');

const validId = id => validConversationId(id) && id.toLowerCase() !== 'index';
const unavailable = () => new Error('无法读取来源对话。');
const changed = () => new Error('原对话已更新，请重新打开预览并确认引用范围。');
const turnUnavailable = () => new Error('引用的轮次已删除或无法确认，请重新选择。');
const tooManyTurns = () => new Error('每条消息最多引用 512 轮，请缩小引用范围。');
const titleOf = value => typeof value === 'string' && value.trim() ? value : '未命名对话';

function digest(prefix, value) {
  return prefix + createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(1);
}
function stableKey(turn) {
  const identity = [turn?.runId, turn?.ts, turn?.id, turn?.userMessageId];
  return identity.some(Boolean) ? digest('1', identity) : null;
}
// Very old turns occasionally lack a durable identity or share a timestamp.
// Use a fingerprint in those cases instead of following an ambiguous position.
const fingerprint = turn => digest('0', turn);
function uniqueKeys(identities) {
  const keys = identities.map(stableKey), seen = new Set(), duplicates = new Set();
  for (const key of keys) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return keys.map(key => duplicates.has(key) ? null : key);
}

function pagination(input) {
  const offset = input?.offset ?? 0, limit = input?.limit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('分页参数无效。');
  return { offset, limit: Math.min(64, limit) };
}

function visibleTurn(turn, index, kind, key) {
  const fields = fieldsForTurn(turn, kind);
  return { index, key: key || fingerprint(turn),
    user: fields.filter(field => field.side !== 'assistant').map(field => field.text).join('\n\n'),
    assistant: fields.filter(field => field.side === 'assistant').map(field => field.text).join('\n\n') };
}

function dialogueText(turn, kind) {
  return fieldsForTurn(turn, kind).map(field => {
    const label = field.side === 'assistant' ? '助手' : field.messageKey.startsWith('supplement:') ? '用户补充' : '用户';
    return label + '\n' + field.text;
  }).join('\n\n');
}

function processText(turn) {
  const records = [];
  let items = Array.isArray(turn?.activity?.items) ? turn.activity.items.filter(Boolean) : [];
  if (Array.isArray(turn?.output?.messages)) {
    const narration = Output.processItems(turn.output, { includeChildren: true }).filter(item => item.type === 'narration');
    items = Output.mergeActivityItems(items, narration);
  }
  for (const item of items) {
    if (!['tool', 'task', 'narration'].includes(item.type) || item.ambient || item.status === 'superseded') continue;
    // A reference to a turn grants its own records, never the contents of
    // another reference previously opened by a tool during that turn.
    if (typeof item.toolName === 'string' && item.toolName.startsWith('mcp__relay-references__')) continue;
    const lines = [[item.toolName || item.title || '执行过程', item.status].filter(Boolean).join(' · ')];
    if (item.detail) lines.push(item.detail);
    if (item.input != null) {
      const input = item.input.truncated && typeof item.input.preview === 'string'
        ? item.input.preview + '\n（输入已截断）' : JSON.stringify(item.input, null, 2);
      lines.push('输入\n' + input);
    }
    if (item.error) lines.push('错误\n' + item.error);
    if (item.result && item.result !== item.error) lines.push(item.displayText ?? item.result);
    records.push(lines.join('\n'));
  }
  // Older collaboration turns store their public speaker messages in chat.
  for (const entry of Array.isArray(turn?.chat) ? turn.chat : []) {
    if (typeof entry?.text === 'string' && entry.text && !turn.output && !items.some(item => item.result === entry.text)) {
      const text = Output.splitProtocol(entry.text).text;
      if (text) records.push((entry.agent || entry.role || '执行过程') + '\n' + text);
    }
  }
  const error = turn?.error || turn?.activity?.error;
  if (typeof error === 'string' && error) records.push('错误\n' + error);
  return records.join('\n\n');
}

function fileText(turn, kind, conversationId) {
  if (kind === 'create') return (Array.isArray(turn.resultPaths) ? turn.resultPaths : []).filter(p => typeof p === 'string').join('\n');
  const snapshot = turn.deliverables;
  if (!turn.runId || !turn.ts || !validDeliverySnapshot(snapshot, conversationId, turn)) return '';
  const lines = snapshot.items.filter(item => typeof item?.path === 'string').map(item =>
    [item.name, Number.isSafeInteger(item.size) ? item.size + ' B' : null, item.path].filter(Boolean).join(' · '));
  if (!snapshot.complete) lines.push('交付文件清单可能不完整。');
  return lines.join('\n');
}

const sections = ['dialogue', 'process', 'files'];
function sectionText(section, turn, kind, id) {
  if (section === 'dialogue') return dialogueText(turn, kind);
  if (section === 'files') return fileText(turn, kind, id);
  return processText(turn);
}

function createHistoryReferences({ history, projects, assertConversationAvailable, getSearch, cancelSearch }) {
  function available(id) {
    try { assertConversationAvailable(id); return true; }
    catch (error) {
      if (['CONVERSATION_DELETED', 'CONVERSATION_DELETING', 'INVALID_CONVERSATION_ID'].includes(error.code)) return false;
      throw error;
    }
  }
  function assertSource(id) {
    if (!validId(id)) throw unavailable();
    if (!history.hasIndexedConversation(id) || !available(id)) throw new Error('来源已删除。');
  }
  async function list(input, clientId) {
    const { limit, offset } = pagination(input);
    const query = typeof input?.query === 'string' ? input.query.trim() : '';
    if (query.length > 512) throw new Error('关键词过长，请缩短后搜索。');
    projects.initialize();
    const store = projects.getStore();
    const entries = new Map();
    for (const meta of history.readHistoryIndex()) {
      if (!validId(meta?.id) || entries.has(meta.id) || meta.id === input?.excludeId || !available(meta.id)) continue;
      const projectId = store.binding(meta.id);
      entries.set(meta.id, { id: meta.id, title: titleOf(meta.title),
        project: projectId ? store.get(projectId)?.name || '' : '', updatedAt: meta.updatedAt || '' });
    }
    const items = [...entries.values()];
    if (!query) {
      cancelSearch(clientId);
      items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { items: items.slice(offset, offset + limit), hasMore: items.length > offset + limit };
    }
    const needle = normalizeSearch(query);
    const result = await getSearch().search(query, limit, clientId, offset, {
      eligibleIds: [...entries.keys()], projectMatches: items.filter(item => normalizeSearch(item.project).includes(needle)).map(item => item.id),
    });
    if (!result.ok) throw new Error(result.error || '搜索失败，请重试。');
    if (result.canceled) return { items: [], hasMore: false, canceled: true };
    return { items: result.items.filter(item => entries.has(item.id) && history.hasIndexedConversation(item.id) && available(item.id))
      .map(item => entries.get(item.id)), hasMore: !!result.hasMore };
  }

  async function read(id, options) {
    assertSource(id);
    let page;
    try { page = await history.readReferencePage(id, options); }
    catch (error) {
      if (error.code === 'HISTORY_PAGE_CHANGED') throw changed();
      throw unavailable();
    }
    assertSource(id);
    return page;
  }
  async function page(input) {
    const { offset, limit } = pagination(input);
    const result = await read(input?.conversationId, { start: offset, limit, revision: input?.revision, includeIdentities: true });
    const keys = uniqueKeys(result.identities);
    return { title: titleOf(result.title), revision: result.revision, total: result.total,
      turns: result.turns.map((turn, i) => visibleTurn(turn, offset + i, result.kind, keys[offset + i])), hasMore: offset + limit < result.total };
  }
  async function snapshot(input) {
    const { conversationId, scope, indexes, revision } = input || {};
    if (typeof revision !== 'string' || !revision) throw changed();
    if (scope !== 'all' && scope !== 'selected') throw new Error('引用范围无效，请重新选择。');
    let selection;
    if (scope === 'selected') {
      if (!Array.isArray(indexes) || !indexes.length) throw new Error('请选择要引用的轮次。');
      if (indexes.length > MAX_TURNS) throw tooManyTurns();
      if (indexes.some(i => !Number.isSafeInteger(i) || i < 0) || new Set(indexes).size !== indexes.length) throw new Error('引用轮次无效，请重新选择。');
      selection = [...indexes].sort((a, b) => a - b);
    }
    const header = await read(conversationId, { identitiesOnly: true, revision });
    if ((selection?.length ?? header.total) > MAX_TURNS) throw tooManyTurns();
    selection ||= header.identities.map((_, index) => index);
    if (!selection.length) throw new Error('没有可引用的轮次。');
    if (selection.at(-1) >= header.total) throw changed();
    const keys = uniqueKeys(header.identities);
    const turns = selection.map(index => ({ index, key: keys[index] }));
    const legacy = turns.filter(turn => !turn.key);
    for (let offset = 0; offset < legacy.length; offset += 8) {
      const batch = legacy.slice(offset, offset + 8);
      const result = await read(conversationId, { indexes: batch.map(turn => turn.index), revision });
      batch.forEach((turn, i) => { turn.key = fingerprint(result.turns[i]); });
    }
    return { version: 2, conversationId, title: titleOf(header.title), scope, turns };
  }
  async function resolveTurns(reference, anchors, revision) {
    const id = reference.conversationId;
    const header = await read(id, { identitiesOnly: true, revision });
    const keys = uniqueKeys(header.identities);
    const indexes = [], positions = anchors.map(anchor => {
      if (!Number.isSafeInteger(anchor?.index) || anchor.index < 0 || !/^[0-9a-f]{64}$/.test(anchor.key)) throw turnUnavailable();
      const found = keys.indexOf(anchor.key);
      // Only legacy fingerprints require validating the original position
      // against a body. A missing stable ID never opens its replacement.
      if (found < 0 && (!anchor.key.startsWith('0') || anchor.index >= header.total)) return null;
      indexes.push(found < 0 ? anchor.index : found);
      return { slot: indexes.length - 1, legacy: found < 0 };
    });
    const result = indexes.length ? await read(id, { indexes, revision: header.revision }) : { turns: [] };
    const turns = positions.map((position, i) => {
      if (!position) return null;
      const turn = result.turns[position.slot];
      return turn && (position.legacy ? fingerprint(turn) : stableKey(turn)) === anchors[i].key ? turn : null;
    });
    return { turns, kind: result.kind, revision: header.revision };
  }
  async function readRecords(reference, query = {}) {
    const { index, section, offset = 0, limit = 8000, revision } = query;
    if (!Number.isSafeInteger(index) || index < 0 || !sections.includes(section)
        || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new Error('引用读取参数无效。');
    }
    const anchor = reference?.version === 2 && Array.isArray(reference.turns) && reference.turns.find(turn => turn?.index === index);
    if (!anchor) throw new Error('该轮次不在引用范围内。');
    const result = await resolveTurns(reference, [anchor], revision);
    if (!result.turns[0]) throw turnUnavailable();
    const body = sectionText(section, result.turns[0], result.kind, reference.conversationId);
    const text = body.slice(offset, offset + Math.min(limit, 16000));
    const next = offset + text.length;
    return { index, section, text, offset, total: body.length, nextOffset: next < body.length ? next : null, revision: result.revision };
  }

  async function searchRecords(reference, { query, section = 'dialogue', offset = 0, revision } = {}) {
    if (reference?.version !== 2 || !Array.isArray(reference.turns) || typeof query !== 'string' || !query.trim()
        || query.length > 512 || !sections.includes(section) || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('引用搜索参数无效。');
    }
    // Only open a bounded window of selected turn bodies, even on a miss.
    const anchors = reference.turns.slice(offset, offset + 12);
    const result = await resolveTurns(reference, anchors, revision);
    const items = [], unavailableRounds = [];
    result.turns.forEach((turn, i) => {
      const round = anchors[i].index + 1;
      if (!turn) { unavailableRounds.push(round); return; }
      const text = sectionText(section, turn, result.kind, reference.conversationId);
      const match = matchRange(text, query);
      if (!match) return;
      const start = Math.max(0, match.start - 60), end = Math.min(text.length, start + 240);
      items.push({ round, offset: start, snippet: (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '') });
    });
    const next = offset + anchors.length;
    return { section, items, ...(unavailableRounds.length ? { unavailableRounds } : {}),
      nextOffset: next < reference.turns.length ? next : null, revision: result.revision };
  }
  return { list, page, snapshot, readRecords, searchRecords };
}
module.exports = { createHistoryReferences };
