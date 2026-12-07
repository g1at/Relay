'use strict';

function jsonBytes(bytes) {
  const fail = () => { throw new Error('会话历史格式无效'); };
  const ws = index => {
    while ([32, 9, 13, 10].includes(bytes[index])) index++;
    return index;
  };
  function endOfString(start) {
    let cursor = start + 1;
    for (;;) {
      const end = bytes.indexOf(34, cursor);
      if (end < 0) fail();
      let next = end;
      while (bytes[next - 1] === 92) next--;
      if ((end - next) % 2 === 0) return end + 1;
      cursor = end + 1;
    }
  }
  function endOfValue(start) {
    if (bytes[start] === 34) return endOfString(start);
    if (bytes[start] !== 123 && bytes[start] !== 91) {
      let i = start;
      while (i < bytes.length && ![32, 9, 10, 13, 44, 93, 125].includes(bytes[i])) i++;
      if (i === start) fail();
      return i;
    }
    let depth = 1;
    for (let i = start + 1; i < bytes.length; i++) {
      const byte = bytes[i];
      if (byte === 34) i = endOfString(i) - 1;
      else if (byte === 123 || byte === 91) depth++;
      else if ((byte === 125 || byte === 93) && --depth === 0) return i + 1;
    }
    fail();
  }
  const parse = (start, end) => JSON.parse(bytes.toString('utf8', start, end));

  // Yield UTF-8 spans so consumers can omit message bodies, tool output and
  // media without converting them to JavaScript strings or object trees.
  function members(start, visit) {
    let i = ws(start);
    if (bytes[i++] !== 123) fail();
    i = ws(i);
    if (bytes[i] === 125) return i + 1;
    for (;;) {
      if (bytes[i] !== 34) fail();
      const keyEnd = endOfString(i), key = parse(i, keyEnd);
      i = ws(keyEnd);
      if (bytes[i++] !== 58) fail();
      i = ws(i);
      const end = endOfValue(i);
      visit(key, i, end);
      i = ws(end);
      if (bytes[i] === 125) return i + 1;
      if (bytes[i++] !== 44) fail();
      i = ws(i);
    }
  }
  function elements(start, visit) {
    let i = ws(start);
    if (bytes[i++] !== 91) fail();
    i = ws(i);
    if (bytes[i] === 93) return i + 1;
    for (;;) {
      const end = endOfValue(i);
      visit(i, end);
      i = ws(end);
      if (bytes[i] === 93) return i + 1;
      if (bytes[i++] !== 44) fail();
      i = ws(i);
      if (bytes[i] === 93) fail();
    }
  }
  return { fail, ws, endOfString, endOfValue, parse, members, elements };
}

module.exports = { jsonBytes };
