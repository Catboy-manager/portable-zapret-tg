const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');
const { EventEmitter } = require('events');
const http = require('http');
const { httpProbe } = require('../src/monitor');

test('httpProbe treats 5xx as failed but still records status, latency and content-length', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(503, { 'Content-Length': '5' });
    res.end('error');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/probe`;
    const r = await httpProbe(url, 2000);
    assert.equal(r.ok, false);
    assert.equal(r.status, 503);
    assert.equal(r.bytes, 5);
    assert.ok(typeof r.ms === 'number' && r.ms >= 0);
  } finally {
    server.close();
  }
});

test('httpProbe accepts only 2xx responses', async () => {
  const statuses = [301, 303, 404, 200];
  const server = http.createServer((req, res) => {
    const status = Number(req.url.slice(1));
    res.writeHead(status, { 'Content-Length': '0' });
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/`;
    const results = [];
    for (const status of statuses) results.push(await httpProbe(base + status, 2000));
    assert.deepEqual(results.map(r => r.ok), [false, false, false, true]);
    assert.deepEqual(results.map(r => r.status), statuses);
  } finally {
    server.close();
  }
});

test('httpProbe accepts responses whose headers exceed Node\'s 16 KB default limit', async () => {
  const server = http.createServer((_req, res) => {
    // YouTube sends ~18 KB of headers; the default limit aborts the parser.
    const headers = {};
    for (let i = 0; i < 40; i++) headers[`X-Probe-${i}`] = 'x'.repeat(1000);
    res.writeHead(200, headers);
    res.end('ok');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/big-headers`;
    const r = await httpProbe(url, 4000);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
  } finally {
    server.close();
  }
});

test('httpProbe falls back to the next resolved address when the first edge is dead', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '2' });
    res.end('ok');
  });
  // 127.0.0.1 has no listener on this port; 127.0.0.2 does.
  await new Promise(r => server.listen(0, '127.0.0.2', r));
  const original = dns.lookup;
  dns.lookup = (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    cb(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.2', family: 4 },
    ]);
  };
  try {
    const r = await httpProbe(`http://fallback.test:${server.address().port}/probe`, 5000);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
  } finally {
    dns.lookup = original;
    server.close();
  }
});

test('httpProbe uses the hostname for connection so zapret hostlist rules apply', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': '2' });
    res.end('ok');
  });
  await new Promise(r => server.listen(0, '127.0.0.2', r));
  const requestedHosts = [];
  const original = dns.lookup;
  const originalRequest = http.request;
  dns.lookup = (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    cb(null, [
      { address: '127.0.0.1', family: 4 },
      { address: '127.0.0.2', family: 4 },
    ]);
  };
  http.request = (options, ...args) => {
    requestedHosts.push(options.host);
    return originalRequest(options, ...args);
  };
  try {
    const r = await httpProbe(`http://probe-host.test:${server.address().port}/probe`, 5000);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.ok(requestedHosts.includes('probe-host.test'), 'request must connect by hostname, not raw IP');
  } finally {
    http.request = originalRequest;
    dns.lookup = original;
    server.close();
  }
});

test('httpProbe records error code on refused connection', async () => {
  const r = await httpProbe('http://127.0.0.1:1/nope', 1000);
  assert.equal(r.ok, false);
  assert.ok(r.errorCode);
});

test('httpProbe enforces a hard deadline even when the request emits no timeout', async () => {
  const original = http.request;
  http.request = () => {
    const req = new EventEmitter();
    req.destroy = (err) => req.emit('error', err);
    req.end = () => {};
    return req;
  };
  try {
    const started = Date.now();
    const result = await Promise.race([
      httpProbe('http://example.invalid/', 100),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hard deadline not enforced')), 700)),
    ]);
    assert.equal(result.ok, false);
    assert.equal(result.error, 'timeout');
    assert.ok(Date.now() - started < 600);
  } finally {
    http.request = original;
  }
});

test('httpProbe enforces an absolute deadline while DNS is slow', async () => {
  const original = dns.lookup;
  dns.lookup = (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    setTimeout(() => cb(Object.assign(new Error('getaddrinfo ENOTFOUND slow.invalid'), { code: 'ENOTFOUND' })), 700);
  };
  try {
    const started = Date.now();
    const r = await httpProbe('http://slow-dns.invalid/', 250);
    const elapsed = Date.now() - started;
    assert.equal(r.ok, false);
    assert.ok(elapsed < 600, `hard deadline took ${elapsed}ms`);
  } finally {
    dns.lookup = original;
  }
});
