const test = require('node:test');
const assert = require('node:assert/strict');
const { createRunToken, runAllProfiles, runFullSelection } = require('../src/profile-matrix');

const PROFILES = ['general (A).bat', 'general (B).bat'];
const CRITICAL = ['YouTubeWeb', 'DiscordCDN', 'RuTrackerMain'];

function check(passed = []) {
  return {
    okCount: passed.length + 1,
    total: 5,
    criticalOk: passed.length,
    criticalTotal: CRITICAL.length,
    criticalMissing: [],
    results: CRITICAL.map(name => ({
      name, critical: true, ok: passed.includes(name), status: passed.includes(name) ? 200 : 503, ms: 100,
    })),
  };
}

function harness(probeForProfile = () => check([])) {
  const logs = [];
  const emitted = [];
  const finishes = [];
  const probeCalls = [];
  const applyCalls = [];
  const ctx = {
    profiles: PROFILES,
    apply: async (p, opts) => { applyCalls.push({ p, opts }); return { ok: true }; },
    probe: async (reason, runId, p, settings) => { probeCalls.push({ reason, runId, p, settings }); return probeForProfile(p); },
    voice: { isActive: () => false },
    storage: { recordDiagnostics: () => {}, appendEvent: () => {}, log: (level, message) => logs.push({ level, message }) },
    emit: (channel, payload) => emitted.push({ channel, payload }),
    finish: async (p) => { finishes.push(p); return { restoredProfile: 'user-fixed.bat', restoreOk: true }; },
    token: createRunToken(),
  };
  return { ctx, logs, emitted, finishes, probeCalls, applyCalls };
}

test('runFullSelection retries once and warns when every critical target is blocked', async () => {
  const h = harness();
  const r = await runFullSelection(h.ctx);
  assert.equal(r.attempts, 2);
  assert.equal(r.criticalBlocked, true);
  assert.deepEqual(r.blockedTargets, CRITICAL);
  assert.equal(r.ok, false);
  assert.equal(r.winnerApplied, false);
  assert.deepEqual(h.finishes, [null], 'finish runs once after the retry loop, with null winner');
  assert.equal(r.restoredProfile, 'user-fixed.bat');
  const exact = 'все таргеты провалены, провайдер заблокировал все методы обхода';
  assert.ok(h.logs.some(x => x.message === exact));
  assert.ok(h.emitted.some(x => x.channel === 'status' && x.payload.message === exact));
  assert.ok(h.logs.some(x => /Повторяю полный подбор/.test(x.message)));
});

test('runFullSelection does not retry when one profile passes all critical targets', async () => {
  const h = harness(p => (p === PROFILES[0] ? check(CRITICAL) : check([])));
  const r = await runFullSelection(h.ctx);
  assert.equal(r.attempts, 1);
  assert.equal(r.criticalBlocked, false);
  assert.equal(r.winner, PROFILES[0]);
  assert.equal(r.ok, true);
  assert.equal(r.winnerApplied, false);
  assert.deepEqual(h.finishes, [PROFILES[0]]);
  assert.equal(h.applyCalls.length, PROFILES.length, 'only transient test applies happened');
  assert.ok(h.applyCalls.every(c => c.opts.transient === true));
});

test('runFullSelection still picks the best profile when some critical targets remain blocked', async () => {
  const h = harness(p => (
    p === PROFILES[0]
      ? check(['YouTubeWeb'], 7, 1000)
      : check(['YouTubeWeb', 'DiscordCDN'], 8, 1500)
  ));
  const r = await runFullSelection(h.ctx);
  assert.equal(r.attempts, 1);
  assert.equal(r.criticalBlocked, false);
  assert.deepEqual(r.blockedTargets, ['RuTrackerMain']);
  assert.equal(r.winner, PROFILES[1]);
  assert.deepEqual(h.finishes, [PROFILES[1]]);
});

test('runFullSelection passes frozen settings to apply and probe', async () => {
  const settings = { healthTargets: ['YouTubeWeb'], probeTimeoutMs: 1234 };
  const h = harness(p => (p === PROFILES[0] ? check(CRITICAL) : check([])));
  await runFullSelection({ ...h.ctx, settings });
  assert.ok(h.applyCalls.every(c => c.opts.settings === settings));
  assert.ok(h.probeCalls.every(c => c.settings === settings));
});

test('critical-blocked retry only retests the top five ranked profiles', async () => {
  const profiles = Array.from({ length: 8 }, (_, i) => `general (P${i}).bat`);
  const h = harness((p) => {
    const result = check([]);
    result.okCount = profiles.indexOf(p) + 1;
    result.total = profiles.length;
    return result;
  });
  const r = await runFullSelection({ ...h.ctx, profiles });
  assert.equal(r.attempts, 2);
  assert.equal(r.criticalBlocked, true);
  const retried = h.applyCalls.slice(profiles.length).map(c => c.p);
  assert.equal(retried.length, 5);
  assert.deepEqual(new Set(retried), new Set(profiles.slice(3)));
});

test('critical-blocked retry keeps a candidate for each critical target', async () => {
  const profiles = Array.from({ length: 8 }, (_, i) => `general (P${i}).bat`);
  const h = harness((p) => {
    const index = profiles.indexOf(p);
    return {
      okCount: index + 1,
      total: 8,
      criticalOk: 0,
      criticalTotal: 1,
      criticalMissing: [],
      results: [{
        name: index === 0 ? 'RareTarget' : 'CommonTarget',
        critical: true,
        ok: false,
        status: 503,
        ms: 100,
      }],
    };
  });
  const r = await runFullSelection({ ...h.ctx, profiles });
  assert.equal(r.attempts, 2);
  const retried = h.applyCalls.slice(profiles.length).map(c => c.p);
  assert.equal(retried.length, 5);
  assert.ok(retried.includes(profiles[0]), 'rare critical target lost its only candidate');
});

test('runAllProfiles forwards probeTimeoutMs into the probe settings override', async () => {
  const settings = { healthTargets: ['YouTubeWeb'], probeTimeoutMs: 6000 };
  const h = harness(() => check(['YouTubeWeb']));
  await runAllProfiles({ ...h.ctx, profiles: [PROFILES[0]], settings, probeTimeoutMs: 2500 });
  assert.equal(h.probeCalls[0].settings.probeTimeoutMs, 2500);
  assert.equal(h.probeCalls[0].settings.healthTargets[0], 'YouTubeWeb');
});

test('runAllProfiles aborts when voice starts during the run', async () => {
  let active = false;
  const h = harness(p => (p === PROFILES[0] ? check(CRITICAL) : check([])));
  const result = await runAllProfiles({
    ...h.ctx,
    voice: { isActive: () => active },
    apply: async (p, opts) => {
      h.applyCalls.push({ p, opts });
      if (p === PROFILES[0]) active = true;
      return { ok: true };
    },
  });
  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'voice-started');
  assert.equal(result.winner, null);
  assert.equal(result.winnerApplied, false);
  assert.equal(h.finishes.length, 1, 'runAllProfiles runs finish once so main can restore the user profile');
  assert.deepEqual(h.finishes, [null]);
});

test('runFullSelection restores once after abort and never retries a cancelled run', async () => {
  const token = createRunToken();
  const h = harness(() => check(CRITICAL));
  const r = await runFullSelection({
    ...h.ctx,
    token,
    apply: async (p, opts) => { h.applyCalls.push({ p, opts }); token.cancel(); return { ok: true }; },
  });
  assert.equal(r.aborted, true);
  assert.equal(r.attempts, 1);
  assert.equal(r.ok, false);
  assert.equal(r.winnerApplied, false);
  assert.deepEqual(h.finishes, [null]);
  assert.equal(h.applyCalls.length, 1, 'no second attempt after cancellation');
  assert.equal(r.restoredProfile, 'user-fixed.bat');
});

test('runFullSelection with voice already active does not touch winws or call finish', async () => {
  const h = harness(() => check(CRITICAL));
  const r = await runFullSelection({ ...h.ctx, voice: { isActive: () => true } });
  assert.equal(r.reason, 'voice-active');
  assert.equal(r.ok, false);
  assert.equal(h.applyCalls.length, 0);
  assert.equal(h.finishes.length, 0);
});
