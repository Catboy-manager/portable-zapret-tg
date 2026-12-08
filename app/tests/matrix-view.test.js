const test = require('node:test');
const assert = require('node:assert/strict');

const MatrixView = require('../renderer/matrix-view');

function profile(name, cells, extra = {}) {
  return {
    name,
    cells,
    tested: Object.keys(cells).length > 0,
    criticalOk: 0,
    criticalTotal: 4,
    ...extra,
  };
}

const ok = (ms = 100) => ({ ok: true, status: 200, ms });
const fail = () => ({ ok: false, status: 503, ms: 2000 });

test('stats count successful cells and average only successful latency', () => {
  const s = MatrixView.stats(profile('a', { YouTubeWeb: ok(100), DiscordCDN: ok(300), RuTrackerMain: fail() }));
  assert.equal(s.ok, 2);
  assert.equal(s.fail, 1);
  assert.equal(s.tested, true);
  assert.equal(s.avgOkMs, 200);
});

test('working and problems filters use tested cells and invalid profiles', () => {
  const profiles = [
    profile('working.bat', { YouTubeWeb: ok() }),
    profile('broken.bat', { YouTubeWeb: fail() }),
    profile('invalid.bat', { YouTubeWeb: ok() }),
    profile('untested.bat', {}),
  ];
  const names = (filter) => MatrixView.filterAndSort(profiles, { filter, invalid: ['invalid.bat'] }).map(p => p.name);
  assert.deepEqual(names('working'), ['working.bat']);
  assert.deepEqual(names('problems').sort(), ['broken.bat', 'invalid.bat'].sort());
  assert.deepEqual(names('invalid'), ['invalid.bat']);
  assert.equal(names('all').length, 4);
});

test('best sort puts more critical passes first, then more successful cells', () => {
  const profiles = [
    profile('few.bat', { YouTubeWeb: ok(), DiscordCDN: ok() }, { criticalOk: 1 }),
    profile('critical.bat', { YouTubeWeb: ok() }, { criticalOk: 3 }),
    profile('many.bat', { YouTubeWeb: ok(), DiscordCDN: ok(), RuTrackerMain: ok() }, { criticalOk: 1 }),
  ];
  assert.deepEqual(MatrixView.filterAndSort(profiles, { sort: 'best' }).map(p => p.name),
    ['critical.bat', 'many.bat', 'few.bat']);
});

test('fastest sort ignores failing timings and is stable for untested profiles', () => {
  const profiles = [
    profile('slow.bat', { YouTubeWeb: ok(900) }),
    profile('fast.bat', { YouTubeWeb: ok(100) }),
    profile('failing.bat', { YouTubeWeb: fail() }),
  ];
  assert.deepEqual(MatrixView.filterAndSort(profiles, { sort: 'fastest' }).map(p => p.name),
    ['fast.bat', 'slow.bat', 'failing.bat']);
});

test('recent sort prefers the newest check', () => {
  const profiles = [
    profile('old.bat', { YouTubeWeb: ok() }, { lastTs: '2026-01-01T00:00:00.000Z' }),
    profile('new.bat', { YouTubeWeb: ok() }, { lastTs: '2026-06-01T00:00:00.000Z' }),
  ];
  assert.deepEqual(MatrixView.filterAndSort(profiles, { sort: 'recent' }).map(p => p.name),
    ['new.bat', 'old.bat']);
});
