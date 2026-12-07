'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validConversationId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
}
function normalizeConversationId(value) { return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : value; }
function conversationFolder(conversationId) {
  if (!validConversationId(conversationId)) throw new Error('需要有效的对话标识才能打开工作目录');
  return UUID.test(conversationId) ? conversationId.toLowerCase()
    : 'conversation-' + crypto.createHash('sha256').update(conversationId).digest('hex').slice(0, 32);
}
function workspaceKey(value) {
  if (!value) return '';
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

module.exports = { UUID, validConversationId, normalizeConversationId, conversationFolder, workspaceKey };
