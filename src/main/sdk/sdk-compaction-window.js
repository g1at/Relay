'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

// These [1m] routes can exhaust their window with max_tokens instead of
// the prompt-too-long signal that would start reactive SDK compaction.
const COMPAT_WINDOW = 900000;
const LONG_CONTEXT_ROUTE = /^(?:(?:xiaomi\/)?mimo-|(?:(?:moonshot|moonshotai)\/)?kimi-)[a-z0-9][a-z0-9._-]*\[1m\]$/i;
const baseModel = model => model.trim().toLowerCase().replace(/\[1m\]$/, '');

function hasWindow(settings, modelKey) {
  return settings?.autoCompactWindow != null || Object.entries(settings?.modelSettings || {})
    .some(([key, value]) => baseModel(key) === modelKey && value?.autoCompactWindow != null);
}

function overridesWindow(env = {}) {
  return Boolean(String(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? '').trim())
    || [env.DISABLE_COMPACT, env.DISABLE_AUTO_COMPACT].some(value => /^(?:1|true|yes|on)$/i.test(value));
}

async function routeAutoCompactWindow({ model, settings = {}, env = {}, cwd, settingSources = ['user'] }, sdk) {
  if (typeof model !== 'string' || !LONG_CONTEXT_ROUTE.test(model.trim())) return null;
  const modelKey = baseModel(model);
  if (settings.autoCompactEnabled === false || hasWindow(settings, modelKey) || overridesWindow(env)) return null;
  try {
    // resolveSettings reads the host process's config directory. A session can
    // supply a different one without changing process.env for concurrent jobs.
    const hostConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const customUser = settingSources.includes('user') && env.CLAUDE_CONFIG_DIR
      && path.resolve(env.CLAUDE_CONFIG_DIR) !== path.resolve(hostConfigDir);
    let user = {};
    if (customUser) {
      try {
        const text = await fs.readFile(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8');
        user = JSON.parse(text.replace(/^\uFEFF/, ''));
      } catch (error) {
        if (error.code !== 'ENOENT') return null;
      }
    }
    const { effective } = await sdk.resolveSettings({
      cwd, settingSources: customUser ? settingSources.filter(source => source !== 'user') : settingSources,
    });
    if (!effective || hasWindow(user, modelKey) || hasWindow(effective, modelKey)) return null;
    const enabled = settings.autoCompactEnabled ?? effective.autoCompactEnabled ?? user.autoCompactEnabled;
    if (enabled === false || overridesWindow({ ...user.env, ...effective.env, ...settings.env })) return null;
    return COMPAT_WINDOW;
  } catch {
    // Preserve SDK inheritance if its settings could not be inspected.
    return null;
  }
}

module.exports = { routeAutoCompactWindow };
