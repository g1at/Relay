'use strict';

const marked = require('../../../renderer/vendor/marked.umd.js');
const { redactMemoryText } = require('./memory-retrieval');

// A management preview draws only from public-facing prose in the document.
// The source inspector can still show the evidence after opening a memory.
const PRIVATE_SECTION = /^(?:来源|来源记录|对话原文|原始对话|原始记录|引用|证据|历史版本|变更记录|凭据|连接参数|示例|sources?|provenance|evidence|examples?|changelog)(?:$|[\s（(:：])/i;
const UNSAFE_TEXT = /[\u0000-\u0008\u000e-\u001f<>|`]|\[已隐藏敏感内容\]|\[REDACTED|(?:https?|file):\/\/|\bwww\.|\b[\w.+-]+@[\w.-]+\.\w+|(?:^|\s)(?:[a-z]:[\\/]|\\\\|~?\/(?:[^/\s]+\/)+)|(?:cookie|令牌|密令|私钥|(?:app|table|view|tenant)[_-]?(?:id|token))\s*(?:[:=：]|为|是)|[a-z\d]{24,}/iu;
const SLUG = /^[a-z\d]+(?:[-_][a-z\d]+)+$/i;
const GENERATED = /^(?:fact|learned|proposal)-[a-f\d-]{16,}$|^[a-f\d-]{32,}$/i;
const SECTION_LABEL = /^(?:摘要|概述|简介|说明|正文|详情|调用格式|参数说明|使用方法|用法|格式|结论|summary|description|overview|usage|syntax|format|details)$/i;

function substantive(value) {
  const text = value.replace(/^(?:摘要|概述|简介|summary|description)\s*[:：]\s*/i, '').trim();
  return /[:：]$/.test(text) || SECTION_LABEL.test(text) ? '' : text;
}

function safeText(value) {
  const text = String(value || '').trim();
  if (!text || UNSAFE_TEXT.test(text) || redactMemoryText(text) !== text
      || /^(?:[{}\[\]$>]|(?:const|let|var|def|import|export|function|curl|SELECT|INSERT|UPDATE|DELETE)\s+)|^[\w.-]+\s*=/.test(text)) return '';
  return text.replace(/\s+/g, ' ');
}

function shorten(text, max) {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max - 1).join('').trimEnd() + '…';
}

function prose(parts) {
  // Keep emphasis, but skip the whole line if removing code, a link or HTML
  // might change the meaning of a value (e.g. "format is `csv`").
  const plain = parts => {
    let text = '';
    for (const part of parts || []) {
      if (part.type === 'text' && !part.tokens) text += part.text;
      else if (part.type === 'br') text += '\n';
      else if (['em', 'strong', 'text'].includes(part.type)) {
        const nested = plain(part.tokens);
        if (nested === null) return null;
        text += nested;
      } else return null;
    }
    return text;
  };
  return safeText(plain(parts));
}

function metadataProse(value) {
  if (!value) return '';
  const text = String(value).trim().replace(/^#{1,6}[ \t]+/, '');
  return prose(marked.Lexer.lexInline(text));
}

function memoryFields(file, meta, body, fact) {
  const stem = file.replace(/\.md$/i, '');
  const name = substantive(metadataProse(meta.name));
  const current = fact?.statement && !PRIVATE_SECTION.test(fact.statement) && safeText(body.trim().replace(/^[-*] /, ''));
  const description = substantive(metadataProse(meta.description));
  const desc = substantive(current || '') || (!PRIVATE_SECTION.test(description) && description) || '';
  const technical = text => GENERATED.test(text) || SLUG.test(text) && (text === stem || text === text.toLowerCase());
  const title = technical(name) ? '' : name;
  let heading = '';
  const lines = [];
  if ((!title || !desc || title === desc) && !meta.schemaErrors?.includes('invalid_frontmatter')) {
    // Avoid lexing unbounded documents and avoid exposing half a URL/secret
    // as a safe paragraph when the scan limit falls in the middle of a line.
    const limit = 8192;
    let sample = body.slice(0, limit);
    if (sample.length < body.length) sample = sample.slice(0, Math.max(0, sample.lastIndexOf('\n')));
    let hiddenDepth = 0;
    try {
      for (const block of marked.lexer(redactMemoryText(sample, { preserveMarkdownFences: true }))) {
        if (block.type === 'heading') {
          if (hiddenDepth && block.depth <= hiddenDepth) hiddenDepth = 0;
          if (hiddenDepth) continue;
          const label = prose(block.tokens);
          if (!label || PRIVATE_SECTION.test(label)) hiddenDepth = block.depth;
          else if (!heading && !lines.length && !technical(label)) heading = substantive(label);
        } else if (!hiddenDepth && (block.type === 'paragraph' || block.type === 'list')) {
          const paragraphs = block.type === 'list' ? block.items.flatMap(item => item.tokens.filter(token => token.type === 'text' || token.type === 'paragraph')) : [block];
          for (const token of paragraphs) {
            const text = prose(token.tokens);
            if (PRIVATE_SECTION.test(text)) { hiddenDepth = 6; break; }
            const line = substantive(text);
            if (line && !PRIVATE_SECTION.test(line) && line !== heading && line !== title && !lines.includes(line) && !technical(line)) lines.push(line);
            if (lines.length >= 2) break;
          }
        }
        if (lines.length >= 2) break;
      }
    } catch (_) { /* A malformed Markdown document can still use its safe metadata. */ }
  }
  const primary = title || heading || desc || lines.shift() || '';
  return { name: primary, description: [desc, ...lines].find(line => line && line !== primary) || '' };
}

function memoryDisplay(file, meta, body, fact) {
  const fields = memoryFields(file, meta, body, fact);
  const stem = file.replace(/\.md$/i, '');
  const filename = safeText(stem);
  const fallback = !GENERATED.test(stem) && filename
    ? filename.replace(/^(?:reference|feedback|project|user)[-_]/i, '').replace(/[-_]+/g, ' ') : '';
  return { displayTitle: shorten(fields.name || fallback || '未命名记忆', 72), displaySummary: shorten(fields.description, 140) };
}

// Keep explicit technical metadata in the document even when it is unsuitable
// for a list preview. Only derive missing fields from readable document prose.
function generatedMemoryFields(file, meta, body) {
  const fields = memoryFields(file, meta, body);
  const explicit = value => substantive(metadataProse(value) || String(value || '').trim());
  const name = explicit(meta.name) || fields.name;
  const description = explicit(meta.description);
  return { name: shorten(name, 120), description: shorten(description && description !== name ? description : fields.description, 500) };
}

module.exports = { memoryDisplay, generatedMemoryFields };
