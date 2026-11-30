const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Monitor } = require('../src/monitor');

function makeRuntime(profiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-switch-'));
  for (const p of profiles) fs.writeFileSync(path.join(dir, p), '@echo off\r\nbin\\winws.exe --test\r\n');
  return dir;
}

test('auto-switch restores the previous profile when no candidate passes its check', async () => {
  const profiles = ['general (A).bat', 'general (B).bat'];
  const dir = makeRuntime(profiles);
  const settings = {
    autoSwitchEnabled: true,
    cooldownSec: 0,
    candidateCount: 3,
    healthTargets: ['YouTubeWeb'],
    winwsMode: 'user',
    activeProfile: profiles[0],
    lastGoodProfile: profiles[0],
  };
  const storage = {
    loadSettings: () => settings,
    saveSettings: (next) => Object.assign(settings, next),
    loadStats: () => ({ profiles: {} }),
    saveStats: () => {},
    readRecentDiagnostics: () => [],
    log: () => {},
    appendEvent: () => {},
    recordDiagnostics: () => {},
  };
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    winws: { stopUser: async () => ({ ok: true }), startUser: async () => ({ ok: true }) },
    service: { stopService: async () => ({ ok: true }) },
    voice: { isActive: () => false },
    emit: () => {},
  });
  monitor.probeOnce = async () => ({
    overallOk: false,
    okCount: 0,
    total: 1,
    failedTargets: ['YouTubeWeb'],
    ts: new Date().toISOString(),
  });

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
  try {
    const result = await monitor.autoSwitch('degradation');
    assert.equal(result.ok, false);
    assert.equal(settings.activeProfile, profiles[0]);
    assert.equal(settings.lastGoodProfile, profiles[0]);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('auto-switch records a checked candidate as the last good profile', async () => {
  const profiles = ['general (A).bat', 'general (B).bat'];
  const dir = makeRuntime(profiles);
  const settings = {
    autoSwitchEnabled: true,
    cooldownSec: 0,
    candidateCount: 3,
    healthTargets: ['YouTubeWeb'],
    winwsMode: 'user',
    activeProfile: profiles[0],
    lastGoodProfile: 'general (OLD).bat',
  };
  const stats = { profiles: {} };
  const storage = {
    loadSettings: () => settings,
    saveSettings: (next) => Object.assign(settings, next),
    loadStats: () => stats,
    saveStats: (next) => Object.assign(stats, next),
    readRecentDiagnostics: () => [],
    log: () => {},
    appendEvent: () => {},
    recordDiagnostics: () => {},
  };
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    winws: { stopUser: async () => ({ ok: true }), startUser: async () => ({ ok: true }) },
    service: { stopService: async () => ({ ok: true }) },
    voice: { isActive: () => false },
    emit: () => {},
  });
  let probes = 0;
  monitor.probeOnce = async () => {
    probes += 1;
    const ok = probes === 2;
    return {
      overallOk: ok,
      okCount: ok ? 1 : 0,
      total: 1,
      failedTargets: ok ? [] : ['YouTubeWeb'],
      ts: new Date().toISOString(),
    };
  };

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
  try {
    const result = await monitor.autoSwitch('degradation');
    assert.equal(result.ok, true);
    assert.equal(result.profile, profiles[1]);
    assert.equal(settings.activeProfile, profiles[1]);
    assert.equal(settings.lastGoodProfile, profiles[1]);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});
