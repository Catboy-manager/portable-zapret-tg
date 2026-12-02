const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { WinwsManager } = require('../src/winws');

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

test('startUser resolves as soon as winws is running instead of waiting 1500ms', async () => {
  const started = Date.now();
  let checks = 0;
  const manager = new WinwsManager('C:\\zapret-test', { log: () => {} }, {
    existsSync: () => true,
    isAdmin: async () => true,
    isWinwsRunning: async () => {
      checks++;
      return Date.now() - started >= 300;
    },
    spawn: () => fakeChild(),
  });

  const result = await manager.startUser('general (A).bat', {
    exe: 'C:\\fake\\winws.exe',
    args: [],
  });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, true);
  assert.equal(result.message, 'started');
  assert.ok(elapsed < 800, `winws readiness took ${elapsed}ms`);
  assert.ok(checks >= 2, 'startUser should poll instead of checking once');
});
