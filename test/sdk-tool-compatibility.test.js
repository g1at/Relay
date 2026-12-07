'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { _buildOptions } = require('../src/main/sdk/claude-sdk');

const mify = 'https://api.llm.mioffice.cn/anthropic';
const mimo = 'xiaomi/mimo-v2.6-pro';
const kimi = 'moonshot/kimi-k3.1-pro[1m]';

function launch(model, baseUrl, extraEnv = {}) {
  const runtimeEnv = { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_MODEL: mimo,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: kimi, ENABLE_TOOL_SEARCH: 'auto', ...extraEnv };
  const auxiliaryRuntime = { modelId: kimi, env: { ANTHROPIC_BASE_URL: 'https://fast.example.invalid' } };
  const runtimePolicy = { settings: { env: { CLAUDE_CODE_INLINE_TOOLS: '1', claude_code_inline_tools: '1', EXAMPLE: 'kept' } } };
  const before = structuredClone({ runtimeEnv, auxiliaryRuntime, runtimePolicy });
  const options = _buildOptions({ model, runtimeEnv, auxiliaryRuntime, runtimePolicy,
    mcpServers: { docs: { type: 'stdio', command: 'fixture-docs' } } }, {});
  assert.deepEqual({ runtimeEnv, auxiliaryRuntime, runtimePolicy }, before);
  assert.equal(options.env.ENABLE_TOOL_SEARCH, 'auto');
  assert.equal(options.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, kimi);
  assert.equal(options.mcpServers.docs.command, 'fixture-docs');
  assert.equal(options.model, model);
  return options;
}

test('Mify MiMo 2.6 Pro sends top-level tool definitions in standard and 1m modes', () => {
  for (const model of [mimo, mimo + '[1m]', 'mimo-v2.6-pro[1m]']) {
    const { env, settings } = launch(model, mify, { CLAUDE_CODE_INLINE_TOOLS: '1', claude_code_inline_tools: '1', ANTHROPIC_API_KEY: 'test-key' });
    assert.equal(env.CLAUDE_CODE_INLINE_TOOLS, '0');
    assert.deepEqual(Object.keys(env).filter(k => k.toUpperCase() === 'CLAUDE_CODE_INLINE_TOOLS'), ['CLAUDE_CODE_INLINE_TOOLS']);
    assert.deepEqual(settings.env, { CLAUDE_CODE_INLINE_TOOLS: '0', EXAMPLE: 'kept' });
  }
});

test('Kimi, other MiMo variants and other upstream hosts keep their own inline-tool setting', () => {
  for (const [model, endpoint] of [[kimi, mify], [mimo + '-ultraspeed[1m]', mify],
    [mimo, 'https://api.llm.mioffice.cn.example.invalid/anthropic'], [mimo, 'http://127.0.0.1:2026']]) {
    const { env, settings } = launch(model, endpoint, { CLAUDE_CODE_INLINE_TOOLS: '1' });
    assert.equal(env.CLAUDE_CODE_INLINE_TOOLS, '1');
    assert.equal(settings.env.CLAUDE_CODE_INLINE_TOOLS, '1');
  }
});
