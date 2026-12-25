// The other end of HeaderReader in photo-header.cjs.
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const { readHeader } = require('./photo-header.cjs');

const REPLY_MS = 100, REPLY_BYTES = 64 * 1024;
const savedDetails = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

parentPort.on('message', ({ photos, allowance, exifToolMs }) => {
  const answers = [], most = allowance.most, end = performance.now() + REPLY_MS;
  let left = allowance.left, bytes = 0;
  for (const { id, file, saved } of photos) {
    if (left <= 0 || answers.length && (bytes >= REPLY_BYTES || performance.now() > end)) break;
    let value = file ? savedDetails(saved) : null;
    if (file && !value) {
      const start = performance.now();
      value = readHeader(file);
      left = Math.min(most, left + exifToolMs - (performance.now() - start));
    }
    const answer = value ? { id, value } : { id };
    answers.push(answer); bytes += JSON.stringify(answer).length;
  }
  parentPort.postMessage({ answers, left });
});
parentPort.postMessage('ready');
