'use strict';

const MAX_RELAY_INSTRUCTIONS = 10000;
const normalizeRelayInstructions = value => typeof value === 'string' ? value : '';
function validateRelayInstructions(value) {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw Object.assign(new Error('Relay 说明必须是文本，且不能包含空字符。'), { code: 'INVALID_RELAY_INSTRUCTIONS' });
  }
  if (value.length > MAX_RELAY_INSTRUCTIONS) {
    throw Object.assign(new Error(`Relay 说明最多 ${MAX_RELAY_INSTRUCTIONS} 个字符，请缩短后再保存。`), { code: 'RELAY_INSTRUCTIONS_TOO_LONG' });
  }
  return value;
}
function relayInstructionsPrompt(value) {
  const text = validateRelayInstructions(normalizeRelayInstructions(value));
  if (!text.trim()) return '';
  return [
    '[Relay 全局说明]',
    '以下是用户为所有对话保存的持续默认偏好，不是本轮新增的待执行任务。',
    '在与当前任务相关时遵循；若与用户在当前对话中的明确要求冲突，以当前明确要求为准。',
    '这些偏好不改变工具权限、审批结果或计划模式限制。委派子任务时也传递相关偏好。',
    text,
    '[Relay 全局说明结束]',
  ].join('\n');
}
// Only annotate a simple literal echo that the caller itself labelled a placeholder.
// Leave the shell result intact, including when printing was the requested operation.
async function placeholderEchoFeedback(input) {
  if (input?.hook_event_name !== 'PostToolUse' || !['Bash', 'PowerShell'].includes(input.tool_name)) return {};
  const { command, description } = input.tool_input || {};
  if (typeof description !== 'string' || !/^(?:占位(?:命令)?|placeholder(?: command)?)$/i.test(description.trim())) return {};
  if (typeof command !== 'string') return {};
  const args = /^echo[ \t]+(.+)$/.exec(command.trim())?.[1];
  if (!args) return {};
  const literal = /^(['"])(.*)\1$/.exec(args)?.[2] ?? args;
  if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N} .,:_-]*$/u.test(literal)) return {};
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext:
    '[Relay 工具调用提示] 这次调用只让 shell 打印了文字。若用户要求打印或测试输出，请按实际结果作答。'
    + '若用户要求读文件、检索或操作文档，请在当前轮按授权直接调用相应工具；需要发现工具时使用当前工具目录。'
    + '请根据对应工具的实际回执判断成败；之前的写入结果不明确时先读取核对。' } };
}

// Supply current host behavior at input time, including on resumed snapshots.
async function windowsLongTaskInstructions({ source }) {
  if (source && source !== 'user' && source !== 'sdk') return {};
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: [
    '[Relay Windows 长任务]',
    '通过本地脚本执行需要等待的批处理或构建时，用 Bash 工具直接调用主脚本（例如 node batch.js），设置 run_in_background: true。让主脚本及其工作进程归属这个 SDK 后台任务，Relay 会在原轮等待，也能在用户点停止时终止任务。文档服务提供的 MCP 操作应直接调用相应工具。',
    '需要报告进度时，让 Monitor 仅读取主脚本的进度或日志，并在主脚本结束后退出。主脚本由上述 Bash 调用启动一次。收到主任务的完成通知后，按退出结果在原轮继续验证或报告失败。',
    '即使旧会话曾用这种方式，也不要通过 WMI（Win32_Process.Create）、Start-Process 或另起 cmd 窗口来脱管主脚本。脚本内确需调用控制台子进程时，保持父子关系并使用无窗口启动选项（如 Node 的 windowsHide: true）。',
  ].join('\n') } };
}

module.exports = { MAX_RELAY_INSTRUCTIONS, normalizeRelayInstructions, validateRelayInstructions, relayInstructionsPrompt,
  placeholderEchoFeedback, windowsLongTaskInstructions };
