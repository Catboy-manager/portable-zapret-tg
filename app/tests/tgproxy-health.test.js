const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TgProxyManager, parseProxyPids, countProxyUpstream } = require('../src/tgproxy');
const { Storage } = require('../src/storage');

const tasklist = '"TgWsProxy_windows.exe","21680"\n"TgWsProxy_windows.exe","35796"\n"Telegram.exe","3532"\n';
const netstat = [
  '  TCP    192.0.2.11   60361   104.21.33.146   443    SYN_SENT    21680',
  '  TCP    192.0.2.11   60884   104.21.33.146   443    ESTABLISHED 21680',
  '  TCP    127.0.0.1        1080    127.0.0.1       55725  ESTABLISHED 21680',
  '  TCP    192.0.2.11   60399  149.154.167.220  443    SYN_SENT    35796',
  '  TCP    192.0.2.11   60400  149.154.167.220  443    ESTABLISHED 9999',
].join('\n');

function makeStorage() {
  const events = [];
  return {
    events,
    loadSettings: () => ({ tgProxy: { host: '127.0.0.1', port: 1080 } }),
    log: (level, message, meta) => events.push({ type: 'log', level, message, meta }),
    appendEvent: (e) => events.push(e),
  };
}

function netstatLines(synSent, established, pid = 21680) {
  const lines = [];
  for (let i = 0; i < synSent; i++) {
    lines.push(`  TCP    192.0.2.11   ${60000 + i}   104.21.33.146   443    SYN_SENT    ${pid}`);
  }
  for (let i = 0; i < established; i++) {
    lines.push(`  TCP    192.0.2.11   ${61000 + i}   149.154.167.220  443    ESTABLISHED ${pid}`);
  }
  return lines.join('\n');
}

function makeManager(output = netstat, maxSynSent = 60, options = {}) {
  const storage = makeStorage();
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent,
    ...options,
    run: async (cmd) => ({
      ok: true,
      stdout: cmd === 'tasklist' ? tasklist : (typeof output === 'function' ? output() : output),
      stderr: '',
    }),
  });
  return { manager, storage };
}

test('parseProxyPids extracts only TgWsProxy PIDs', () => {
  assert.deepEqual(parseProxyPids(tasklist), [21680, 35796]);
});

test('countProxyUpstream counts only proxy PIDs on remote 443', () => {
  assert.deepEqual(countProxyUpstream(netstat, [21680]), { synSent: 1, established: 1 });
  assert.deepEqual(countProxyUpstream(netstat, [21680, 35796]), { synSent: 2, established: 1 });
});

test('upstreamHealth is healthy when established exists and SYN_SENT is below limit', async () => {
  const { manager } = makeManager(netstat, 60);
  const health = await manager.upstreamHealth();
  assert.equal(health.healthy, true);
  assert.equal(health.synSent, 2);
  assert.equal(health.established, 1);
});

test('idle proxy with no upstream connections is healthy', async () => {
  const storage = makeStorage();
  const manager = new TgProxyManager('runtime', storage, {
    run: async (cmd) => ({
      ok: true,
      stdout: cmd === 'tasklist' ? tasklist : '  TCP    127.0.0.1  1080  127.0.0.1  55725  ESTABLISHED  21680',
      stderr: '',
    }),
  });
  const health = await manager.upstreamHealth();
  assert.equal(health.synSent, 0);
  assert.equal(health.established, 0);
  assert.equal(health.healthy, true);
});

test('busy proxy that still completes handshakes is healthy above the SYN threshold', async () => {
  // Live logs show normal Telegram churn well above 60 SYN_SENT while the
  // proxy keeps dozens of upstream connections established.
  const { manager } = makeManager(netstatLines(200, 90), 60);
  const health = await manager.upstreamHealth();
  assert.equal(health.synSent, 200);
  assert.equal(health.established, 90);
  assert.equal(health.healthy, true);
});

test('a SYN pile-up with no established upstream is degraded', async () => {
  const { manager } = makeManager(netstatLines(200, 0), 60);
  const health = await manager.upstreamHealth();
  assert.equal(health.synSent, 200);
  assert.equal(health.established, 0);
  assert.equal(health.healthy, false);
});

test('watchdog leaves a busy productive proxy running', async () => {
  const { manager } = makeManager(netstatLines(200, 90), 60);
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => ({ ok: true });
  for (let i = 0; i < 10; i++) await manager.ensureHealthy();
  assert.equal(restarts, 0);
});

test('ensureHealthy waits for two degraded checks before restarting', async () => {
  const { manager, storage } = makeManager(netstatLines(2, 0), 1); // 2 SYN_SENT >= 1, none established -> degraded
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => { return { ok: true }; };
  const first = await manager.ensureHealthy();
  assert.equal(first.restarted, false);
  assert.equal(restarts, 0);
  const second = await manager.ensureHealthy();
  assert.equal(second.restarted, true);
  assert.equal(restarts, 1);
  assert.ok(storage.events.some(e => e.message === 'TgWsProxy restarted by watchdog'));
});

test('healthy check resets degraded counter', async () => {
  let output = netstatLines(80, 0);
  const { manager } = makeManager(() => output, 60);
  manager.stop = async () => ({ ok: true });
  manager.start = async () => ({ ok: true });
  await manager.ensureHealthy(); // unhealthy hit 1
  output = netstatLines(200, 90); // recovered: handshakes complete again
  const recovered = await manager.ensureHealthy();
  assert.equal(recovered.restarted, false);
  assert.equal(manager.unhealthyHits, 0);
});

test('backoff skips an immediate second restart', async () => {
  const storage = makeStorage();
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent: 1, // 2 SYN_SENT >= 1 -> degraded
    restartBackoffBaseMs: 250,
    run: async (cmd) => ({ ok: true, stdout: cmd === 'tasklist' ? tasklist : netstatLines(80, 0), stderr: '' }),
  });
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => ({ ok: true });
  await manager.ensureHealthy(); // unhealthy hit 1, no restart yet
  const first = await manager.ensureHealthy(); // hit 2 -> restart #1
  assert.equal(first.restarted, true);
  assert.equal(restarts, 1);
  await manager.ensureHealthy(); // hit 1 after reset
  const second = await manager.ensureHealthy(); // hit 2 -> inside backoff window
  assert.equal(second.restarted, false);
  assert.equal(second.postponed, true);
  assert.equal(restarts, 1);
  assert.ok(storage.events.some(e => e.message === 'TgWsProxy restart postponed by backoff' && e.meta.restartCount === 1));
});

test('backoff allows restart again after the delay passes and doubles it', async () => {
  const storage = makeStorage();
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent: 1,
    restartBackoffBaseMs: 10,
    run: async (cmd) => ({ ok: true, stdout: cmd === 'tasklist' ? tasklist : netstatLines(80, 0), stderr: '' }),
  });
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => ({ ok: true });
  await manager.ensureHealthy(); // unhealthy hit 1
  await manager.ensureHealthy(); // hit 2 -> restart #1 (no backoff on first restart)
  assert.equal(restarts, 1);
  await new Promise(r => setTimeout(r, 60)); // > base backoff (10ms)
  await manager.ensureHealthy(); // hit 1 after reset
  const second = await manager.ensureHealthy(); // hit 2 -> window elapsed -> restart #2
  assert.equal(second.restarted, true);
  assert.equal(restarts, 2);
  await manager.ensureHealthy(); // hit 1 after reset
  const third = await manager.ensureHealthy(); // hit 2 -> next window doubled to 20ms, not elapsed
  assert.equal(third.restarted, false);
  assert.equal(third.postponed, true);
  assert.equal(restarts, 2);
  assert.ok(storage.events.some(e => e.message === 'TgWsProxy restart postponed by backoff' && e.meta.restartCount === 2));
});

test('a brief healthy check does not reset the escalating restart backoff', async () => {
  const storage = makeStorage();
  let output = netstatLines(80, 0);
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent: 60,
    restartBackoffBaseMs: 60000,
    run: async (cmd) => ({ ok: true, stdout: cmd === 'tasklist' ? tasklist : output, stderr: '' }),
  });
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => ({ ok: true });
  await manager.ensureHealthy(); // unhealthy hit 1
  await manager.ensureHealthy(); // hit 2 -> restart #1
  assert.equal(restarts, 1);
  assert.equal(manager.restartCount, 1);
  // A single healthy sample right after a restart must not reset the
  // escalation, otherwise a flapping upstream restarts forever at the base
  // delay. Only sustained health (a full backoff window) clears it.
  output = netstatLines(200, 90);
  await manager.ensureHealthy();
  assert.equal(manager.restartCount, 1);
  // Degrade again inside the backoff window: the next restart is postponed.
  output = netstatLines(80, 0);
  await manager.ensureHealthy(); // hit 1
  const second = await manager.ensureHealthy(); // hit 2
  assert.equal(second.restarted, false);
  assert.equal(second.postponed, true);
  assert.equal(restarts, 1);
});

test('a healthy check after the backoff window resets restart count', async () => {
  const storage = makeStorage();
  let output = netstatLines(80, 0);
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent: 60,
    restartBackoffBaseMs: 1000,
    run: async (cmd) => ({ ok: true, stdout: cmd === 'tasklist' ? tasklist : output, stderr: '' }),
  });
  let restarts = 0;
  manager.stop = async () => { restarts++; return { ok: true }; };
  manager.start = async () => ({ ok: true });
  await manager.ensureHealthy(); // unhealthy hit 1
  await manager.ensureHealthy(); // hit 2 -> restart #1
  assert.equal(restarts, 1);
  await manager.ensureHealthy(); // degraded again, hit 1 (no restart yet)
  manager.lastRestartAt = Date.now() - 2000; // healthy long enough to clear
  output = netstatLines(200, 90);
  const recovered = await manager.ensureHealthy();
  assert.equal(recovered.restarted, false);
  assert.ok(storage.events.some(e => e.message === 'TgWsProxy upstream recovered' && e.meta.restartCount === 1));
  assert.equal(manager.restartCount, 0);
  assert.equal(manager.unhealthyHits, 0);
});

test('watchdog restart never writes the proxy secret to logs or events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-watchdog-'));
  const storage = new Storage(dir);
  const secret = 'WATCHDOG_SECRET';
  const manager = new TgProxyManager('runtime', storage, {
    maxSynSent: 1,
    run: async (cmd) => ({ ok: true, stdout: cmd === 'tasklist' ? tasklist : netstatLines(80, 0), stderr: '' }),
  });
  manager.stop = async () => ({ ok: true });
  manager.start = async () => ({ ok: true, status: { secret, link: `https://t.me/proxy?secret=${secret}` } });
  await manager.ensureHealthy();
  await manager.ensureHealthy();
  const logs = storage.readRecentLogs(50).join('\n');
  const events = JSON.stringify(storage.readEvents(50));
  assert.equal(logs.includes(secret), false);
  assert.equal(events.includes(secret), false);
});
