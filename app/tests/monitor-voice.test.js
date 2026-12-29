const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../src/monitor');
const { runAllProfiles, createRunToken } = require('../src/profile-matrix');

test('Monitor.tick never switches profiles regardless of voice or legacy autoSwitchEnabled', async () => {
  const voice = { isActive: () => false, check: async () => ({ active: false }), snapshot: () => ({ active: false }) };
  const storage = {
    loadSettings: () => ({ autoSwitchEnabled: true, cooldownSec: 0, failThreshold: 1, activeProfile: 'user.bat' }),
    log: () => {},
    appendEvent: () => {},
    loadStats: () => ({ profiles: {} }),
    saveStats: () => {},
  };
  let starts = 0;
  const m = new Monitor({
    runtimeDir: '.',
    storage,
    voice,
    winws: { startUser: async () => { starts += 1; return { ok: true }; }, stopUser: async () => ({ ok: true }) },
    service: { stopService: async () => ({ ok: true }) },
    tg: { ensureHealthy: async () => ({ restarted: false }), status: async () => ({ running: true }) },
    emit: () => {},
  });
  assert.equal(typeof m.autoSwitch, 'undefined');
  m.probeOnce = async () => ({ overallOk: false, okCount: 0, total: 5 });
  m.running = true;
  await m.tick('interval');
  voice.isActive = () => true;
  await m.tick('interval');
  assert.equal(starts, 0);
});

test('active selection (full run) does not start while Discord voice is active', async () => {
  let applies = 0;
  const r = await runAllProfiles({
    profiles: ['a.bat', 'b.bat'],
    apply: async () => { applies += 1; return { ok: true }; },
    probe: async () => ({ okCount: 5, total: 5, criticalOk: 4, criticalTotal: 4, results: [] }),
    voice: { isActive: () => true },
    storage: { recordDiagnostics: () => {}, appendEvent: () => {}, log: () => {} },
    token: createRunToken(),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'voice-active');
  assert.equal(applies, 0);
});
