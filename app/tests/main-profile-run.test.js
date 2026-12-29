const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
const monitor = fs.readFileSync(path.join(__dirname, '..', 'src', 'monitor.js'), 'utf8');

function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return null;
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  return null;
}

test('main registers full-run IPC channels', () => {
  for (const channel of ['runAllProfiles', 'cancelRunAllProfiles', 'getProfileMatrix']) {
    assert.match(main, new RegExp(`registerHandler\\('${channel}'`));
  }
});

test('status embeds a freshly built profile matrix', () => {
  assert.match(main, /profileMatrix:\s*buildProfileMatrix\(/);
});

test('a transient apply path never persists profile settings', () => {
  const body = functionBody(main, 'applyProfileTransient');
  assert.ok(body, 'applyProfileTransient is missing');
  assert.doesNotMatch(body, /storage\.saveSettings/);
  assert.match(body, /parseProfile/);
});

test('full-run result is redacted before it reaches the renderer', () => {
  const handler = main.slice(main.indexOf("registerHandler('runAllProfiles'"));
  const section = handler.slice(0, handler.indexOf("registerHandler('", 1));
  assert.match(section, /redact\(/);
});

test('run progress is emitted to the renderer', () => {
  assert.match(main, /emit\('run-progress'/);
});

test('monitor pause/resume gates normal ticks', () => {
  assert.match(monitor, /pause\(reason\)/);
  assert.match(monitor, /resume\(reason\)/);
  assert.match(monitor, /this\.paused/);
});

test('probeOnce accepts runId and profile override', () => {
  assert.match(monitor, /async probeOnce\(reason = 'manual', runId = null, profileName = null, settingsOverride = null\)/);
  assert.match(monitor, /recordDiagnostic\('check',[\s\S]*profileName\)/);
});

test('preload exposes full-run methods and progress subscription', () => {
  for (const name of ['runAllProfiles', 'cancelRunAllProfiles', 'getProfileMatrix', 'onRunProgress']) {
    assert.match(preload, new RegExp(`${name}:`));
  }
});

test('full run uses the retry wrapper with frozen settings', () => {
  assert.match(main, /runFullSelection\(/);
  assert.match(main, /const frozenSettings = storage\.loadSettings\(\)/);
});

test('transient apply accepts frozen settings', () => {
  const body = functionBody(main, 'applyProfileTransient');
  assert.ok(body, 'applyProfileTransient is missing');
  assert.match(body, /settingsOverride/);
  assert.doesNotMatch(body, /storage\.saveSettings/);
});

test('runAllProfiles calls finish once with the winner and never applies it itself', async () => {
  const { runAllProfiles } = require('../src/profile-matrix');
  const finishes = [];
  const applyOpts = [];
  const result = await runAllProfiles({
    profiles: ['winner.bat'],
    apply: async (p, opts) => { applyOpts.push(opts); return { ok: true }; },
    probe: async () => ({
      okCount: 1,
      total: 1,
      criticalOk: 1,
      criticalTotal: 1,
      criticalMissing: [],
      results: [{ name: 'YouTubeWeb', critical: true, ok: true, status: 200, ms: 10 }],
    }),
    voice: { isActive: () => false },
    storage: {
      recordDiagnostics: () => {},
      appendEvent: () => {},
      log: () => {},
    },
    emit: () => {},
    finish: async (profile) => { finishes.push(profile); return { restoredProfile: 'user.bat', restoreOk: true }; },
    isManualLocked: () => true, // legacy callback must be ignored
  });
  assert.equal(result.winner, 'winner.bat');
  assert.equal(result.winnerApplied, false);
  assert.equal('lockBlocked' in result, false);
  assert.equal(result.ok, true);
  assert.equal(result.restoredProfile, 'user.bat');
  assert.deepEqual(finishes, ['winner.bat']);
  assert.ok(applyOpts.every(o => o && o.transient === true));
});

test('runFullRun restores the pre-run profile via finish and never uses manual locks', () => {
  const fn = main.slice(main.indexOf('function runFullRun('));
  const section = fn.slice(0, fn.indexOf("registerHandler('", 1));
  assert.doesNotMatch(section, /isManualLocked|manualProfileLock/);
  assert.match(section, /restoreProfile\s*=\s*frozenSettings\.activeProfile\s*\|\|\s*frozenSettings\.lastGoodProfile/);
  assert.match(section, /finish:\s*async\s*\(/);
  assert.match(section, /applyProfile\(restoreProfile,\s*\{\s*manual:\s*false\s*\}\)/);
});

test('settings updates defer monitor restart during a full run', () => {
  const handler = main.slice(main.indexOf("registerHandler('saveSettings'"));
  const section = handler.slice(0, handler.indexOf("registerHandler('", 1));
  assert.match(section, /if \(runToken\)/);
  assert.match(section, /settingsRestartPending/);
});

test('status exposes invalid profiles', () => {
  assert.match(main, /invalidProfiles:/);
});

test('probeOnce accepts a settings override', () => {
  assert.match(monitor, /async probeOnce\(reason = 'manual', runId = null, profileName = null, settingsOverride = null\)/);
  assert.match(monitor, /settingsOverride \|\| this\.storage\.loadSettings\(\)/);
});

test('full run uses a dedicated probe timeout', () => {
  const start = main.indexOf('function runFullRun(');
  const end = main.indexOf("registerHandler('", start);
  assert.ok(start >= 0 && end > start, 'full-run function is missing');
  const section = main.slice(start, end);
  assert.match(section, /const fullRunProbeTimeoutMs = Number\(frozenSettings\.fullRunProbeTimeoutMs\) \|\| 3000/);
  assert.match(section, /probeTimeoutMs: fullRunProbeTimeoutMs/);
});

test('getStatus builds profile matrix from MATRIX_ROWS and reads diagnostics once', () => {
  const body = functionBody(main, 'getStatus');
  assert.ok(body, 'getStatus is missing');
  assert.match(body, /readRecentDiagnostics\(MATRIX_ROWS\)/);
  assert.doesNotMatch(body, /readRecentDiagnostics\(300\)/);
  const reads = body.match(/readRecentDiagnostics\(/g) || [];
  assert.equal(reads.length, 1, 'getStatus should read diagnostics once');
  assert.match(body, /buildProfileMatrix\(\{[\s\S]*rows:\s*diagnosticsRows,[\s\S]*profiles,[\s\S]*targets:\s*normalizeHealthTargets\(settings\.healthTargets\)/);
});

test('main imports normalizeHealthTargets for status', () => {
  assert.match(main, /const \{ normalizeHealthTargets \} = require\('\.\/src\/targets'\)/);
});

test('2000-row fixture keeps a profile visible after 300 newer rows', () => {
  const { buildProfileMatrix, MATRIX_ROWS } = require('../src/profile-matrix');
  const profiles = ['general (ALT3).bat', 'general (ALT4).bat'];
  const targets = ['YouTubeWeb', 'DiscordMedia'];
  const old = { kind: 'check', ts: '2026-11-27T10:00:00.000Z', profile: profiles[1], target: 'YouTubeWeb', ok: true, status: 200 };
  const filler = Array.from({ length: 300 }, (_, i) => ({
    kind: 'check',
    ts: `2026-11-27T12:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    profile: profiles[0],
    target: 'DiscordMedia',
    ok: false,
    status: 503,
  }));
  const rows = [old, ...filler].slice(-MATRIX_ROWS);
  const matrix = buildProfileMatrix({ rows, profiles, targets });
  const p = matrix.profiles.find(x => x.name === profiles[1]);
  assert.ok(p && p.tested, 'profile should remain visible in 2000-row window');
  assert.equal(p.cells.YouTubeWeb.ok, true);
});
