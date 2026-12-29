const test = require('node:test');
const assert = require('node:assert/strict');
const { VpnWatcher, detectVpn, detectCommand, adapterMatches, DEFAULT_ADAPTER_PATTERNS } = require('../src/vpn');

const VPN_UP = JSON.stringify({
  adapters: [
    { name: 'WireGuard', desc: 'WireGuard Tunnel', status: 'Up' },
    { name: 'Ethernet', desc: 'Realtek PCIe GbE Family Controller', status: 'Up' },
  ],
  processes: [],
});
const VPN_UP_PROCESS = JSON.stringify({
  adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
  processes: ['mihomo'],
});
const NO_VPN = JSON.stringify({
  adapters: [
    { name: 'Ethernet', desc: 'Realtek PCIe GbE Family Controller', status: 'Up' },
    { name: 'Radmin VPN', desc: 'Famatech Radmin VPN Ethernet Adapter', status: 'Up' },
  ],
  processes: [],
});

function storageSpy() {
  const events = [];
  return {
    events,
    log: (level, message, meta) => events.push({ type: 'log', level, message, meta }),
    appendEvent: (e) => events.push({ type: 'event', ...e }),
  };
}

test('detectVpn matches a VPN adapter and a VPN process, not a LAN adapter', async () => {
  const run = async () => ({ stdout: VPN_UP, stderr: '' });
  const up = await detectVpn({ run });
  assert.equal(up.active, true);
  assert.deepEqual(up.matches, ['adapter:WireGuard']);

  const proc = await detectVpn({ run: async () => ({ stdout: VPN_UP_PROCESS, stderr: '' }) });
  assert.equal(proc.active, true);
  assert.deepEqual(proc.matches, ['process:mihomo']);

  const off = await detectVpn({ run: async () => ({ stdout: NO_VPN, stderr: '' }) });
  assert.equal(off.active, false);
  // Radmin VPN is a LAN-over-VPN adapter and must not trigger the pause.
  assert.equal(adapterMatches({ name: 'Radmin VPN', desc: 'Famatech Radmin VPN Ethernet Adapter', status: 'Up' }, DEFAULT_ADAPTER_PATTERNS), false);
});

test('detectVpn matches process names by substring (Koala Clash)', async () => {
  const json = JSON.stringify({
    adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
    processes: ['koala-clash', 'koala-mihomo', 'explorer', 'chrome'],
  });
  const res = await detectVpn({ run: async () => ({ stdout: json, stderr: '' }) });
  assert.equal(res.active, true);
  assert.deepEqual(res.matches, ['process:koala-clash', 'process:koala-mihomo']);
});

test('detectVpn ignores session-0 services (auto-start VPN cores)', async () => {
  const json = JSON.stringify({
    adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
    processes: [
      { name: 'koala-clash', session: 1 },
      { name: 'koala-clash-service', session: 0 },
      { name: 'koala-mihomo', session: 0 },
      { name: 'explorer', session: 1 },
    ],
  });
  const res = await detectVpn({ run: async () => ({ stdout: json, stderr: '' }) });
  assert.equal(res.active, true);
  assert.deepEqual(res.matches, ['process:koala-clash']);

  const onlyService = JSON.stringify({
    adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
    processes: [
      { name: 'koala-clash-service', session: 0 },
      { name: 'koala-mihomo', session: 0 },
    ],
  });
  const off = await detectVpn({ run: async () => ({ stdout: onlyService, stderr: '' }) });
  assert.equal(off.active, false);
  assert.deepEqual(off.matches, []);
});

test('detectVpn ignores unrelated processes and accepts .exe suffixes', async () => {
  const base = {
    adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
    processes: ['explorer', 'chrome', 'koala-clash'],
  };
  const noVpn = JSON.stringify({ ...base, processes: ['explorer', 'chrome'] });
  const off = await detectVpn({ run: async () => ({ stdout: noVpn, stderr: '' }) });
  assert.equal(off.active, false);
  assert.deepEqual(off.matches, []);

  const custom = await detectVpn({
    processNames: ['Koala-Clash.exe'],
    run: async () => ({ stdout: JSON.stringify(base), stderr: '' }),
  });
  assert.deepEqual(custom.matches, ['process:koala-clash']);
});

test('detectCommand asks for adapters and all processes with session ids in one call', () => {
  const cmd = detectCommand();
  assert.match(cmd, /Get-NetAdapter/);
  assert.match(cmd, /Get-Process/);
  assert.match(cmd, /SessionId/);
  assert.match(cmd, /ConvertTo-Json/);
  // The configured names are matched in JS, so nothing user-supplied reaches PowerShell.
  assert.doesNotMatch(cmd, /rm/);
});

test('VPN watcher is created inside the branch that owns its async hooks', () => {
  const fs = require('fs');
  const path = require('path');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const elseAt = main.indexOf('} else {');
  const stopAt = main.indexOf('async function stopBypass');
  const assignAt = main.indexOf('vpnWatcher = new VpnWatcher');
  assert.ok(elseAt >= 0, 'the !elevating branch is missing');
  assert.ok(stopAt > elseAt, 'stopBypass must live inside the !elevating branch');
  assert.ok(assignAt > stopAt, 'the watcher must be created after stopBypass is declared');
  assert.doesNotMatch(main, /const vpnWatcher = new VpnWatcher/);
});

function makeWatcher(initialSettings, detection, options = {}) {
  const storage = storageSpy();
  const calls = { stopBypass: 0, resumeBypass: [], monitorPause: 0, monitorResume: 0 };
  const settings = { ...initialSettings };
  const watcher = new VpnWatcher(storage, {
    getSettings: () => settings,
    stopBypass: async () => { calls.stopBypass += 1; return { ok: true }; },
    resumeBypass: async (p) => { calls.resumeBypass.push(p); return { ok: true }; },
    monitorPause: () => { calls.monitorPause += 1; },
    monitorResume: () => { calls.monitorResume += 1; },
    isBusy: () => !!settings.busy,
  }, {
    intervalMs: options.intervalMs || 1000,
    run: async () => ({ stdout: detection ? detection() : NO_VPN, stderr: '' }),
  });
  return { watcher, storage, calls, settings };
}

const AUTO = { activeProfile: 'general (ALT13).bat', lastGoodProfile: 'general (ALT13).bat', vpnPause: { mode: 'auto', pauseDelaySec: 2, resumeDelaySec: 3 } };
const LONG_AUTO = { activeProfile: 'general (ALT13).bat', lastGoodProfile: 'general (ALT13).bat', vpnPause: { mode: 'auto', pauseDelaySec: 10, resumeDelaySec: 120 } };
const VPN_PROCESS_TICK = JSON.stringify({
  adapters: [{ name: 'Ethernet', desc: 'Realtek', status: 'Up' }],
  processes: [{ name: 'koala-clash', session: 1 }, { name: 'explorer', session: 1 }],
});

test('watcher pauses after the configured delay and restores the profile when the VPN goes away', async () => {
  let up = true;
  const { watcher, storage, calls } = makeWatcher(AUTO, () => (up ? VPN_UP : NO_VPN));

  await watcher.tick();
  assert.equal(watcher.pausedByUs, false, 'first tick below the pause delay');
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'second consecutive tick crosses the pause delay');
  assert.equal(calls.stopBypass, 1);
  assert.equal(calls.monitorPause, 1);
  assert.ok(storage.events.some((e) => e.message === 'VPN detected — bypass paused'));

  up = false;
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'inside the resume hysteresis');
  assert.equal(calls.resumeBypass.length, 0);
  await watcher.tick();
  assert.equal(watcher.pausedByUs, false, 'resume delay elapsed');
  assert.deepEqual(calls.resumeBypass, ['general (ALT13).bat']);
  assert.equal(calls.monitorResume, 1);
  assert.ok(storage.events.some((e) => e.message === 'VPN gone — bypass restored'));
});

test('watcher restarts bypass with the profile the user selected during the pause', async () => {
  let up = true;
  const { watcher, calls, settings } = makeWatcher(AUTO, () => (up ? VPN_UP : NO_VPN));
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true);

  // the user picks a different strategy while the VPN is up: after the VPN goes
  // away that chosen profile must actually be started (never left stopped).
  settings.activeProfile = 'general (EXP).bat';
  up = false;
  await watcher.tick();
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, false);
  assert.deepEqual(calls.resumeBypass, ['general (EXP).bat']);
  assert.equal(calls.monitorResume, 1);
});

test('mode off never pauses and resumes an existing pause immediately', async () => {
  let up = true;
  const { watcher, storage, calls, settings } = makeWatcher({ ...AUTO, vpnPause: { ...AUTO.vpnPause, mode: 'off' } }, () => (up ? VPN_UP : NO_VPN));
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, false);
  assert.equal(calls.stopBypass, 0);

  // a pause made before switching to off is cleaned up on the next tick
  const resumed = makeWatcher(AUTO, () => (up ? VPN_UP : NO_VPN));
  await resumed.watcher.tick();
  await resumed.watcher.tick();
  assert.equal(resumed.watcher.pausedByUs, true);
  resumed.settings.vpnPause = { ...AUTO.vpnPause, mode: 'off' };
  await resumed.watcher.tick();
  assert.equal(resumed.watcher.pausedByUs, false, 'disabled feature releases the pause');
  assert.deepEqual(resumed.calls.resumeBypass, ['general (ALT13).bat']);
  assert.ok(storage !== resumed.storage);
});

test('a full profile run defers pause and resume decisions', async () => {
  let up = true;
  const { watcher, calls, settings } = makeWatcher(AUTO, () => (up ? VPN_UP : NO_VPN));
  settings.busy = true;
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, false, 'no pause while a run owns winws');
  assert.equal(calls.stopBypass, 0);
  settings.busy = false;
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'pause fires right after the run');
});

test('a process-only pause is released on the first tick after the client exits', async () => {
  let up = true;
  const { watcher, calls } = makeWatcher(LONG_AUTO, () => (up ? VPN_PROCESS_TICK : NO_VPN), { intervalMs: 20000 });
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'the VPN client process triggers the pause');
  assert.deepEqual(watcher.pauseMatches, ['process:koala-clash']);
  assert.equal(watcher.snapshot().waiting, false);

  up = false;
  await watcher.tick();
  assert.equal(watcher.pausedByUs, false, 'no 120 s wait once the process is gone');
  assert.deepEqual(calls.resumeBypass, ['general (ALT13).bat']);
});

test('an adapter pause keeps the configured resume delay', async () => {
  let up = true;
  const { watcher } = makeWatcher(LONG_AUTO, () => (up ? VPN_UP : NO_VPN), { intervalMs: 20000 });
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true);
  up = false;
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'tunnel adapters still use the resume hysteresis');
  assert.equal(watcher.snapshot().waiting, true);
  assert.ok(watcher.snapshot().resumeInSec >= 90);
  for (let i = 0; i < 5; i++) await watcher.tick();
  assert.equal(watcher.pausedByUs, false, 'resume after the configured 120 s');
});

test('resumeNow releases the pause immediately', async () => {
  const { watcher, storage } = makeWatcher(AUTO, () => VPN_UP);
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.pausedByUs, true);
  const r = await watcher.resumeNow('manual');
  assert.deepEqual(r, { ok: true, profile: 'general (ALT13).bat', reason: 'manual' });
  assert.equal(watcher.pausedByUs, false);
  assert.equal(watcher.snapshot().waiting, false);
  assert.ok(storage.events.some((e) => e.type === 'vpn_resume' && e.reason === 'manual'));
});

test('resume() always starts settings.activeProfile even when prevProfile differs', async () => {
  let up = true;
  const { watcher, calls, settings } = makeWatcher(AUTO, () => (up ? VPN_UP : NO_VPN));
  await watcher.tick();
  await watcher.tick();
  assert.equal(watcher.prevProfile, 'general (ALT13).bat');
  settings.activeProfile = 'general (ALT4).bat';
  up = false;
  const r = await watcher.resume('test');
  assert.deepEqual(r, { ok: true, profile: 'general (ALT4).bat', reason: 'test' });
  assert.deepEqual(calls.resumeBypass, ['general (ALT4).bat']);
});

test('resumeNow("manual") starts the active profile even when not currently paused', async () => {
  const { watcher, calls } = makeWatcher(AUTO, () => NO_VPN);
  assert.equal(watcher.pausedByUs, false);
  const r = await watcher.resumeNow('manual');
  assert.deepEqual(r, { ok: true, profile: 'general (ALT13).bat', reason: 'manual' });
  assert.deepEqual(calls.resumeBypass, ['general (ALT13).bat']);
  assert.ok(calls.monitorResume >= 1);
});

test('a failed bypass restore after VPN disconnect is retried automatically on later ticks', async () => {
  let up = true;
  let failMode = 'result'; // 'result' -> { ok: false }, 'throw' -> throws, null -> { ok: true }
  let busy = false;
  const storage = storageSpy();
  const resumeCalls = [];
  const watcher = new VpnWatcher(storage, {
    getSettings: () => ({ ...LONG_AUTO, activeProfile: 'general (CHOSEN).bat' }),
    stopBypass: async () => ({ ok: true }),
    resumeBypass: async (p) => {
      resumeCalls.push(p);
      if (failMode === 'result') return { ok: false, error: 'winws still exiting' };
      if (failMode === 'throw') throw new Error('spawn failed');
      return { ok: true };
    },
    monitorPause: () => {},
    monitorResume: () => {},
    isBusy: () => busy,
  }, {
    intervalMs: 10000,
    run: async () => ({ stdout: up ? VPN_UP : NO_VPN, stderr: '' }),
  });

  await watcher.tick();
  assert.equal(watcher.pausedByUs, true, 'adapter VPN pauses the bypass on the first tick at 10s interval');
  assert.equal(watcher.adapterPause, true, 'adapter pause uses the 120s hysteresis window');

  up = false;
  for (let i = 0; i < 12; i++) await watcher.tick();
  assert.equal(resumeCalls.length, 1, 'first restore attempt happened after the 120s resume window');
  assert.equal(watcher.pausedByUs, false, 'pause state itself is cleared by resume()');
  assert.equal(watcher.needsResume, true, 'failed restore marks needsResume so it is never forgotten');

  // Still deep inside the 120s window and immediately after a failure: the next
  // tick must retry anyway, but only once the bypass is not busy with a run.
  busy = true;
  await watcher.tick();
  assert.equal(resumeCalls.length, 1, 'busy run defers retry');
  busy = false;
  failMode = 'throw';
  await watcher.tick();
  assert.equal(resumeCalls.length, 2, 'throwing resumeBypass is retried too');
  assert.equal(watcher.needsResume, true);

  failMode = null;
  await watcher.tick();
  assert.equal(resumeCalls.length, 3);
  assert.equal(watcher.needsResume, false, 'successful restore clears needsResume');
  assert.equal(watcher.pausedByUs, false);
  assert.deepEqual(resumeCalls, ['general (CHOSEN).bat', 'general (CHOSEN).bat', 'general (CHOSEN).bat']);
});

test('resume() without a target profile returns ok:false and does not retry forever', async () => {
  const { watcher } = makeWatcher({ ...AUTO, activeProfile: null, lastGoodProfile: null }, () => NO_VPN);
  watcher.prevProfile = null;
  watcher.pausedByUs = true;
  const r = await watcher.resume('test');
  assert.deepEqual(r, { ok: false, profile: null, reason: 'test' });
  assert.equal(watcher.pausedByUs, false);
  assert.equal(watcher.needsResume, false);
});

test('snapshot reports state for the UI pill', async () => {
  const { watcher } = makeWatcher({ ...AUTO, vpnPause: { ...AUTO.vpnPause, mode: 'off' } });
  assert.equal(watcher.snapshot().state, 'off');
  const on = makeWatcher(AUTO);
  assert.equal(on.watcher.snapshot().state, 'watching');
});
