'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function learningDirectory(root, record) {
  return record.operation === 'create' ? path.join(root, 'new') : path.join(root, 'skills', record.skillName);
}

function proposalDirectory(root, { conversationId, runId }) {
  const key = createHash('sha256').update(JSON.stringify([conversationId, runId])).digest('hex');
  return path.join(root, 'sdk', key);
}

function observationDirectories(root, context) {
  const names = context.skillNames || [];
  return [proposalDirectory(root, context), ...(names.length
    ? names.filter(name => /^[a-z0-9][a-z0-9._-]*$/i.test(name)).map(name => path.join(root, 'skills', name))
    : [path.join(root, 'new')])];
}

const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[ \t]+/g, ' ').replace(/[。.!！]+$/, '').trim();
function verifiedMarkdown(root, label, manifest) {
  const file = manifest.files.find(item => item.path === 'SKILL.md');
  if (!file || file.size > 128 * 1024) return null;
  const name = path.join(root, label, 'SKILL.md'), stat = fs.lstatSync(name);
  if (!stat.isFile() || stat.size !== file.size) return null;
  const bytes = fs.readFileSync(name);
  return createHash('sha256').update(bytes).digest('hex') === file.sha256 ? bytes.toString('utf8') : null;
}

function prose(raw) {
  const text = raw.trim().replace(/^[-*+]\s+|^\d+[.)]\s+/, '').trim();
  // A one-click decision must describe the whole patch. Code, tables, links,
  // hidden content and multi-step rewrites remain available in maintenance.
  if (text.length < 5 || text.length > 125 || /^[#>|*_=-]|^[\p{P}\s]+$/u.test(text)
      || /[`<>\[\]{}]|https?:\/\/|(?:api[_-]?key|app[_-]?token|password|authorization)\s*[:=]|[。！？!?]\s*\S/i.test(text)) return null;
  return text;
}

function describeLearningChange(directory, record, parseMarkdown) {
  const { changes, base, proposed } = record;
  if (changes.added.length + changes.modified.length !== 1 || changes.removed.length || changes.modeChanged.length
      || ![...changes.added, ...changes.modified].includes('SKILL.md')) return null;
  // The file diff excludes empty directories and their modes.
  if (JSON.stringify(base.directories || []) !== JSON.stringify(proposed.directories || [])) return null;
  try {
    const newText = verifiedMarkdown(directory, 'proposed', proposed);
    if (!newText) return null;
    const after = parseMarkdown(newText);
    let beforeLines = [], afterLines = after.body.split('\n');
    if (base.exists) {
      const oldText = verifiedMarkdown(directory, 'base', base);
      if (oldText == null) return null;
      const before = parseMarkdown(oldText);
      if (before.raw !== after.raw) return null;
      beforeLines = before.body.split('\n');
    } else {
      if (Object.keys(after.fields).some(key => !['name','description'].includes(key))) return null;
      afterLines = afterLines.filter(line => !/^#{1,6} /.test(line.trim()));
    }
    let first = 0, lastOld = beforeLines.length, lastNew = afterLines.length;
    while (first < lastOld && first < lastNew && beforeLines[first] === afterLines[first]) first++;
    while (lastOld > first && lastNew > first && beforeLines[lastOld - 1] === afterLines[lastNew - 1]) { lastOld--; lastNew--; }
    // A textual insertion inside a code example or an HTML comment is not a
    // user-facing instruction. Also reject indented Markdown code.
    const beforeChange = afterLines.slice(0, first).join('\n');
    if ((beforeChange.match(/^\s*(?:`{3,}|~{3,})/gm) || []).length % 2 || beforeChange.lastIndexOf('<!--') > beforeChange.lastIndexOf('-->')) return null;
    if (afterLines.slice(first, lastNew).some(line => /^(?: {4}|\t)/.test(line))) return null;
    const added = afterLines.slice(first,lastNew).filter(line => line.trim());
    const removed = beforeLines.slice(first,lastOld).filter(line => line.trim());
    if (added.length !== 1 || removed.length > 1) return null;
    const step = prose(added[0]), old = removed.length ? prose(removed[0]) : null;
    if (!step || removed.length && !old || old && normalize(old) === normalize(step)) return null;
    const rule = old ? '将“' + old + '”改为“' + step + '”' : step;
    if (rule.length > 165) return null;
    const key = createHash('sha256').update(JSON.stringify([record.skillName, record.operation, normalize(old || ''), normalize(step)])).digest('hex');
    return { rule, key, step };
  } catch (_) { return null; }
}

function supportsStep(context, step) {
  // Match complete clauses: “do not group by owner” must never corroborate
  // “group by owner”. No model-authored explanation is evidence on its own.
  const needle = normalize(step);
  const matches = text => typeof text === 'string' && text.split(/[\n。！？!?；;]|\.\s+/).some(part => {
    const clause = normalize(part.replace(/^\s*[-*+]\s+/, '').trim()).replace(/^(?:请你|请|please\s+)/i, '');
    return clause === needle;
  });
  return matches(context.userText) || matches(context.observedText) && matches(context.deliveredText);
}

function updateLearningEvidence(service, directory, record, context, origin, parseMarkdown) {
  if (!context && !origin?.learning) return false;
  if (context && (!context.conversationId || !context.runId || !Array.isArray(context.skillNames)
      || !(context.skillNames.includes(record.skillName) || record.operation === 'create' && !context.skillNames.length))) return false;
  if (context && record.learning?.step && !supportsStep(context, record.learning.step)) return false;
  const change = describeLearningChange(directory, record, parseMarkdown);
  if (!change) return false;
  const previous = record.learning;
  if (context && !supportsStep(context, change.step)) return false;
  if (!context && origin.learning.key !== change.key) return false;
  const observations = new Map();
  // Union only fully described equivalent decisions. Preserve the producing
  // run for delivery while counting at most one independent task per chat.
  function add(prior) {
    if (prior?.key !== change.key) return;
    for (const pair of prior.contexts) observations.set(pair.conversationId, pair);
  }
  if (context) {
    for (const other of service._learningRecords([learningDirectory(service.learningRoot, record)])) {
      if (other.skillName === record.skillName) add(other.learning);
    }
  }
  add(origin?.learning);
  add(previous);
  if (context) {
    for (const [chat, pair] of observations) if (pair.runId === context.runId && chat !== context.conversationId) return false;
    // Refresh insertion order so the most recent source always remains visible.
    observations.delete(context.conversationId);
    observations.set(context.conversationId, { conversationId: context.conversationId, runId: context.runId });
  }
  const contexts = [...observations.values()].slice(-12);
  if (!contexts.length) return false;
  const learning = { key: change.key, rule: change.rule, step: change.step, contexts, taskCount: contexts.length, eligible: contexts.length >= 2 };
  if (JSON.stringify(previous) === JSON.stringify(learning)) return false;
  record.learning = learning;
  return true;
}
module.exports = { updateLearningEvidence, learningDirectory, proposalDirectory, observationDirectories };
