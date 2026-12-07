'use strict';

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');
const { turnReference } = require('./history-record');
const { jsonBytes } = require('./history-json-bytes');

// Legacy files and immutable migration baselines have no byte offset table.
// Index UTF-8 bytes directly. JSON.parse still decodes each value; offsets
// never depend on character counts, indentation, or the order of root fields.
function indexDocument(bytes) {
  const { fail, ws, endOfString, endOfValue, parse, elements } = jsonBytes(bytes);
  const bounds = [];
  let i = ws(0), startOfTurns, endOfTurns;
  if (bytes[i] !== 123) fail();
  i = ws(i + 1);
  while (bytes[i] !== 125) {
    if (bytes[i] !== 34) fail();
    const keyEnd = endOfString(i), key = parse(i, keyEnd);
    i = ws(keyEnd);
    if (bytes[i] !== 58) fail();
    i = ws(i + 1);
    if (key === 'turns' && bytes[i] === 91) {
      if (startOfTurns !== undefined) fail();
      startOfTurns = i;
      endOfTurns = elements(i, (start, end) => bounds.push(start, end));
      i = endOfTurns;
    } else i = endOfValue(i);
    i = ws(i);
    if (bytes[i] === 125) break;
    if (bytes[i] !== 44) fail();
    i = ws(i + 1);
  }
  if (startOfTurns === undefined) return { header: parse(0, bytes.length), refs: [], bounds: new Float64Array() };
  const header = JSON.parse(bytes.toString('utf8', 0, startOfTurns) + '[]' + bytes.toString('utf8', endOfTurns));
  delete header.turns;
  const refs = [];
  for (let n = 0; n < bounds.length; n += 2) {
    const turn = parse(bounds[n], bounds[n + 1]);
    refs.push(header.$relayHistory === 3 ? turn : turnReference(turn));
  }
  return { header, refs, bounds: Float64Array.from(bounds) };
}

if (parentPort) {
  const fd = fs.openSync(workerData.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') !== workerData.version) {
      parentPort.postMessage({ changed: true });
    } else {
      const result = indexDocument(fs.readFileSync(fd));
      parentPort.postMessage(result, [result.bounds.buffer]);
    }
  } finally { fs.closeSync(fd); }
}
