const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendCfDomain } = require('../src/telegram-media');

function makeRoot(initial = '# user domains\nrutracker.org\n') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-tg-media-'));
  const lists = path.join(root, 'runtime', 'lists');
  fs.mkdirSync(lists, { recursive: true });
  fs.writeFileSync(path.join(lists, 'list-general-user.txt'), initial, 'utf8');
  return root;
}

function listFile(root) {
  return path.join(root, 'runtime', 'lists', 'list-general-user.txt');
}

test('valid Cloudflare domain is appended once without leaking the raw value', () => {
  const root = makeRoot();
  const result = appendCfDomain(root, 'cdn.example.com');

  assert.equal(result.ok, true);
  assert.equal(result.added, true);
  assert.equal(result.reason, 'added');
  assert.match(result.message, /\[REDACTED\]/);
  assert.doesNotMatch(result.message, /cdn\.example\.com/);
  assert.equal(fs.readFileSync(listFile(root), 'utf8'), '# user domains\nrutracker.org\ncdn.example.com\n');
});

test('an existing domain is a case-insensitive no-op', () => {
  const root = makeRoot('# user domains\ncdn.example.com\n');
  const result = appendCfDomain(root, 'CDN.Example.COM');

  assert.equal(result.ok, true);
  assert.equal(result.added, false);
  assert.equal(result.reason, 'duplicate');
  assert.match(result.message, /\[REDACTED\]/);
  assert.doesNotMatch(result.message, /cdn\.example\.com/i);
  const lines = fs.readFileSync(listFile(root), 'utf8').split(/\r?\n/).filter(Boolean);
  assert.equal(lines.filter(x => x.toLowerCase() === 'cdn.example.com').length, 1);
});

test('secret-like values and paths are rejected without echoing the input', () => {
  const root = makeRoot();
  const before = fs.readFileSync(listFile(root), 'utf8');
  const inputs = [
    'user@example.com',
    'cdn.example.com?token=abc',
    'cdn.example.com=abc',
    'token.example.com',
    'mysecret.example.com',
    'https://cdn.example.com/path',
    'C:\\temp\\cdn.example.com',
    'runtime/lists/list-general-user.txt',
  ];

  for (const input of inputs) {
    const result = appendCfDomain(root, input);
    assert.equal(result.ok, false, input);
    assert.equal(result.added, false, input);
    assert.ok(['invalid-hostname', 'secret-like-input'].includes(result.reason), input);
    assert.match(result.message, /\[REDACTED\]/, input);
    assert.ok(!result.message.includes(input), `${input} leaked into message`);
  }
  assert.equal(fs.readFileSync(listFile(root), 'utf8'), before);
});

test('a missing user list is reported without creating it or echoing input', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-tg-media-missing-'));
  const result = appendCfDomain(root, 'cdn.example.com');

  assert.equal(result.ok, false);
  assert.equal(result.added, false);
  assert.equal(result.reason, 'missing-list');
  assert.match(result.message, /\[REDACTED\]/);
  assert.doesNotMatch(result.message, /cdn\.example\.com/);
  assert.equal(fs.existsSync(listFile(root)), false);
});
