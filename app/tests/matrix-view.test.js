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

test('healthOf requires critical tolerance, non-critical quorum and tested results', () => {
  const baseCells = {
    YouTubeWeb: ok(), YouTubeVideoRedirect: ok(), DiscordCDN: ok(), RuTrackerMain: ok(),
    DiscordMain: ok(), DiscordGateway: ok(), YouTubeImage: ok(),
  };
  assert.equal(MatrixView.healthOf(profile('ok3', baseCells, {
    tested: true, criticalOk: 3, criticalTotal: 4, nonCriticalOk: 3, nonCriticalTotal: 5,
  })).healthy, true, '3/4 critical and 3/5 non-critical is healthy');
  assert.equal(MatrixView.healthOf(profile('crit2', baseCells, {
    tested: true, criticalOk: 2, criticalTotal: 4, nonCriticalOk: 5, nonCriticalTotal: 5,
  })).healthy, false, '2/4 critical is below tolerance');
  assert.equal(MatrixView.healthOf(profile('nc2', baseCells, {
    tested: true, criticalOk: 4, criticalTotal: 4, nonCriticalOk: 2, nonCriticalTotal: 5,
  })).healthy, false, '2/5 non-critical is below 60% quorum');
  assert.equal(MatrixView.healthOf(profile('nocrit', baseCells, {
    tested: true, criticalOk: 0, criticalTotal: 0, nonCriticalOk: 5, nonCriticalTotal: 5,
  })).healthy, false, 'missing critical targets cannot be healthy');
  assert.equal(MatrixView.healthOf(profile('untested', baseCells, {
    tested: false, criticalOk: 4, criticalTotal: 4, nonCriticalOk: 5, nonCriticalTotal: 5,
  })).healthy, false, 'untested profile is not healthy');

  // Fallback when nonCriticalOk/nonCriticalTotal were not precomputed on the row.
  const cellsOnly = profile('cells-only', {
    YouTubeWeb: ok(), YouTubeVideoRedirect: ok(), DiscordCDN: ok(), RuTrackerMain: ok(),
    DiscordMain: ok(), DiscordGateway: ok(), DiscordMedia: fail(),
  }, { tested: true, criticalOk: 4, criticalTotal: 4 });
  const h = MatrixView.healthOf(cellsOnly);
  assert.equal(h.nonCriticalOk, 2);
  assert.equal(h.nonCriticalTotal, 3);
  assert.equal(h.healthy, true);
});

test('buildRecommendations marks top healthy Рекомендуется, other healthy Рабочий, never invalid, and flags active separately', () => {
  const withCells = (name, ncOk, criticalOk = 4) => {
    const cells = {
      YouTubeWeb: criticalOk >= 1 ? ok() : fail(),
      YouTubeVideoRedirect: criticalOk >= 2 ? ok() : fail(),
      DiscordCDN: criticalOk >= 3 ? ok() : fail(),
      RuTrackerMain: criticalOk >= 4 ? ok() : fail(),
    };
    const ncNames = ['DiscordMain', 'DiscordGateway', 'YouTubeImage', 'DiscordMedia', 'RuTrackerStatic'];
    ncNames.forEach((n, i) => { cells[n] = i < ncOk ? ok() : fail(); });
    return profile(name, cells, {
      tested: true, criticalOk, criticalTotal: 4, nonCriticalOk: ncOk, nonCriticalTotal: 5,
    });
  };
  const clean = [
    withCells('p1.bat', 5, 4),          // best
    withCells('p2.bat', 4, 4),          // 2nd
    withCells('p3.bat', 3, 4),          // 3rd (healthy: nc 3/5 >= 60%)
    withCells('zz-active.bat', 3, 3),   // healthy (critical 3/4, nc 3/5), ranks below p3
    withCells('unhealthy.bat', 2, 1),   // fails critical tolerance and nc quorum
    profile('untested.bat', {}, { tested: false, criticalOk: 0, criticalTotal: 4, nonCriticalOk: 0, nonCriticalTotal: 5 }),
    withCells('invalid.bat', 5, 4),     // healthy cells, but invalid
  ];

  const rec = MatrixView.buildRecommendations(clean, {
    activeProfile: 'zz-active.bat',
    invalid: ['invalid.bat'],
    recommendedCount: 2,
  });
  assert.equal(rec.recommendedName, 'p1.bat');
  assert.deepEqual(rec.recommended, ['p1.bat', 'p2.bat']);
  assert.deepEqual(rec.working, ['p3.bat', 'zz-active.bat']);
  assert.equal(rec.byName['p1.bat'].label, 'Рекомендуется');
  assert.equal(rec.byName['p2.bat'].label, 'Рекомендуется');
  assert.equal(rec.byName['p3.bat'].label, 'Рабочий');
  assert.equal(rec.byName['zz-active.bat'].label, 'Рабочий');
  assert.equal(rec.byName['zz-active.bat'].active, true, 'active profile is flagged separately');
  assert.equal(rec.byName['p1.bat'].active, false);
  assert.equal(rec.byName['unhealthy.bat'].label, '');
  assert.equal(rec.byName['untested.bat'].label, '');
  assert.equal(rec.byName['invalid.bat'].invalid, true);
  assert.equal(rec.byName['invalid.bat'].label, '', 'invalid profile gets no recommendation label');
  assert.ok(!rec.recommended.includes('invalid.bat'));
  assert.ok(!rec.working.includes('invalid.bat'));
  assert.ok(rec.byName['p1.bat'].note.length > 0, 'explanation note is provided');

  // Default recommendedCount = 3: top three healthy non-invalid profiles are recommended.
  const rec3 = MatrixView.buildRecommendations(clean, { activeProfile: 'p1.bat', invalid: ['invalid.bat'] });
  assert.deepEqual(rec3.recommended, ['p1.bat', 'p2.bat', 'p3.bat']);
  assert.equal(rec3.byName['p1.bat'].active, true);
  assert.equal(rec3.recommendedName, 'p1.bat');

  const none = MatrixView.buildRecommendations(clean.slice(4, 7), { invalid: ['invalid.bat'] });
  assert.equal(none.recommendedName, null);
  assert.deepEqual(none.recommended, []);
});
