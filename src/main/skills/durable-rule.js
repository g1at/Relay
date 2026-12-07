'use strict';

// Only a complete, self-contained instruction written by the user may authorize
// saving a preference. Conversation transcripts and quoted examples are data.
function durableRule(text) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value || value.length > 220 || /[\r\n?？;；`<>]|https?:\/\/|请问|能否|是否|可不可以|能不能|例如|举例|比如|假如|假设|如果我说|(?:吗|么|可否|好不好|行不行|会怎样)[。.!！]?$|(?:[“「"].*?(?:以后|今后|请记住|from now on|always)[^”」"]*[”」"])/i.test(value)) return null;
  const match = value.match(/^(?:(?:请(?:你)?)?记住(?:这条(?:规则|要求))?[：:，, ]*|(?:从今以后|从今往后|从现在起|今后|以后|往后|后续每次)[，, ]*|(?:from now on[, ]+|please remember to |remember to |always ))(.+)$/i);
  if (!match) return null;
  const rule = match[1].trim().replace(/^(?:以后|今后)[，, ]*/, '').replace(/^(?:请你|请)/, '');
  const tentative = /(?:想试试|试试看|试一试|试试|我想(?:看看|知道|了解)|我(?:自己会|会|打算|准备|可能)|好还是|还是.{1,28}(?:更好|好些|合适|好)[。！.!]?$|\b(?:i (?:will|might|wonder|may)|maybe|let.s try|should (?:i|we)|would it)\b)/i;
  const declineEdit = /(?:别|不要|不用|不必|无需|不需要).{0,8}(?:改|更新|调整|动|写入|存入).{0,6}(?:技能|规则|偏好|记忆)|\b(?:do not|don.t|never) (?:change|edit|update|write) (?:the |this |my )?(?:skill|rule|memory)\b/i;
  if (tentative.test(rule) || declineEdit.test(rule)) return null;
  if (rule.length < 4 || !rule.replace(/[。.!！]+$/, '').trim() || /[。.!！]\s*\S|；|然后再帮我|另外|顺便|这次|这一次|本次|仅今天|这回|下一次就|(?:这样|那样|照旧|如上|同上)(?:做|办|处理)?[。.!！]?$|(?:不要|不用|别|不必|无需|不需要).{0,5}(?:记住|保存|记录|写入|学到)|\b(?:this time|don.t (?:remember|save)|do (?:it|that|this)(?: way)?)\b/i.test(rule)) return null;
  return rule;
}

module.exports = { durableRule };
