const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Storage } = require('../src/storage');

test('readRecentDiagnostics includes rotated diagnostics files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-diag-rot-'));
  const storage = new Storage(dir);
  const current = path.join(dir, 'history', 'diagnostics.jsonl');
  const rotated = path.join(dir, 'history', 'diagnostics.jsonl.1');

  fs.mkdirSync(path.dirname(current), { recursive: true });
  fs.writeFileSync(rotated, [
    JSON.stringify({ kind: 'check', ts: '2026-11-27T10:00:00.000Z', profile: 'general (ALT4).bat', target: 'YouTubeWeb', ok: true, status: 200 }),
  ].join('\n') + '\n', 'utf8');
  fs.writeFileSync(current, [
    JSON.stringify({ kind: 'check', ts: '2026-11-27T10:05:00.000Z', profile: 'general (ALT1).bat', target: 'DiscordMain', ok: true, status: 200 }),
  ].join('\n') + '\n', 'utf8');

  const rows = storage.readRecentDiagnostics(2000);
  assert.equal(rows.length, 2);
  assert.ok(rows.some(r => r.profile === 'general (ALT4).bat'), 'rotated row should be included');
  assert.ok(rows.some(r => r.profile === 'general (ALT1).bat'), 'current row should be included');
  assert.deepEqual(rows.map(r => r.ts), ['2026-11-27T10:00:00.000Z', '2026-11-27T10:05:00.000Z']);
});
