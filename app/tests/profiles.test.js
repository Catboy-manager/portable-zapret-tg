'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseProfile, readYoutubeWS } = require('../src/profiles');

function makeRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-profiles-'));
  for (const sub of ['bin', 'lists', 'lua', 'utils']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  return dir;
}

function writeProfile(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body.replace(/\n/g, '\r\n'), 'utf8');
  return file;
}

function modernProfile() {
  return `@echo off
set "BIN=%~dp0bin\\"
set "LISTS=%~dp0lists\\"
set "LUA=%~dp0lua\\"
cd /d %BIN%
start "zapret: %~n0" /min "%BIN%winws2.exe" --wf-tcp-out=443,%GameFilterTCP% --wf-udp-out=443,%GameFilterUDP% %YoutubeWSOptions% ^

--lua-init=@"%LUA%blobs.lua" ^
--lua-init=@"%LUA%zapret-lib.lua" ^

--template=i ^
--ipset-exclude="%LISTS%ipset-exclude.txt" ^
--new ^

%YoutubeWSProfile% ^
--name="Domain Quic" ^
--filter-tcp=443 ^
--hostlist="%LISTS%list-general.txt" ^
--new
`;
}

test('parses the Zapret 2.x winws2 launcher across blank-line groups', () => {
  const dir = makeRuntime();
  const file = writeProfile(dir, 'general.bat', modernProfile());
  const parsed = parseProfile(file, dir);

  assert.equal(parsed.engine, 'winws2.exe');
  assert.equal(parsed.exe, path.join(dir, 'bin', 'winws2.exe'));
  assert.ok(parsed.args.includes('--wf-tcp-out=443,12'));
  assert.ok(parsed.args.includes(`--lua-init=@${path.join(dir, 'lua', 'blobs.lua')}`));
  assert.ok(parsed.args.includes(`--ipset-exclude=${path.join(dir, 'lists', 'ipset-exclude.txt')}`));
  assert.ok(parsed.args.includes('--name=Domain Quic'));
  assert.ok(parsed.args.includes(`--hostlist=${path.join(dir, 'lists', 'list-general.txt')}`));

  for (const arg of parsed.args) {
    assert.ok(!arg.includes('%'), `unexpanded placeholder: ${arg}`);
    assert.ok(!arg.includes('^'), `stray caret: ${arg}`);
    assert.ok(!arg.includes('"'), `stray quote: ${arg}`);
  }
});

test('injects the default YouTube WS profile and absolute Lua paths', () => {
  const dir = makeRuntime();
  const file = writeProfile(dir, 'general.bat', modernProfile());
  const parsed = parseProfile(file, dir);

  assert.equal(parsed.youtubeWS, 'ws-disorder');
  assert.ok(parsed.args.includes('--wf-tcp-empty=1'));
  assert.ok(parsed.args.includes(`--lua-init=@${path.join(dir, 'lua', 'wssize-compensate.lua')}`));
  assert.ok(parsed.args.includes(`--lua-init=@${path.join(dir, 'lua', 'wssize-retry.lua')}`));
  assert.ok(parsed.args.includes('--hostlist-domains=googlevideo.com'));
  assert.ok(parsed.args.includes('--lua-desync=multidisorder:pos=1,midsld-1:ip_id=zero'));
});

test('honours ws-fake and disabled YouTube WS modes', () => {
  const dir = makeRuntime();
  const file = writeProfile(dir, 'general.bat', modernProfile());
  const settings = path.join(dir, 'utils', 'youtube_ws.enabled');

  fs.writeFileSync(settings, 'mode=ws-fake\n', 'utf8');
  const fake = parseProfile(file, dir);
  assert.equal(fake.youtubeWS, 'ws-fake');
  assert.ok(fake.args.includes('--blob=gz:0x00000000'));
  assert.ok(fake.args.includes('--name=GooglevideoWS'));

  fs.writeFileSync(settings, 'mode=disabled\n', 'utf8');
  const off = parseProfile(file, dir);
  assert.equal(off.youtubeWS, 'disabled');
  assert.ok(!off.args.includes('--name=GooglevideoWS'));
  assert.ok(!off.args.some(a => a.includes('wssize')));

  fs.writeFileSync(settings, 'mode=bogus\n', 'utf8');
  assert.equal(readYoutubeWS(dir).mode, 'disabled');
});

test('keeps backward compatibility with a legacy winws.exe launcher', () => {
  const dir = makeRuntime();
  const file = writeProfile(dir, 'legacy.bat', `@echo off
start "zapret: %~n0" /min "%BIN%winws.exe" --wf-tcp=443 --new
`);
  const parsed = parseProfile(file, dir);
  assert.equal(parsed.engine, 'winws.exe');
  assert.equal(parsed.exe, path.join(dir, 'bin', 'winws.exe'));
  assert.ok(parsed.args.includes('--wf-tcp=443'));
});
