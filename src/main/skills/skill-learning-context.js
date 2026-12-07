'use strict';

const { durableRule } = require('./durable-rule');

function readSkillLearningContext(conversation, runId, listInstalledSkills, hasInstalledName) {
  if (!conversation?.id || !runId || conversation.kind === 'create' || conversation.fromScheduled) return null;
  const turns = Array.isArray(conversation.turns) ? conversation.turns : [];
  const index = turns.findIndex(turn => turn?.runId === runId);
  const turn = turns[index];
  if (!turn || turn.status !== 'complete' || turn.error || turn.forkedFromRunId || turn.inputKind === 'resume') return null;
  if (turn.memoryInstruction?.owner && turn.memoryInstruction.owner !== 'skill') return null;
  const userText = typeof turn.user === 'string' ? turn.user.trim() : '';
  let explicitRule = durableRule(userText);
  let installed;
  function skills() { return installed ||= listInstalledSkills(); }
  function used(t) {
    const names = new Set();
    const selected = t?.skill?.name;
    if (selected && (hasInstalledName ? hasInstalledName(selected) : skills().some(item => item.name === selected))) names.add(selected);
    for (const item of t?.activity?.items || []) {
      if (item?.type !== 'tool' || item.toolName !== 'Skill' || item.status !== 'success' || item.parentToolUseId || !item.input?.skill) continue;
      if (names.has(selected) && item.input.skill === (t.skill.callName || selected)) continue;
      const matches = skills().filter(skill => (skill.callName || skill.name) === item.input.skill);
      if (matches.length === 1) names.add(matches[0].name);
    }
    return [...names];
  }
  let skillNames = used(turn);
  if (turn.memoryInstruction?.owner === 'skill') {
    const { parseMemoryInstruction } = require('../memory/memory-instruction');
    const instruction = parseMemoryInstruction(userText, { selectedSkill: turn.skill, skills });
    if (instruction?.skillName && instruction.rule && skills().some(skill => skill.name === instruction.skillName)) {
      skillNames = [instruction.skillName];
      explicitRule = instruction.rule;
    }
  }
  if (explicitRule) {
    const mentioned = skills().filter(skill => [skill.name, skill.displayName, skill.callName].some(name => name && userText.includes(name)));
    if (skillNames.length) {
      const target = turn.skill?.name || (skillNames.length === 1 ? skillNames[0] : null);
      if (target && skillNames.includes(target) && mentioned.every(skill => skill.name === target)) skillNames = [target];
      else explicitRule = null;
    } else if (index > 0 && turns[index-1]?.status === 'complete') {
      const previous = used(turns[index-1]);
      if (previous.length === 1 && (mentioned.length === 1 && mentioned[0].name === previous[0]
          || !mentioned.length && /(?:这个|该|刚才的|上一个)技能/.test(userText))) skillNames = previous;
    }
  }
  // A tool returning an error and another call succeeding does not demonstrate a
  // durable practice. Accept a result as corroboration only with its literal text.
  const output = (turn.activity?.items || []).filter(item => item?.type === 'tool' && item.status === 'success'
      && !['Read', 'Skill', 'Grep', 'Glob', 'ProposeSkills'].includes(item.toolName) && typeof item.result === 'string')
    .slice(-12).map(item => item.result.slice(0, 512)).join('\n');
  return { conversationId: conversation.id, runId, skillNames, explicitRule, userText: userText.slice(0, 4000),
    observedText: output, deliveredText: typeof turn.assistant === 'string' ? turn.assistant.slice(0, 5000) : '' };
}

module.exports = { durableRule, readSkillLearningContext };
