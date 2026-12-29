const test = require('node:test');
const assert = require('node:assert/strict');
const { Monitor } = require('../src/monitor');

function makeMonitor(overrides = {}) {
  const { probeOnce, settings: settingsOverride, ...deps } = overrides;
  const settings = {
    failThreshold: 1,
    monitorIntervalSec: 60,
    healthTargets: ['YouTubeWeb'],
    winwsMode: 'user',
    activeProfile: 'general (UserChoice).bat',
    lastGoodProfile: 'general (UserChoice).bat',
    autoSwitchEnabled: true, // legacy flag left true in an old settings file
    ...(settingsOverride || {}),
  };
  const calls = { winwsStart: [], winwsStop: 0, serviceInstall: [], serviceStop: 0, ensureHealthy: 0 };
  const storage = {
    loadSettings: () => settings,
    saveSettings: (next) => Object.assign(settings, next),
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
    winws: {
      stopUser: async () => { calls.winwsStop += 1; return { ok: true }; },
      startUser: async (p) => { calls.winwsStart.push(p); return { ok: true }; },
    },
    service: {
      stopService: async () => { calls.serviceStop += 1; return { ok: true }; },
      installService: async (p) => { calls.serviceInstall.push(p); return { ok: true }; },
    },
    tg: {
      ensureHealthy: async () => { calls.ensureHealthy += 1; return { restarted: false }; },
      status: async () => ({ running: true, reachable: true }),
    },
    voice: { check: async () => ({ active: false }), isActive: () => false },
    emit: () => {},
    ...deps,
  });
  monitor.probeOnce = probeOnce || (async () => ({ overallOk: true, okCount: 4, total: 4 }));
  return { monitor, calls, settings };
}

test('degradation never switches profiles, calls onDegraded or touches winws/service', async () => {
  const degraded = [];
  const events = [];
  const { monitor, calls, settings } = makeMonitor({
    onDegraded: async (reason) => degraded.push(reason),
    emit: (channel, data) => events.push({ channel, data }),
    probeOnce: async () => ({ overallOk: false, okCount: 0, total: 4 }),
  });
  assert.equal(typeof monitor.autoSwitch, 'undefined');
  monitor.running = true;
  for (let i = 0; i < 5; i++) await monitor.tick('interval');

  assert.deepEqual(degraded, []);
  assert.deepEqual(calls.winwsStart, []);
  assert.equal(calls.winwsStop, 0);
  assert.deepEqual(calls.serviceInstall, []);
  assert.equal(calls.serviceStop, 0);
  assert.equal(settings.activeProfile, 'general (UserChoice).bat');
  assert.equal(calls.ensureHealthy, 5, 'Telegram proxy watchdog still runs');
  assert.equal(monitor.consecutiveFails, 5, 'degradation counter is still tracked for diagnostics');
});

test('Monitor constructor ignores legacy onVoiceChecked callback', async () => {
  let flushed = 0;
  const { monitor } = makeMonitor({ onVoiceChecked: async () => { flushed += 1; return { ran: true }; } });
  monitor.running = true;
  await monitor.tick('interval');
  assert.equal(flushed, 0);
});

test('healthy ticks keep consecutiveFails at zero', async () => {
  const { monitor } = makeMonitor({ probeOnce: async () => ({ overallOk: true, okCount: 4, total: 4 }) });
  monitor.consecutiveFails = 3;
  monitor.running = true;
  await monitor.tick('interval');
  assert.equal(monitor.consecutiveFails, 0);
});
