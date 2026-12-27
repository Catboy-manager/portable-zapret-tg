const test = require('node:test');
const assert = require('node:assert/strict');
const { RecoveryTrigger, RESUME_DELAY_MS, DEGRADATION_DELAY_MS } = require('../src/recovery');

function harness(overrides = {}) {
  const state = { nowMs: 0, voiceActive: false, busy: false, vpnPaused: false, manualLocked: false };
  const timers = [];
  const calls = [];
  const logs = [];
  const events = [];
  const deps = {
    storage: {
      loadSettings: () => ({ cooldownSec: 600 }),
      log: (level, message, meta) => logs.push({ level, message, meta }),
      appendEvent: (event) => events.push(event),
    },
    voice: { isActive: () => state.voiceActive },
    isBusy: () => state.busy,
    isVpnPaused: () => state.vpnPaused,
    isManualLocked: () => state.manualLocked,
    runFullRun: async (reason) => { calls.push(reason); return { ok: true, reason }; },
    now: () => state.nowMs,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.cleared = true; },
    ...overrides,
  };
  const recovery = new RecoveryTrigger(deps);
  const pendingTimers = () => timers.filter(t => !t.cleared);
  const fire = async () => {
    const pending = pendingTimers();
    assert.equal(pending.length, 1);
    timers.length = 0;
    await pending[0].fn();
  };
  return { recovery, state, calls, logs, events, timers, pendingTimers, fire };
}

test('resume schedules one debounced full run and de-duplicates repeats', async () => {
  const h = harness();
  assert.deepEqual(h.recovery.request('resume'), { scheduled: true, delayMs: RESUME_DELAY_MS });
  h.recovery.request('resume');
  h.recovery.request('resume');
  assert.equal(h.pendingTimers().length, 1);
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
});

test('degradation fires without the resume delay', async () => {
  const h = harness();
  assert.deepEqual(h.recovery.request('degradation'), { scheduled: true, delayMs: DEGRADATION_DELAY_MS });
  assert.equal(h.pendingTimers()[0].ms, DEGRADATION_DELAY_MS);
  await h.fire();
  assert.deepEqual(h.calls, ['degradation']);
});

test('voice-active resume is deferred until flushPending sees voice idle', async () => {
  const h = harness();
  h.state.voiceActive = true;
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, []);
  assert.ok(h.logs.some(x => x.message === 'Full run deferred (resume)'));
  h.state.voiceActive = false;
  const r = await h.recovery.flushPending();
  assert.deepEqual(r, { ran: true, reason: 'resume' });
  assert.deepEqual(h.calls, ['resume']);
});

test('voice becoming active inside runFullRun keeps the recovery deferred', async () => {
  const calls = [];
  let attempts = 0;
  const h = harness({
    runFullRun: async (reason) => {
      calls.push(reason);
      attempts++;
      return attempts === 1 ? { ok: false, reason: 'voice-active' } : { ok: true, reason };
    },
  });
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(calls, ['resume']);
  assert.equal(h.recovery.pendingReason, 'resume');
  assert.equal(h.recovery.lastRunAt, -Infinity);
  assert.ok(h.logs.some(x => x.message === 'Full run deferred (resume)' && x.meta.cause === 'discord-voice-active'));
  assert.ok(h.events.some(x => x.type === 'full_run_trigger' && x.action === 'deferred'));

  const retried = await h.recovery.flushPending();
  assert.deepEqual(retried, { ran: true, reason: 'resume' });
  assert.deepEqual(calls, ['resume', 'resume']);
});

test('busy, VPN and manual-lock guards each skip the automatic run', async () => {
  for (const key of ['busy', 'vpnPaused', 'manualLocked']) {
    const h = harness();
    h.state[key] = true;
    h.recovery.request('resume');
    await h.fire();
    assert.deepEqual(h.calls, [], `${key} should skip`);
    assert.ok(h.logs.some(x => x.message === 'Full run skipped (resume)'));
  }
});

test('cooldown suppresses a second automatic run', async () => {
  const h = harness();
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
  h.state.nowMs = 1000;
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
  assert.ok(h.logs.some(x => x.message === 'Full run skipped (resume)' && x.meta.cause === 'cooldown'));
});

test('repeated degradation full runs are rate-limited to prevent a recovery carousel', async () => {
  const h = harness();
  h.recovery.request('degradation');
  await h.fire();
  assert.deepEqual(h.calls, ['degradation']);
  // 10 minutes later: normal cooldown expired, but degradation must stay quiet
  h.state.nowMs = 601000;
  h.recovery.request('degradation');
  await h.fire();
  assert.deepEqual(h.calls, ['degradation']);
  assert.ok(h.logs.some(x => x.message === 'Full run skipped (degradation)' && x.meta.cause === 'degradation-cooldown'));
  // After the longer degradation interval, one more full run is allowed
  h.state.nowMs = 31 * 60 * 1000;
  h.recovery.request('degradation');
  await h.fire();
  assert.deepEqual(h.calls, ['degradation', 'degradation']);
});

test('resume recovery keeps using the configured cooldown', async () => {
  const h = harness();
  h.recovery.request('resume');
  await h.fire();
  h.state.nowMs = 601000;
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, ['resume', 'resume']);
});

test('trigger logs and events carry only the reason, not settings', async () => {
  const h = harness();
  h.recovery.request('resume');
  assert.ok(h.logs.some(x => x.message === 'Full run scheduled (resume)'));
  assert.ok(h.events.some(x => x.type === 'full_run_trigger' && x.reason === 'resume' && x.action === 'scheduled'));
  await h.fire();
  assert.ok(h.events.every(x => !('settings' in x) && !('tgProxy' in x)));
});
