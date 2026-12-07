'use strict';

function requiresTopLevelToolDefinitions(baseUrl, modelId) {
  if (typeof modelId !== 'string' || !/^(?:xiaomi\/)?mimo-v2\.6-pro(?:\[1m\])?$/i.test(modelId.trim())) return false;
  try {
    const url = new URL(baseUrl);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname.replace(/\.$/, '') === 'api.llm.mioffice.cn';
  } catch {
    return false;
  }
}

function applyToolDefinitionCompatibility(options) {
  // Match the original provider before the auxiliary router substitutes its local URL.
  if (!requiresTopLevelToolDefinitions(options.env.ANTHROPIC_BASE_URL, options.model || options.env.ANTHROPIC_MODEL)) return;
  // User/project settings can override the child's environment after launch. Pin
  // this single setting in both layers without copying provider credentials to argv.
  options.settings.env = { ...options.settings.env };
  for (const env of [options.env, options.settings.env]) {
    for (const key of Object.keys(env)) {
      if (key !== 'CLAUDE_CODE_INLINE_TOOLS' && key.toUpperCase() === 'CLAUDE_CODE_INLINE_TOOLS') delete env[key];
    }
    env.CLAUDE_CODE_INLINE_TOOLS = '0';
  }
}

module.exports = { requiresTopLevelToolDefinitions, applyToolDefinitionCompatibility };
