'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const appDir = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(appDir, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(appDir, 'preload.js'), 'utf8');
const renderer = fs.readFileSync(path.join(appDir, 'renderer', 'renderer.js'), 'utf8');

function functionSource(source, name) {
  const marker = `async function ${name}(`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing ${name}`);
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

function matchesAll(re, text) {
  const out = [];
  let m;
  while ((m = re.exec(text)) !== null) out.push(m[1]);
  return out;
}

test('every IPC channel invoked by preload.js is registered in main.js (no missing-handler runtime errors)', () => {
  const invoked = [...new Set(matchesAll(/ipcRenderer\.invoke\(\s*['"]([^'"]+)['"]/g, preload))];
  assert.ok(invoked.length >= 25, `expected many preload channels, got ${invoked.length}`);
  const registered = [
    ...matchesAll(/registerHandler\(\s*['"]([^'"]+)['"]/g, main),
    ...matchesAll(/ipcMain\.handle\(\s*['"]([^'"]+)['"]/g, main),
  ];
  const missing = invoked.filter((ch) => !registered.includes(ch));
  assert.deepEqual(missing, [], `preload invokes channels with no main handler: ${missing.join(', ')}`);
});

test('main.js does not register duplicate IPC channels (ipcMain.handle would throw at startup)', () => {
  const registered = matchesAll(/registerHandler\(\s*['"]([^'"]+)['"]/g, main);
  const dupes = registered.filter((ch, i) => registered.indexOf(ch) !== i);
  assert.deepEqual([...new Set(dupes)], []);
});

test('every window.api.<method> used by renderer.js is exposed by preload.js', () => {
  const apiStart = preload.indexOf("contextBridge.exposeInMainWorld('api', {");
  assert.ok(apiStart >= 0);
  const apiBlock = preload.slice(apiStart, preload.indexOf('\n});', apiStart));
  const exposed = new Set(matchesAll(/^ {2}([A-Za-z0-9_]+):/gm, apiBlock));
  assert.ok(exposed.has('getStatus') && exposed.has('applyFlowsealSync'));
  const used = [...new Set(matchesAll(/window\.api\.([A-Za-z0-9_]+)/g, renderer))];
  const missing = used.filter((name) => !exposed.has(name));
  assert.deepEqual(missing, [], `renderer uses unexposed window.api methods: ${missing.join(', ')}`);
});

test('all three Flowseal IPC channels are registered and wired to real handlers', () => {
  for (const ch of ['getFlowsealState', 'checkFlowseal', 'applyFlowsealSync']) {
    assert.ok(main.includes(`registerHandler('${ch}'`), `missing registerHandler('${ch}')`);
  }
  assert.match(main, /registerHandler\('checkFlowseal', async \(\) => redact\(await checkFlowseal\(\)\)\)/);
  assert.match(main, /registerHandler\('applyFlowsealSync', async \(_e, payload\) => await manualFlowsealSync\(payload \|\| \{\}\)\)/);
  assert.match(main, /registerHandler\('getFlowsealState',[\s\S]*?installedVersion: flowsealState\.installedVersion \|\| flowseal\.readInstalledVersion\(RUNTIME_DIR\)/);
});

test('applyFlowsealSync refuses to write runtime while an Active Selection run is in progress', () => {
  const src = functionSource(main, 'applyFlowsealSync');
  assert.match(src, /if \(runToken\) return \{ ok: false, reason: 'run-in-progress' \};/);
});

function makeManualSync(overrides = {}) {
  const calls = [];
  const ctx = {
    runToken: null,
    flowsealStaging: { stagingDir: 'C:\\tmp\\fs' },
    flowsealState: {
      plan: [
        { dest: 'bin/winws2.exe', kind: 'runtime', status: 'change' },
        { dest: 'lists/list-general.txt', kind: 'list-diff', status: 'change' },
        { dest: 'general.bat', kind: 'profile', status: 'same' },
      ],
    },
    storage: {
      loadSettings: () => ({ activeProfile: 'general (ALT7).bat', lastGoodProfile: 'general.bat', winwsMode: 'user' }),
      log: (level, msg) => calls.push(['log', level, msg]),
    },
    winws: {
      status: async () => { calls.push(['status']); return { running: true }; },
      stopUser: async () => { calls.push(['stopUser']); return { ok: true }; },
    },
    service: { stopService: async () => { calls.push(['stopService']); return { ok: true }; } },
    applyFlowsealSync: async (payload) => { calls.push(['apply', payload]); return { ok: true, applied: [{ dest: 'bin/winws2.exe' }] }; },
    applyProfile: async (name, opts) => { calls.push(['applyProfile', name, opts]); return { ok: true }; },
    invalidateStatusCache: () => { calls.push(['invalidate']); },
    ...overrides,
  };
  const body = functionSource(main, 'manualFlowsealSync').replace(/\brunToken\b/g, '__ctx.runToken');
  const factory = new Function(
    '__ctx', 'storage', 'winws', 'service', 'applyFlowsealSync', 'applyProfile', 'invalidateStatusCache', 'flowsealStaging', 'flowsealState',
    `return (${body});`,
  );
  const fn = factory(
    ctx, ctx.storage, ctx.winws, ctx.service, ctx.applyFlowsealSync,
    ctx.applyProfile, ctx.invalidateStatusCache, ctx.flowsealStaging, ctx.flowsealState,
  );
  return { fn, ctx, calls };
}

test('manualFlowsealSync refuses while runToken is active and never touches winws or runtime', async () => {
  const { fn, calls } = makeManualSync({ runToken: { cancelled: false } });
  const r = await fn({ selected: ['bin/winws2.exe'] });
  assert.deepEqual(r, { ok: false, reason: 'run-in-progress' });
  assert.deepEqual(calls, []);
});

test('manualFlowsealSync stops winws before applying selected changes and restores activeProfile after', async () => {
  const { fn, calls } = makeManualSync();
  const r = await fn({ selected: ['bin/winws2.exe'] });
  assert.equal(r.ok, true);
  const kinds = calls.map((c) => c[0]);
  const stopIdx = kinds.indexOf('stopUser');
  const applyIdx = kinds.findIndex((k, i) => k === 'apply' || k === 'applyProfile');
  const profileIdx = kinds.indexOf('applyProfile');
  assert.ok(stopIdx >= 0 && applyIdx > stopIdx && profileIdx > applyIdx, `unexpected order: ${JSON.stringify(calls)}`);
  assert.deepEqual(calls.find((c) => c[0] === 'apply')[1], { selected: ['bin/winws2.exe'] });
  assert.deepEqual(calls.find((c) => c[0] === 'applyProfile'), ['applyProfile', 'general (ALT7).bat', { manual: false }]);
});

test('manualFlowsealSync does not restart winws when nothing selected needs changing', async () => {
  const { fn, calls } = makeManualSync();
  const r = await fn({ selected: ['general.bat'] }); // status === 'same'
  assert.equal(r.ok, true);
  assert.ok(!calls.some((c) => c[0] === 'stopUser'));
  assert.ok(!calls.some((c) => c[0] === 'applyProfile'));
  assert.ok(calls.some((c) => c[0] === 'apply'));
});

test('manualFlowsealSync restores a running profile even if applyFlowsealSync throws, and propagates the error', async () => {
  const { fn, calls } = makeManualSync({
    applyFlowsealSync: async () => { throw new Error('EBUSY: resource busy or locked'); },
  });
  await assert.rejects(() => fn({ selected: ['bin/winws2.exe'] }), /EBUSY/);
  assert.ok(calls.some((c) => c[0] === 'stopUser'));
  assert.ok(calls.some((c) => c[0] === 'applyProfile' && c[1] === 'general (ALT7).bat'));
});

test('manualFlowsealSync passes through no-plan result without stopping a non-running bypass', async () => {
  const { fn, calls } = makeManualSync({
    flowsealState: { plan: null },
    winws: { status: async () => ({ running: false }), stopUser: async () => { throw new Error('must not stop'); } },
  });
  const r = await fn({});
  assert.equal(r.ok, true);
  assert.ok(!calls.some((c) => c[0] === 'stopUser'));
});
