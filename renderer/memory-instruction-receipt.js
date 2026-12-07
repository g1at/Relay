'use strict';

function memoryReceiptLabel(receipt) {
  if (!receipt || !['memory', 'clarify'].includes(receipt.owner)) return '';
  if (receipt.undone) return '已撤销这次记忆变更';
  if (!receipt.file || !receipt.fact) return receipt.message || '';
  const scope = receipt.projectId ? '本项目记忆' : '全局记忆';
  if (receipt.message) return receipt.message + ' ' + scope + ' · ' + receipt.fact;
  return (receipt.operation === 'correct' || receipt.previousFact ? '已更正' : '已记入') + scope + ' · ' + receipt.fact;
}

function renderMemoryReceipt(receipt, identity, onUndone) {
  const label = memoryReceiptLabel(receipt);
  if (!label) return null;
  const row = document.createElement('div');
  row.className = 'turn-memory-receipt';
  const summary = document.createElement('span');
  summary.textContent = label;
  summary.setAttribute('role', 'status');
  row.append(summary);
  if (receipt.undone || !receipt.undoId || !receipt.file || !receipt.revision
    || !(Date.parse(receipt.undoExpiresAt) > Date.now())) return row;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '撤销';
  button.setAttribute('aria-label', '撤销这次记忆变更');
  button.title = '记忆变更后 5 分钟内可撤销';
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    button.disabled = true;
    if (Date.parse(receipt.undoExpiresAt) <= Date.now()) {
      summary.textContent = label + ' · 撤销时间已过';
      button.remove();
      return;
    }
    let result;
    try { result = await window.api.memory.undo(receipt.file, receipt.undoId, receipt.revision, identity); }
    catch (_) { result = { error: '暂时无法撤销，请重试。' }; }
    if (!result?.ok) {
      summary.textContent = result?.message || result?.error || '撤销失败，请重试。';
      if (['MEMORY_UNDO_EXPIRED', 'MEMORY_CONFLICT'].includes(result?.code)) button.remove();
      else button.disabled = false;
      return;
    }
    receipt.undone = true;
    summary.textContent = result.warning || memoryReceiptLabel(receipt);
    button.remove();
    onUndone?.(receipt);
  });
  row.append(button);
  return row;
}

const memoryReceipts = { label: memoryReceiptLabel, render: renderMemoryReceipt };
if (typeof module !== 'undefined' && module.exports) module.exports = memoryReceipts;
else window.RelayMemoryReceipts = memoryReceipts;
