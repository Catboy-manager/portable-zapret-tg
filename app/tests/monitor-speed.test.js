const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Monitor } = require('../src/monitor');

test('probeOnce probes independent health targets in parallel', async () => {
  const names = ['FastA', 'FastB', 'FastC'];
  const delayMs = 300;
  const server = http.createServer((_req, res) => {
    setTimeout(() => { res.writeHead(200); res.end('ok'); }, delayMs);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-speed-'));
  fs.mkdirSync(path.join(dir, 'utils'));
  fs.writeFileSync(
    path.join(dir, 'utils', 'targets.txt'),
    names.map(n => `${n}="http://127.0.0.1:${port}/${n}"`).join('\r\n'),
  );
  const settings = { healthTargets: names, probeTimeoutMs: 2000 };
  const storage = {
    loadSettings: () => settings,
    recordDiagnostics: () => {},
    appendEvent: () => {},
    loadStats: () => ({ targets: {} }),
    saveStats: () => {},
    log: () => {},
  };
  const monitor = new Monitor({
    runtimeDir: dir,
    storage,
    tg: { status: async () => ({ running: false, reachable: false }) },
    emit: () => {},
    voice: { isActive: () => false },
  });

  try {
    const started = Date.now();
    const check = await monitor.probeOnce('full-run-test');
    const elapsed = Date.now() - started;
    assert.equal(check.results.length, names.length);
    assert.ok(elapsed < delayMs * 2, `parallel probes took ${elapsed}ms; sequential would take ~${names.length * delayMs}ms`);
  } finally {
    server.close();
  }
});
