const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../src/monitor');

function makeMonitor(overrides = {}) {
  const { probeOnce, ...deps } = overrides;
  const settings = {
    failThreshold: 1,
    monitorIntervalSec: 60,
    healthTargets: ['YouTubeWeb'],
    winwsMode: 'user',
  };
  const storage = {
    loadSettings: () => settings,
    loadStats: () => ({ targets: {}, profiles: {} }),
    saveStats: () => {},
    readRecentDiagnostics: () => [],
    log: () => {},
    appendEvent: () => {},
    recordDiagnostics: () => {},
  };
  const monitor = new Monitor({
    runtimeDir: process.cwd(),
    storage,
    winws: { stopUser: async () => ({ ok: true }), startUser: async () => ({ ok: true }) },
    service: { stopService: async () => ({ ok: true }) },
    tg: { ensureHealthy: async () => ({ restarted: false }), status: async () => ({ running: false }) },
    voice: { check: async () => ({ active: false }), isActive: () => false },
    emit: () => {},
    ...deps,
  });
  monitor.probeOnce = probeOnce || (async () => ({ overallOk: true, okCount: 4, total: 4 }));
  return monitor;
}

test('degradation calls onDegraded instead of autoSwitch when injected', async () => {
  const calls = [];
  const monitor = makeMonitor({
    onDegraded: async (reason) => calls.push(`degraded:${reason}`),
    probeOnce: async () => ({ overallOk: false, okCount: 0, total: 4 }),
  });
  monitor.autoSwitch = async () => calls.push('autoSwitch');
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['degraded:degradation']);
  assert.equal(monitor.consecutiveFails, 0);
});

test('legacy autoSwitch remains the fallback without onDegraded', async () => {
  const calls = [];
  const monitor = makeMonitor({ probeOnce: async () => ({ overallOk: false }) });
  monitor.autoSwitch = async (reason) => calls.push(reason);
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['degradation']);
});

test('onVoiceChecked can short-circuit the tick after a recovery run', async () => {
  const calls = [];
  const monitor = makeMonitor({
    onVoiceChecked: async () => { calls.push('flush'); return { ran: true }; },
    probeOnce: async () => { calls.push('probe'); return { overallOk: true }; },
  });
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['flush']);
});
