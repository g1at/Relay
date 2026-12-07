'use strict';

const { durableRule } = require('../skills/durable-rule');

// Parse the actual user message. Tool output, attachments and model-authored
// summaries are never inputs to the grant that changes a confirmed memory.
const remember = /^(?:(?:(?:请你?|帮我|麻烦你|务必|只)\s*)*(?:记住|记一下|记下)(?:这一点|这条(?:事实|偏好|要求))?|(?:please\s+)?remember\b(?:\s+that\b)?)[\s：:,，]*/i;
const correction = /^(?:(?:请你?|帮我)?(?:更正|纠正|修正)(?:一下)?(?:之前的记忆|这条记忆)?|你(?:之前)?记错了|(?:please\s+)?(?:correction\b|correct (?:the|my) memory\b))[\s：:,，]*/i;
const future = /^(?:从今以后|从今往后|从现在起|以后|今后|后续每次|from now on\b|always\b)[\s，,：:]*/i;
const changeVerb = '改(?:到|为|成)|调整(?:到|为)|变(?:更为|成)|改在';
const change = new RegExp(changeVerb);
const fromTo = new RegExp('^(.+?)(?:以后|今后)?(?:由|从)(.+?)(?:' + changeVerb + ')(.+)$');
const toValue = new RegExp('^(.+?)(?:以后|今后)?(?:' + changeVerb + ')(.+)$');
const skillTarget = /(?:用|运行|调用|执行|更新|修改).{0,60}技能|技能(?:时|中|里|以后|应|都|默认|按|需要|每次)|(?:这个|该|刚才的)技能|\b(?:use|using|run|when|for|update)\b.{0,65}\bskill\b|\bskill should\b/i;
const quotedRequest = /(?:如果我说|假设|假如|例如|比如|举例|举个例子|转述|这段(?:对话|示例)|(?:下面|下列|以下)(?:的内容)?是(?:测试|示例|例句|引文)|(?:他说|她说|原话是)[：:“「"]|\b(?:for example|suppose|hypothetically|quoted example)\b)/i;
const temporary = /(?:这一次|仅这次|这次|本次|这回|仅今天|仅限本轮|(?:仅|只)(?:在|用于?)?(?:当前|这次|这个)对话|for this (?:one|task|chat)|this time only)/i;
const refuse = /(?:不要|别|不用|无需|不必|不需要).{0,6}(?:记住|记下|记忆|保存|记录|存储)|\b(?:do not|don['’]t|never) (?:save|remember|record)\b/i;
const question = /[?？]|(?:吗|么|呢|可否|好不好|行不行|好还是.+好)[。.!！]?$|\b(?:do you remember|should (?:i|we)|would you|what if)\b/i;
const referenced = /(?:附件|上面(?:的|这|说的)|上述|前面(?:说的|的)|刚才说的|那条(?:规则|偏好|情况)|^这个[。！.!]?$|^这些[。！.!]?$|^了吗|\b(?:above|attachment|the previous message)\b)/i;

function clean(text) { return text.trim().replace(/[。.!！]+$/u, '').trim(); }
function canonical(text) {
  return clean(text).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
    .replace(/\s+(?=\p{Script=Han})|(?<=\p{Script=Han})\s+/gu, '').trim();
}
function namedProjectPrefix(text, name) {
  if (!name) return '';
  const project = canonical(name);
  const base = project.replace(/^项目|项目$/g, '') || project;
  for (const prefix of [base + '项目', '项目' + base, base + ' project', 'project ' + base]) {
    if (text.startsWith(prefix) && !/^[a-z0-9_-]$/i.test(text.charAt(prefix.length))) return prefix;
  }
  if (text.startsWith(project) && /^(?:的|['’]s\s|例会|周会|负责人|代号)/i.test(text.slice(project.length))) return project;
  return '';
}
function subjectKey(text, projectName) {
  let key = canonical(text);
  const prefix = namedProjectPrefix(key, projectName);
  if (prefix) key = key.slice(prefix.length);
  return key.replace(/^(?:本项目|当前项目|这个项目|该项目|(?:this|the current) project)/i, '')
    .replace(/^(?:的|['’]s )/, '').trim();
}

function describeMemoryFact(fact, projectName, literalValue = false) {
  if (typeof fact !== 'string' || /[\r\n，,；;！？!?]/.test(fact)) return null;
  const text = clean(fact);
  if (!text || /[。！!]|\.\s+\S/.test(text)) return null;
  // Personal naming slots are distinct: a legal name is not necessarily the
  // name someone wants to be addressed by.
  const readValue = literalValue ? clean : canonical;
  let match = text.match(/^我叫(.+)$/);
  if (match) return { subject: '我的名字', value: readValue(match[1]) };
  match = text.match(/^(?:请)?(?:以后|今后)?(?:都)?(?:叫我|称呼我)(?:为)?(.+)$/);
  if (match) return { subject: '我的称呼', value: readValue(match[1]) };
  match = text.match(/^(.+?)(?:定在|安排在|设为|为|是|在)(.+)$/);
  if (!match) match = text.match(/^(.+?)\s+(?:is(?:\s+on)?|are|takes place on|meets on)\s+(.+)$/i);
  if (!match) match = text.match(/^(.+?)\s*[:：]\s*(.+)$/);
  if (!match) return null;
  if (/[不没]$/.test(match[1]) || /(?:并且|同时|而且|以及|另外|\band\b)/i.test(match[1])) return null;
  const subject = subjectKey(match[1], projectName), value = readValue(match[2]);
  return subject && value ? { subject, value } : null;
}

function newFact(subject, value, previousValue, english = false) {
  const label = clean(subject).replace(/^(?:请)?(?:把|将)/, '').trim();
  const next = clean(value);
  if (!label || !next || !subjectKey(label)) return null;
  return { fact: label + (english ? ' is ' : '是') + next, subject: subjectKey(label),
    value: canonical(next), ...(previousValue ? { previousValue: canonical(previousValue), previousValueLiteral: clean(previousValue) } : {}) };
}
function changedFact(raw) {
  const text = clean(raw);
  let match = text.match(fromTo) || text.match(/^(.+?)不是(.+?)[，,]\s*(?:而)?是(.+)$/);
  if (match) return newFact(match[1], match[3], match[2]);
  match = text.match(toValue);
  if (match) return newFact(match[1], match[2]);
  match = text.match(/^(.+?)\s+(?:has\s+)?(?:changed|moved)\s+from\s+(.+?)\s+to\s+(.+)$/i);
  if (match) return newFact(match[1], match[3], match[2], true);
  match = text.match(/^(.+?)\s+(?:(?:has\s+)?(?:changed|moved)\s+to|is now(?: on)?)\s+(.+)$/i);
  if (match) return newFact(match[1], match[2], null, true);
  return null;
}

function hasMultipleFacts(text) {
  return /[，,；;\r\n。！？!?]|\.\s+\S|(?:并且|而且|同时|另外|顺便|还有|也要记|以及我)|\b(?:also|as well as)\b/i.test(clean(text))
    || /(?:和|及|并|且|但|还|也|and\s+)(?:我|她|他|该|本|会议|例会|邮箱|电话|地址|生日|年龄|名字|昵称|希望|喜欢|想|住在|my\b|the\b|i\b)|\band\b.{1,36}\b(?:is|are|prefer|live)\b/i.test(text)
    || /我(?:叫|喜欢|住在|的.{1,10}是).{1,60}我(?:叫|住在|喜欢|的.{1,10}是)|\d+岁.{0,3}(?:住在|从事|就读)/.test(text);
}

// Only a separately marked request is outside the scope of a remember command.
// Two bare sentences may both be intended for storage and need clarification.
function scopedClause(input) {
  return input.split(/[。.!！；;，,]\s*(?=(?:(?:另外|然后|顺便|同时)[，,\s]*)?(?:请(?:帮我)?(?:查询|查一下|查查|打开|生成|解释|写|总结|整理)|帮我(?:查|打开|生成|解释|写|总结|整理)|(?:please\s+)(?:look up|find|open|write|summarize)))/i)[0].trim();
}

function skillInstruction(text, clause, context) {
  // A comma separating “when using ...” from the procedure is part of one
  // skill rule; any additional independent clause still needs clarification.
  const procedure = clause.replace(/^([^，,。.!]{1,100}?(?:技能(?:时|的时候)?|\bskill\b))[，,]\s*/i, '$1 ');
  if (hasMultipleFacts(procedure)) return { route: 'clarify' };
  const selected = typeof context.selectedSkill === 'string' ? context.selectedSkill : context.selectedSkill?.name;
  const source = typeof context.skills === 'function' ? context.skills() : context.skills;
  const catalog = Array.isArray(source) ? source : [];
  const lowered = clause.toLowerCase();
  const mentions = catalog.filter(skill => [skill.name, skill.displayName, skill.callName]
    .some(name => name && lowered.includes(name.toLowerCase())));
  const named = mentions.length === 1 ? mentions[0].name : null;
  const target = selected && (mentions.length === 0 || named === selected) ? selected : !selected ? named : null;
  return { route: 'skill', skillName: target || null, rule: durableRule(text) || null };
}

function resolveProjectScope(fact, context, personal) {
  const projectMarker = /项目|\bproject\b/i;
  const marked = projectMarker.test(fact);
  if (!marked && personal) return {};
  if (marked && !context.projectId) return null;
  const projects = typeof context.projects === 'function' ? context.projects() : context.projects;
  const all = Array.isArray(projects) ? projects : [];
  const names = [...all, { id: context.projectId, name: context.projectName }];
  const normalized = canonical(fact);
  const matched = names.filter(p => p?.name && namedProjectPrefix(normalized, p.name));
  if (matched.some(p => p.id !== context.projectId)) return null;
  // “本项目” and unqualified project fields use the active host scope.
  if (marked && !matched.length && !/^(?:本项目|当前项目|这个项目|该项目|项目(?:的|代号|编号|负责人|名称|例会|周会|截止日期|默认|使用|采用)|\b(?:this|the current|the) project\b)/i.test(fact)) return null;
  const owner = names.find(p => p?.id === context.projectId && p.name);
  return owner ? { scopeProjectName:owner.name } : {};
}

function instructionType(fact, context) {
  if (/^(?:我(?:的|叫|喜欢|不喜欢|偏好|习惯|住在)|(?:以后|今后)?(?:称呼我|叫我)|my\b|i\b|call me\b)/i.test(fact)) return 'user';
  if (/^(?:请|回复|回答|优先|先|默认用|always\b|use\b)/i.test(fact)) return 'feedback';
  return context.projectId ? 'project' : 'reference';
}

function parseMemoryInstruction(userText, context = {}) {
  if (typeof userText !== 'string') return null;
  const text = userText.trim();
  if (!text) return null;
  const save = text.match(remember), correct = text.match(correction), ongoing = text.match(future);
  const marker = save || correct || ongoing;
  const directChange = change.test(text) || /(?:changed|moved)\s+(?:from|to)|\bis now\b|不是.+[，,]\s*(?:而)?是/.test(text);
  if (!marker && !directChange) return refuse.test(text) ? { route: 'ordinary' } : null;
  if (text.length > 1000 || /[\x00-\x08`<>]/.test(text) || quotedRequest.test(text) || refuse.test(text)) return { route: 'ordinary' };
  const raw = text.slice(marker?.[0].length || 0);
  const clause = scopedClause(raw);
  if (temporary.test(clause) || question.test(clause)) return { route: 'ordinary' };
  if (/^[“「"‘']/.test(clause)) return { route: 'clarify' };
  const personalEdit = !marker && clause.match(/^(?:(?:请|帮我)\s*)?(?:把|将)?(我的(?:昵称|称呼|名字|偏好语言|默认语言))(?=改为|改成)/);
  if (!marker && !personalEdit && /^(?:请|帮我|麻烦|把|将|please\b|change\b|move\b)/i.test(clause)) return null;
  if (!clause || clause.length > 350 || referenced.test(clause)) return { route: 'clarify' };
  if (ongoing && /^(?:就|也)?都?(?:这样|这么|照这样|按这个)(?:做|办|处理)?[。.!！]?$/.test(clause)) {
    return { route: 'skill', skillName: null, rule: null };
  }
  if (skillTarget.test(clause)) return skillInstruction(text, clause, context);
  const changed = changedFact(personalEdit ? clause.slice(personalEdit[0].indexOf(personalEdit[1])) : clause);
  if (!marker && !changed) return null;
  // The paired old/new form contains one comma. Check the resulting fact and
  // each old value separately so a second instruction cannot ride along.
  if (hasMultipleFacts(changed?.fact || clause) || changed?.previousValue && hasMultipleFacts(changed.previousValue)) return { route: 'clarify' };
  const fact = changed?.fact || clause;
  const descriptor = changed || describeMemoryFact(fact);
  const personal = instructionType(fact, context) === 'user';
  if (context.selectedSkill && !personal && !descriptor && !correct) return skillInstruction(text, clause, context);
  if (ongoing && !changed && !personal && !save) {
    if (!durableRule(text)) return { route: 'ordinary' };
    const workflow = skillInstruction(text, clause, context);
    if (context.selectedSkill || workflow.skillName || !/^(?:回复|回答|称呼我|叫我|(?:请)?用.{1,12}(?:回复|回答)|(?:reply|respond|answer)\b)/i.test(clause)) {
      return workflow;
    }
  }
  if (correct && !descriptor) return { route: 'clarify' };
  const scope = resolveProjectScope(fact, context, personal);
  if (!scope) return { route: 'clarify' };
  const scoped = scope.scopeProjectName ? describeMemoryFact(fact, scope.scopeProjectName) : descriptor;
  return { route: 'memory', operation: correct || changed ? 'correct' : 'remember', fact,
    subject: scoped?.subject || null, value: scoped?.value || null, ...scope,
    ...(changed?.previousValue ? { previousValue: changed.previousValue, previousValueLiteral: changed.previousValueLiteral } : {}), quote: clause,
    type: instructionType(fact, context), scope: context.projectId ? 'project' : 'global', projectId: context.projectId || null };
}
module.exports = { parseMemoryInstruction, describeMemoryFact };
