'use strict';

const { parseMemoryInstruction } = require('./memory-instruction');

function processMemoryTurnInstruction({ turn, context, store, conversationId, runId, turnIndex,
  readOnly, replayed, retryReceipt, projects, skills, rawInput }) {
  // A retry can carry the original receipt across run IDs, including its undo
  // deadline. A historical or reconstructed prompt cannot grant a new write.
  if (replayed && retryReceipt) {
    const projectId = context.projectId || null;
    if (retryReceipt.projectId !== projectId) return { owner: 'ordinary', projectId };
    if (!retryReceipt.file) return retryReceipt;
    try {
      if (store.read(retryReceipt.file, { actor: 'model', context }).revision === retryReceipt.revision) return retryReceipt;
    } catch (_) { /* The earlier fact may already have been undone or archived. */ }
    return { owner: 'memory', projectId, message: '此前的记忆变更已处理，当前版本已变化。' };
  }
  const intent = parseMemoryInstruction(turn?.user || rawInput, {
    projectId: context.projectId, projectName: context.projectName, projects, skills, selectedSkill: turn?.skill,
  });
  if (!intent) return null;
  const scope = { projectId: context.projectId || null };
  if (intent.route === 'ordinary') return { owner: 'ordinary', ...scope };
  if (readOnly || !turn?.user || replayed || turn.forkedFromRunId || turn.inputKind === 'resume') {
    return { owner: 'ordinary', ...scope, message: '本轮未写入长期记忆或技能。' };
  }
  if (intent.route === 'skill') return { owner: 'skill', ...scope };
  const clarify = message => ({ owner: 'clarify', ...scope, message });
  if (intent.route === 'clarify') return clarify('请指出要保存或更正的那一条内容，以及适用的项目。');
  try {
    const result = store.applyExplicitFact(intent, { conversationId, runId, turnIndex, at: turn.ts, userText: turn.user });
    const { file, fact, revision, previousFact, undoId, undoExpiresAt } = result;
    return { owner: 'memory', ...scope, operation: intent.operation, file, fact, revision, previousFact, undoId, undoExpiresAt,
      ...(!result.changed && { message: fact ? '当前记忆已是这个值。' : '这条指令已处理。' }) };
  } catch (error) {
    if (['MEMORY_TARGET_AMBIGUOUS', 'MEMORY_TARGET_MISSING', 'MEMORY_CONFLICT', 'MEMORY_SCOPE'].includes(error.code)) {
      return clarify(error.message);
    }
    return clarify('这次记忆写入未能完成，请重试。');
  }
}

function instructionHint(receipt, replayed = false) {
  if (!receipt) return '';
  if (replayed) return '\n[本轮记忆处理结果] 本次为接续执行。请按当前可读取的有效记忆回答，本次不重复写入。';
  const result = receipt.undone ? '用户已撤销本次变更。'
    : receipt.message || (receipt.owner === 'memory' && receipt.fact ? '已生效的事实：' + JSON.stringify(receipt.fact)
      : receipt.owner === 'skill' ? '这是技能流程要求，由宿主的技能入口处理。' : '本轮没有授权持久化。');
  return '\n[本轮记忆处理结果] ' + result + ' 请根据该结果回应；不要另行提议写入技能或记忆。';
}

module.exports = { processMemoryTurnInstruction, instructionHint };
