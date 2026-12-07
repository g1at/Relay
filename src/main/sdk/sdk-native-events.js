'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { copyPackage, SkillDraftError } = require('../skills/skill-draft-service');

const text = (value, max = 1000) => typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, max) : '';
const name = value => text(value, 160);
const finite = value => Number.isFinite(value) && value >= 0 ? value : null;
const diagnosticTypes = new Set(['control_request_progress', 'hook_started', 'hook_progress', 'hook_response', 'plugin_install', 'worker_shutting_down', 'commands_changed']);
function nativeWorkingDirectory(input = {}) {
  if (input.agent_id) return null;
  const candidate = ['SessionStart','CwdChanged'].includes(input.hook_event_name) ? input.new_cwd || input.cwd
    : input.hook_event_name === 'PostToolUse' && input.tool_name === 'EnterWorktree' ? input.tool_response?.worktreePath
    : input.hook_event_name === 'PostToolUse' && input.tool_name === 'ExitWorktree' ? input.tool_response?.originalCwd : null;
  return typeof candidate === 'string' && candidate.length <= 8192 && !/[\x00-\x1f]/.test(candidate)
    && (path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate)) ? candidate : null;
}
function contextSnapshot(value) {
  const categories = Array.isArray(value?.categories) ? value.categories : [];
  return { model: name(value?.model), total_tokens: finite(value?.total_tokens), raw_max_tokens: finite(value?.raw_max_tokens),
    percentage: finite(value?.percentage), sampledAt: new Date().toISOString(),
    categories: categories.slice(0, 32).filter(row => row && ['used', 'free', 'buffer', 'deferred'].includes(row.kind))
      .map(row => ({ name: name(row.name), kind: row.kind, tokens: finite(row.tokens) })) };
}
function sanitizeNativeEvent(event) {
  if (!event || event.type !== 'system' || !/^hook_(started|progress|response)$/.test(event.subtype || '')) return event;
  // Hook stdout may include command input and secrets. Show lifecycle only.
  const { stdout, stderr, output, ...safe } = event;
  return { ...safe, stdout: '', stderr: '', output: '', relay_output_bytes: Buffer.byteLength(String(stdout || '') + String(stderr || '') + String(output || '')) };
}
class NativeEventState {
  constructor(limit = 64) { this.limit = limit; this.records = new Map(); this.revision = 0; this.context = null; this.session = {}; this.failure = null; }
  put(key, value) {
    this.records.delete(key); this.records.set(key, value);
    while (this.records.size > this.limit) this.records.delete(this.records.keys().next().value);
  }
  hook(input = {}) {
    const kind = name(input.hook_event_name);
    const row = { kind, agentId: name(input.agent_id), source: name(input.source), at: new Date().toISOString() };
    if (kind === 'SessionStart') Object.assign(row, { model: name(input.model), cacheExpired: input.prompt_cache_likely_expired === true,
      contextTokens: finite(input.context_tokens), sinceLastResponseSeconds: finite(input.seconds_since_last_response) });
    if (kind === 'StopFailure') { row.error = name(input.error); this.failure = row; }
    if (kind === 'ConfigChange') this.revision++;
    if (kind === 'Elicitation') row.server = name(input.mcp_server_name);
    this.put(`hook:${kind}:${row.agentId}:${row.source}`, row);
    return row;
  }
  observe(event = {}) {
    if (event.type === 'assistant' && !event.parent_tool_use_id && !event.parentToolUseId && !event.agent_id && !event.subagent_type) {
      // Context snapshots are not billed usage; no addition to profile totals.
      if (event.context_usage) this.context = contextSnapshot(event.context_usage);
    }
    if (event.type !== 'system') return;
    if (event.subtype === 'init') this.session = { apiKeySource: name(event.apiKeySource), betas: (Array.isArray(event.betas) ? event.betas : []).map(name).slice(0, 32), outputStyle: name(event.output_style) };
    if (event.subtype === 'thinking_tokens' && !event.parent_tool_use_id && !event.agent_id) this.put('thinking-progress', {kind:'thinking_tokens', estimatedTokens:finite(event.estimated_tokens), delta:finite(event.estimated_tokens_delta), userMessageId:name(event.user_message_uuid), sampledAt:new Date().toISOString()});
    if (event.subtype === 'commands_changed') this.revision++;
    if (diagnosticTypes.has(event.subtype)) this.put(`${event.subtype.replace(/hook_.*/, 'hook')}:${name(event.hook_id || event.request_id || event.name || event.uuid)}`, {
      kind: event.subtype, name: name(event.hook_name || event.name), event: name(event.hook_event), status: name(event.outcome || event.status),
      attempt: finite(event.attempt), delayMs: finite(event.retry_delay_ms), outputBytes: finite(event.relay_output_bytes),
      exitCode: Number.isInteger(event.exit_code) ? event.exit_code : null, reason: name(event.reason), at: new Date().toISOString(),
    });
  }
  snapshot() { return structuredClone({ revision: this.revision, records: [...this.records.values()], session: this.session, context: this.context, failure: this.failure }); }
}
function safeFindings(input) {
  return (Array.isArray(input?.findings) ? input.findings : []).slice(0, 32).flatMap(item => {
    if (!item || typeof item.file !== 'string' || !item.summary || item.file.length > 2048 || /[\x00-\x1f]/.test(item.file)
        || path.posix.isAbsolute(item.file) || path.win32.isAbsolute(item.file) || /^[a-z]:/i.test(item.file)
        || item.file.split(/[\\/]/).some(p => p === '..')) return [];
    return [{ file: item.file.replace(/\\/g, '/'), line: Number.isSafeInteger(item.line) && item.line > 0 ? item.line : null,
      summary: text(item.summary, 2000), shortSummary: text(item.short_summary, 120), scenario: text(item.failure_scenario, 4000),
      category: name(item.category), verdict: ['CONFIRMED', 'PLAUSIBLE'].includes(item.verdict) ? item.verdict : null,
      outcome: ['fixed', 'skipped', 'no_change_needed'].includes(item.outcome) ? item.outcome : null }];
  });
}
const MAX_SKILL_MARKDOWN = 200000;
const skillFrontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?\n)?---[ \t]*(?:\r?\n|$)/;

function proposedSkillMarkdown(proposal, stagedFile, skillName) {
  const header = `---\nname: ${skillName}\ndescription: ${JSON.stringify(proposal.description)}\n`;
  if (proposal.edits === undefined) {
    if (typeof proposal.skillMd !== 'string' || proposal.skillMd.length > MAX_SKILL_MARKDOWN) {
      throw new Error('技能建议的正文无效');
    }
    const match = skillFrontmatter.exec(proposal.skillMd);
    const body = match ? proposal.skillMd.slice(match[0].length) : proposal.skillMd;
    return `${header}---\n\n${body}`;
  }

  if (proposal.kind !== 'improvement' || !Array.isArray(proposal.edits) || !proposal.edits.length || proposal.edits.length > 100) {
    throw new Error('技能增量建议格式无效');
  }
  // The CLI compares edits on LF-normalized text, including on Windows.
  let markdown = fs.readFileSync(stagedFile, 'utf8').replaceAll('\r\n', '\n');
  for (const edit of proposal.edits) {
    if (typeof edit?.old_string !== 'string' || !edit.old_string || typeof edit.new_string !== 'string') {
      throw new Error('技能增量建议的替换内容无效');
    }
    const before = edit.old_string.replaceAll('\r\n', '\n');
    const after = edit.new_string.replaceAll('\r\n', '\n');
    const start = markdown.indexOf(before);
    if (start < 0 || markdown.indexOf(before, start + 1) !== -1) {
      throw new SkillDraftError('SKILL_EDIT_CONFLICT', '技能编辑原文必须唯一匹配，请重新读取当前 SKILL.md 后再建议修改。');
    }
    if (markdown.length - before.length + after.length > MAX_SKILL_MARKDOWN) throw new Error('技能建议超出长度限制');
    markdown = markdown.slice(0, start) + after + markdown.slice(start + before.length);
  }
  // An observable SDK tool input may also carry the materialized SKILL.md.
  if (proposal.skillMd !== undefined && (typeof proposal.skillMd !== 'string' || proposal.skillMd.replaceAll('\r\n', '\n') !== markdown)) {
    throw new SkillDraftError('SKILL_EDIT_CONFLICT', '技能建议正文与当前技能的增量修改不一致，请重新读取后再建议修改。');
  }
  const match = skillFrontmatter.exec(markdown);
  if (!match) return `${header}---\n\n${markdown}`;
  // Keep unrelated metadata such as allowed-tools on an incremental update.
  const metadata = (match[1] || '').replace(/^(?:name|description):[^\n]*\n(?:(?:[ \t][^\n]*)?\n)*/gm, '');
  return `${header}${metadata}---\n${markdown.slice(match[0].length)}`;
}

function stageSkillProposals(input, { service, skillsDir, stagingRoot, sourceRef, onDraft } = {}) {
  if (!service || !Array.isArray(input?.proposals) || !input.proposals.length || input.proposals.length > 3) throw new Error('技能建议格式无效');
  const drafts = [];
  for (const proposal of input.proposals) {
    const skillName = proposal?.kind === 'improvement' ? proposal.target : proposal?.name;
    if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(skillName || '') || !['new', 'improvement'].includes(proposal.kind)
        || typeof proposal.description !== 'string' || !proposal.description || proposal.description.length > 1024) throw new Error('技能建议的名称或内容无效');
    const existing = path.join(skillsDir, skillName);
    if (proposal.kind === 'improvement' && !fs.existsSync(path.join(existing, 'SKILL.md'))) throw new Error('建议修改的技能已不存在');
    if (proposal.kind === 'new' && fs.existsSync(existing)) throw new Error('同名技能已经存在，请改用更新建议');
    const temp = path.join(stagingRoot, crypto.randomUUID());
    try {
      fs.mkdirSync(stagingRoot, { recursive: true });
      let expectedBaseTreeHash = null;
      if (proposal.kind === 'improvement') {
        expectedBaseTreeHash = copyPackage(existing, temp).treeHash;
      } else {
        fs.mkdirSync(temp);
      }
      const stagedFile = path.join(temp, 'SKILL.md');
      fs.writeFileSync(stagedFile, proposedSkillMarkdown(proposal, stagedFile, skillName));
      const draft = service.createDraft({ skillName, stagingDir: temp, expectedBaseTreeHash, sourceRef, note: 'SDK 技能建议，审核后才会发布。' });
      drafts.push(draft); onDraft?.(draft);
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  }
  return drafts;
}
module.exports = { NativeEventState, sanitizeNativeEvent, safeFindings, stageSkillProposals, nativeWorkingDirectory };
