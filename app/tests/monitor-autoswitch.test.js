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

test('applyProfile leaves activeProfile unchanged until a health check passes', async () => {
  const profiles = ['general (A).bat', 'general (B).bat'];
  const dir = makeRuntime(profiles);
  const settings = {
    activeProfile: profiles[0],
    lastGoodProfile: profiles[0],
    winwsMode: 'user',
  };
  let saves = 0;
  const storage = {
    loadSettings: () => settings,
    saveSettings: (next) => { saves++; Object.assign(settings, next); },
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

  const result = await monitor.applyProfile(profiles[1], settings);
  assert.equal(result.ok, true);
  assert.equal(settings.activeProfile, profiles[0]);
  assert.equal(saves, 0);
});

test('manual auto-switch obeys an active manual lock', async () => {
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
    manualProfileLock: true,
    manualProfile: profiles[0],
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
    overallOk: true,
    okCount: 1,
    total: 1,
    failedTargets: [],
    ts: new Date().toISOString(),
  });

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
  try {
    const result = await monitor.autoSwitch('manual');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'manual-lock');
    assert.equal(settings.manualProfileLock, true);
    assert.equal(settings.activeProfile, profiles[0]);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('a lock enabled during an in-flight switch prevents the later profile write', async () => {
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
    manualProfileLock: false,
    manualProfile: null,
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
  let aAttempts = 0;
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    winws: {
      stopUser: async () => ({ ok: true }),
      startUser: async (profile) => {
        if (profile === profiles[0] && aAttempts++ === 0) return { ok: false, message: 'first attempt failed' };
        return { ok: true };
      },
    },
    service: { stopService: async () => ({ ok: true }) },
    voice: { isActive: () => false },
    emit: () => {},
  });
  monitor.probeOnce = async () => {
    settings.manualProfileLock = true;
    settings.manualProfile = profiles[0];
    return {
      overallOk: true,
      okCount: 1,
      total: 1,
      failedTargets: [],
      ts: new Date().toISOString(),
    };
  };

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
  try {
    const result = await monitor.autoSwitch('degradation');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'manual-lock');
    assert.equal(settings.activeProfile, profiles[0]);
    assert.equal(settings.lastGoodProfile, profiles[0]);
    assert.equal(settings.manualProfileLock, true);
    assert.equal(settings.manualProfile, profiles[0]);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('degradation tries alternative profiles before the degraded current profile', async () => {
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
  const applied = [];
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    winws: {
      stopUser: async () => ({ ok: true }),
      startUser: async (profile) => { applied.push(profile); return { ok: true }; },
    },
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
    // The degraded current profile is proven bad for this check; alternatives go
    // first and the current profile is only retried as a last-resort soft restart.
    assert.deepEqual(applied, [profiles[1], profiles[0]]);
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('manual auto-switch still tries the current profile first', async () => {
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
  const applied = [];
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    winws: {
      stopUser: async () => ({ ok: true }),
      startUser: async (profile) => { applied.push(profile); return { ok: true }; },
    },
    service: { stopService: async () => ({ ok: true }) },
    voice: { isActive: () => false },
    emit: () => {},
  });
  monitor.probeOnce = async () => ({
    overallOk: true,
    okCount: 1,
    total: 1,
    failedTargets: [],
    ts: new Date().toISOString(),
  });

  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);
  try {
    const result = await monitor.autoSwitch('manual');
    assert.equal(result.ok, true);
    assert.equal(result.profile, profiles[0]);
    assert.deepEqual(applied, [profiles[0]]);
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
    // Degradation tries the ranked alternative first; it passes this check and
    // must be committed as the new active/last-good profile.
    const ok = probes === 1;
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
