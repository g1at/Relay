'use strict';

const { readSkillLearningContext } = require('./skill-learning-context');

const safeId = /^[\w-]{1,128}$/;
const acceptPrevious = /^(?:(?:好[的啊]?[，, ]*)?(?:以后|今后|后续每次)(?:就|也)?(?:都)?(?:按这个(?:办法|方式)?|照(?:这样|这个)|这么|这样)(?:做|办|处理)?|(?:yes[, ]+)?(?:always do (?:it |that )?this way|do (?:it )?(?:like this|that way) from now on))[。.!！]?$/i;

function explicitSkillInstructionForTurn({ conversationId, runId, turnIndex } = {}, loadTurns, listSkillNames, receipts, senderId) {
  if (typeof conversationId !== 'string' || !safeId.test(conversationId)
      || typeof runId !== 'string' || !safeId.test(runId)) return null;
  const conversation = loadTurns(conversationId, runId, turnIndex);
  const turn = conversation?.turns?.at(-1);
  if (conversation?.id !== conversationId || turn?.runId !== runId) return null;
  const context = readSkillLearningContext(conversation, runId, listSkillNames);
  if (!context) return null;
  if (acceptPrevious.test(context.userText)) {
    const previous = conversation.turns.at(-2);
    const shown = previous?.status === 'complete' && receipts?.last(conversationId, previous.runId, senderId);
    if (!shown || context.skillNames.some(name => name !== shown.skillName)) return null;
    return { conversationId, runId, skillName: shown.skillName, rule: shown.rule, presented: shown };
  }
  if (!context.explicitRule || context.skillNames.length !== 1) return null;
  return { conversationId, runId, skillName: context.skillNames[0], rule: context.explicitRule };
}

module.exports = { explicitSkillInstructionForTurn };
