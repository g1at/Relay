'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { describeMemoryFact } = require('./memory-instruction');
const { MAX_MEMORY_SOURCES, normalizeMemoryMeta } = require('./memory-schema');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const literal = value => String(value || '').trim().normalize('NFC');
const weekday = value => value.replace(/^(?:星期|礼拜)([一二三四五六天日])$/, (_, day) => '周' + day).replace(/^周天$/, '周日');
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function valueContext(value) {
  if (/(?:仅|除非|如果|只在|每月|第.+?周|从.+?到|除.+?外|[非不没无（(]|\b(?:only|unless|except|if|not|when|never|without|before|after)\b)/i.test(value)) return null;
  const measured = value.match(/^[+-]?\d+(?:\.\d+)?\s*([^\d\s]+)?$/);
  return measured ? ['quantity', measured[1] || ''] : ['literal'];
}

// Keep conditions, units, code casing and negative statements significant.
// An opaque note is only equal to another note with the same title and body.
function identifyFact(meta, body, projectName) {
  if (meta.schemaErrors?.length || !['global', 'project'].includes(meta.scope)) return null;
  const text = literal(body);
  if (!text) return null;
  const sentence = text.replace(/^[-*] /, '').replace(/[。.!！]$/, '').trim();
  // Field specifications often include a conditional clause separated by a
  // comma. Keep the entire literal rule and field name in the equality key.
  const field = sentence.match(/^【([^【】\r\n]{1,48})】\s*(.{2,350})$/u);
  const fieldRule = field && !/[【】\r\n。!?！？；;<>]|(?:上述|如上|前面|那个|同上|此外|另外|同时)/.test(field[2])
    && !/\.\s+\S/.test(field[2]) && /(?:按|填|列|写|须|需|必须|提供|应|使用|格式)/.test(field[2]);
  const scoped = [meta.scope, meta.projectId || '', meta.expiresAt || ''];
  if (fieldRule) return { topic: null, key: digest([...scoped, meta.type, sentence]), statement: sentence, typed: true };
  const simple = sentence.length <= 400 && !/[\r\n!?！？。；;，,<>\x00-\x1f]|^\s*[`#>~]|\.\s+\S/.test(sentence);
  const parsed = simple && describeMemoryFact(sentence, projectName, true);
  // Identifiers differing only in case can refer to different entities. Use
  // exact matching for mixed-case technical subjects instead of guessing.
  if (parsed) {
    let subjectText = sentence.slice(0, sentence.lastIndexOf(parsed.value))
      .replace(/\s+(?:is(?:\s+on)?|are|takes place on|meets on)\s*$/i, '');
    if (projectName && describeMemoryFact(sentence, undefined, true)?.subject !== parsed.subject) {
      const displayName = projectName.replace(/^项目|项目$/g, '');
      const at = subjectText.toLowerCase().indexOf(displayName.toLowerCase());
      if (displayName && at >= 0) subjectText = subjectText.slice(0, at) + subjectText.slice(at + displayName.length);
    }
    subjectText = subjectText.replace(/^(?:(?:this|the current)\s+project|project)\b/i, '').trim();
    const identifiers = subjectText.match(/[a-zA-Z][a-zA-Z0-9_./-]*/g) || [];
    const subject = [...scoped, parsed.subject, identifiers], value = weekday(literal(parsed.value));
    const context = valueContext(value);
    return { topic: context && digest([...subject, context]), key: digest([...subject, value]), statement: sentence };
  }
  // A complete instruction or preference carries its own meaning even if
  // independent extractions choose different titles. Short values still need
  // their title (e.g. "Friday" could be either a deadline or a meeting).
  if (simple && sentence.length >= 8 && /^(?:(?:以后|今后|始终|默认|每次)(?:都)?(?:使用|用|按|先|把|将|以|采用|保留)|(?:我|用户)(?:更)?(?:喜欢|偏好|习惯)|(?:always use|i prefer|the user prefers)\b)/i.test(sentence)) {
    return { topic: null, key: digest([...scoped, meta.type, sentence]), statement: sentence, typed: true };
  }
  return { topic: null, key: digest([...scoped, meta.type, literal(meta.name), text]) };
}

function sourceId(source) {
  return source.kind === 'conversation'
    ? digest(['turn', source.conversationId, source.turnId || source.turnIndex])
    : digest(['memory', process.platform === 'win32' ? source.file.toLowerCase() : source.file, source.revision]);
}

function refId(ref) {
  const match = typeof ref === 'string' && ref.match(/^conversation:([^/]+)\/run:([^/]+)$/);
  return match ? digest(['turn', match[1], match[2]]) : ref ? digest(['ref', ref]) : null;
}

// Auxiliary evidence must not change the Markdown revision used by approvals,
// active replacement links, and undo. Only one bounded set of quoted samples
// is retained. The remaining observations occupy one hash per distinct turn.
class FactEvidence {
  constructor(store) {
    this.store = store;
    this.dir = path.join(store.dir, '.relay-memory-evidence');
  }
  directory(file) {
    return path.join(this.dir, digest(process.platform === 'win32' ? file.toLowerCase() : file));
  }
  read(file, key) {
    const empty = { key, sources: [], ids: [] };
    if (!this.store._checkNode(this.dir, true) || !this.store._checkNode(this.directory(file), true)) return empty;
    const target = path.join(this.directory(file), key + '.json');
    if (!this.store._checkNode(target)) return empty;
    const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (saved.key !== key || !Array.isArray(saved.ids) || !saved.ids.every(isDigest) || !Array.isArray(saved.sources)
      || normalizeMemoryMeta({ sources: saved.sources }).schemaErrors.length) {
      throw Object.assign(new Error('记忆来源记录无效。'), { code: 'MEMORY_SCHEMA' });
    }
    return saved;
  }
  collect(file, fact, meta, sources, refs = [], transferred = []) {
    const originalIds = new Set(meta.sources.map(sourceId));
    if (meta.sourceRef) originalIds.add(refId(meta.sourceRef));
    const extras = sources.filter(s => !originalIds.has(sourceId(s)));
    const extraRefs = [...refs.map(refId), ...transferred].filter(id => id && !originalIds.has(id));
    if (!extras.length && !extraRefs.length) return;
    const record = this.read(file, fact.key), ids = new Set(record.ids);
    const samples = new Set(record.sources.map(sourceId));
    let changed = false;
    for (const source of extras) {
      const id = sourceId(source);
      if (!ids.has(id)) { ids.add(id); changed = true; }
      if (!samples.has(id) && samples.size + meta.sources.length < MAX_MEMORY_SOURCES) {
        record.sources.push(source); samples.add(id); changed = true;
      }
    }
    for (const id of extraRefs) if (!ids.has(id)) { ids.add(id); changed = true; }
    if (!changed) return;
    const directory = this.directory(file);
    fs.mkdirSync(directory, { recursive: true }); this.store._checkNode(directory, true);
    this.store._atomic(path.join(directory, fact.key + '.json'), JSON.stringify({ ...record, ids: [...ids] }));
  }
  forget(file) {
    if (!this.store._checkNode(this.dir, true)) return;
    const dir = this.directory(file);
    if (!this.store._checkNode(dir, true)) return;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json(?:\.\d+\.[a-f0-9-]{36}\.tmp)?$/.test(name)) continue;
      const target = path.join(dir, name);
      if (this.store._checkNode(target)) fs.unlinkSync(target);
    }
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
  view(entry, fact) {
    if (!fact) return entry;
    const extra = this.read(entry.file, fact.key);
    const ids = new Set(entry.meta.sources.map(sourceId));
    if (entry.meta.sourceRef) ids.add(refId(entry.meta.sourceRef));
    if (!extra.ids.length) return ids.size ? { ...entry, evidenceCount: ids.size } : entry;
    const samples = extra.sources.filter(source => !ids.has(sourceId(source)));
    for (const id of extra.ids) ids.add(id);
    return { ...entry, evidenceCount: ids.size, meta: { ...entry.meta,
      sources: [...entry.meta.sources, ...samples].slice(0, MAX_MEMORY_SOURCES) } };
  }
}
module.exports = { identifyFact, FactEvidence };
