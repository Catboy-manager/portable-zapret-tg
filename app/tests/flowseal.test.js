'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseLatestRelease,
  readInstalledVersion,
  shouldSyncFile,
  planSync,
  summarizePlan,
  autoSelectDests,
  diffLines,
} = require('../src/flowseal');

function release(overrides = {}) {
  return {
    tag_name: 'v2.0.1',
    name: '2.0.1',
    assets: [{ name: 'zapret-discord-youtube-2.0.1.zip', browser_download_url: 'https://github.com/Flowseal/zapret-discord-youtube/releases/download/2.0.1/zapret-discord-youtube-2.0.1.zip' }],
    ...overrides,
  };
}

test('parseLatestRelease extracts Flowseal zip asset and version', () => {
  const r = parseLatestRelease(release());
  assert.equal(r.version, '2.0.1');
  assert.match(r.assetName, /zapret-discord-youtube-.*\.zip/);
  assert.match(r.assetUrl, /^https:\/\/github\.com\//);
});

test('parseLatestRelease rejects non-GitHub asset host', () => {
  const bad = release({ assets: [{ name: 'zapret-discord-youtube-2.0.1.zip', browser_download_url: 'https://evil.test/x.zip' }] });
  assert.throws(() => parseLatestRelease(bad), /host is not allowed/);
});

test('readInstalledVersion reads LOCAL_VERSION from service.bat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowseal-'));
  fs.writeFileSync(path.join(dir, 'service.bat'), '@echo off\r\nset "LOCAL_VERSION=2.0.0"\r\n', 'utf8');
  assert.equal(readInstalledVersion(dir), '2.0.0');
});

test('shouldSyncFile selects profiles/bin/lua and lists but not user lists or tgwsproxy', () => {
  assert.deepEqual(shouldSyncFile('zapret/general (ALT).bat').sync, true);
  assert.deepEqual(shouldSyncFile('zapret/service.bat').sync, true);
  assert.deepEqual(shouldSyncFile('zapret/bin/winws2.exe').sync, true);
  assert.deepEqual(shouldSyncFile('zapret/lua/zapret-lib.lua').sync, true);
  assert.deepEqual(shouldSyncFile('zapret/lists/list-general.txt').sync, true);
  assert.equal(shouldSyncFile('zapret/lists/list-general-user.txt').sync, false);
  assert.equal(shouldSyncFile('zapret/lists/ipset-all.txt.backup').sync, false);
  assert.equal(shouldSyncFile('zapret/utils/targets.txt').sync, false);
  assert.equal(shouldSyncFile('zapret/bin/TgWsProxy_windows.exe').sync, false);
});

test('planSync reports add/change/same and diff for lists', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowseal-'));
  const staging = path.join(root, 'staging');
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(path.join(staging, 'zapret', 'lists'), { recursive: true });
  fs.mkdirSync(path.join(runtime, 'lists'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'zapret', 'lists', 'list-general.txt'), 'a.com\nb.com\n', 'utf8');
  fs.writeFileSync(path.join(runtime, 'lists', 'list-general.txt'), 'a.com\nold.com\n', 'utf8');
  fs.writeFileSync(path.join(staging, 'zapret', 'general (ALT).bat'), 'new', 'utf8');
  fs.writeFileSync(path.join(runtime, 'general (ALT).bat'), 'new', 'utf8');
  const entries = ['zapret/lists/list-general.txt', 'zapret/general (ALT).bat', 'zapret/lists/list-general-user.txt'];
  const plan = planSync({ stagingDir: staging, runtimeDir: runtime, entries });
  const summary = summarizePlan(plan);
  assert.equal(summary.same, 1);
  assert.equal(summary.change, 1);
  const list = plan.find((x) => x.dest.replace(/\\/g,'/').endsWith('lists/list-general.txt'));
  assert.ok(list);
  assert.equal(list.status, 'change');
  assert.ok(list.diff.changed);
  assert.ok(list.diff.lines.some((l) => l.t === '+' && l.s === 'b.com'));
});

test('autoSelectDests picks profiles and runtime files but never lists', () => {
  const plan = [
    { dest: 'general (ALT).bat', kind: 'profile', status: 'change' },
    { dest: 'bin/winws2.exe', kind: 'runtime', status: 'change' },
    { dest: 'lua/zapret-lib.lua', kind: 'runtime', status: 'add' },
    { dest: 'service.bat', kind: 'profile', status: 'same' },
    { dest: 'lists/list-general.txt', kind: 'list-diff', status: 'change' },
    { dest: 'lists/ipset-all.txt', kind: 'list-diff', status: 'add' },
  ];
  assert.deepEqual(autoSelectDests(plan), [
    'general (ALT).bat',
    'bin/winws2.exe',
    'lua/zapret-lib.lua',
  ]);
});

test('diffLines marks added and removed lines', () => {
  const d = diffLines('a\nb\n', 'a\nc\n');
  assert.equal(d.changed, true);
  assert.ok(d.lines.some((l) => l.t === '-' && l.s === 'b'));
  assert.ok(d.lines.some((l) => l.t === '+' && l.s === 'c'));
});
