(function (root) {
  'use strict';

  // Fixed silhouettes and tones keep the same agent recognizable during
  // streaming, when reopening a turn, and in the work-record sidebar.
  const motifs = [
    '<path opacity=".55" d="M2 2h16l-8 8z"/><path d="m10 10 8 8H2z"/>',
    '<path d="m10 1 4.2 4.2L10 9.4 5.8 5.2zM10 10.6l4.2 4.2L10 19l-4.2-4.2z"/><path opacity=".62" d="m5.2 5.8 4.2 4.2-4.2 4.2L1 10zm9.6 0L19 10l-4.2 4.2-4.2-4.2z"/>',
    '<path d="M1 10 9 2v8l-8 8z"/><path opacity=".62" d="m11 10 8-8v8l-8 8z"/>',
    '<path d="M1.5 9.4V2h7.4v7.4zm9.6 9V11h7.4v7.4z"/><path opacity=".58" d="M11.1 2h7.4l-7.4 7.4zm-9.6 16.4L8.9 11v7.4z"/>',
    '<path opacity=".66" d="m10 1 8 4.6-8 4.6-8-4.6z"/><path d="M1.8 6.9 9.3 11v8l-7.5-4.4z"/><path opacity=".47" d="m10.7 11 7.5-4.1v7.7L10.7 19z"/>',
    '<path d="M10 1a9 9 0 0 1 9 9h-9zM1 10h9v9a9 9 0 0 1-9-9z"/><path opacity=".58" d="M1 9a8 8 0 0 1 8-8v8zm10 10v-8h8a8 8 0 0 1-8 8z"/>',
  ];
  function icon(seed) {
    const key = String(seed || '');
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619) >>> 0;
    const motif = motifs[hash % motifs.length], tone = Math.floor(hash / motifs.length) % 6;
    return '<span class="subagent-glyph subagent-tone-' + tone + '" aria-hidden="true"><svg viewBox="0 0 20 20" fill="currentColor" focusable="false">' + motif + '</svg></span>';
  }
  root.RelaySubagentIdentity = { icon };
  if (typeof module !== 'undefined' && module.exports) module.exports = { icon };
})(typeof window === 'undefined' ? globalThis : window);
