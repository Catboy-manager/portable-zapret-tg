const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { WinwsManager } = require('../src/winws');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

test('stopUser waits until winws processes are really gone before resolving', async () => {
  let running = true;
  let taskkills = 0;
  const manager = new WinwsManager('C:\\zapret-test', { log: () => {} }, {
    exec: async () => { taskkills++; return { ok: true }; },
    isWinwsRunning: async () => running,
  });
  setTimeout(() => { running = false; }, 250);

  const started = Date.now();
  const res = await manager.stopUser();
  const elapsed = Date.now() - started;

  assert.equal(res.ok, true);
  assert.equal(running, false, 'stopUser must not resolve while winws is still running');
  assert.ok(elapsed >= 240, `stopUser returned after ${elapsed}ms before process exit`);
  assert.ok(taskkills >= 1, 'taskkill was issued');
});

test('startUser stops and waits for the old winws before spawning a new profile', async () => {
  const events = [];
  let running = true; // an old winws is still alive
  let spawned = false;
  const manager = new WinwsManager('C:\\zapret-test', { log: () => {} }, {
    existsSync: () => true,
    isAdmin: async () => true,
    exec: async (_cmd, args) => {
      events.push('taskkill');
      // Process termination is asynchronous: taskkill returns before exit.
      if (!spawned) setTimeout(() => { running = false; events.push('old-exited'); }, 200);
      return { ok: true };
    },
    isWinwsRunning: async () => running,
    spawn: () => {
      events.push('spawn');
      assert.equal(running, false, 'new winws must not spawn while the old one is still alive');
      spawned = true;
      running = true;
      return fakeChild();
    },
  });

  const res = await manager.startUser('general (ALT1).bat', { exe: 'C:\\fake\\winws2.exe', args: [] });
  assert.equal(res.ok, true);
  const spawnIdx = events.indexOf('spawn');
  const exitIdx = events.indexOf('old-exited');
  assert.ok(exitIdx !== -1 && exitIdx < spawnIdx, `old winws exited after spawn: ${events.join(' -> ')}`);
});
