// Profile-matrix filtering and sorting. A UMD module for the same reason as
// status-view.js: loadable in the renderer and testable in Node.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MatrixView = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function stats(profile) {
    const cells = Object.values((profile && profile.cells) || {});
    let ok = 0;
    let fail = 0;
    let msSum = 0;
    let msCount = 0;
    for (const cell of cells) {
      if (!cell) continue;
      if (cell.ok) {
        ok += 1;
        const ms = Number(cell.ms);
        if (Number.isFinite(ms) && ms >= 0) { msSum += ms; msCount += 1; }
      } else {
        fail += 1;
      }
    }
    return {
      ok,
      fail,
      tested: ok + fail > 0,
      criticalOk: Number(profile && profile.criticalOk) || 0,
      criticalTotal: Number(profile && profile.criticalTotal) || 0,
      avgOkMs: msCount ? msSum / msCount : Infinity,
      lastTs: profile && profile.lastTs || null,
    };
  }

  function matchesFilter(profile, filter, invalid) {
    const s = stats(profile);
    if (filter === 'invalid') return invalid.has(profile.name);
    if (filter === 'working') return !invalid.has(profile.name) && s.tested && s.ok > 0;
    if (filter === 'problems') return invalid.has(profile.name) || (s.tested && s.ok === 0);
    return true;
  }

  function compare(a, b, sort) {
    const sa = stats(a);
    const sb = stats(b);
    if (sort === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'ru');
    if (sort === 'fastest') {
      if (sa.avgOkMs !== sb.avgOkMs) return sa.avgOkMs - sb.avgOkMs;
      return sb.criticalOk - sa.criticalOk || sb.ok - sa.ok;
    }
    if (sort === 'recent') {
      return String(sb.lastTs || '').localeCompare(String(sa.lastTs || '')) || sb.criticalOk - sa.criticalOk;
    }
    // best: critical passes first, then successful cells, then fewest failures.
    return sb.criticalOk - sa.criticalOk
      || sb.ok - sa.ok
      || sa.fail - sb.fail
      || String(a.name || '').localeCompare(String(b.name || ''), 'ru');
  }

  const CRITICAL_NAMES = ['YouTubeWeb', 'YouTubeVideoRedirect', 'DiscordCDN', 'RuTrackerMain'];

  function healthOf(profile, targets) {
    const p = profile || {};
    const criticalOk = Number(p.criticalOk) || 0;
    const criticalTotal = Number(p.criticalTotal) || 0;
    let nonCriticalOk;
    let nonCriticalTotal;
    if (typeof p.nonCriticalOk === 'number' && typeof p.nonCriticalTotal === 'number') {
      nonCriticalOk = p.nonCriticalOk;
      nonCriticalTotal = p.nonCriticalTotal;
    } else {
      const cells = p.cells || {};
      const nonCriticalNames = (Array.isArray(targets) && targets.length)
        ? targets.filter(t => !CRITICAL_NAMES.includes(t))
        : Object.keys(cells).filter(t => !CRITICAL_NAMES.includes(t));
      nonCriticalTotal = nonCriticalNames.length;
      nonCriticalOk = nonCriticalNames.filter(t => cells[t] && cells[t].ok).length;
    }
    const tested = p.tested !== undefined ? !!p.tested : stats(p).tested;
    const healthy = tested
      && criticalTotal > 0
      && criticalOk >= Math.max(0, criticalTotal - 1)
      && nonCriticalOk >= Math.ceil(nonCriticalTotal * 0.6);
    return { healthy, tested, criticalOk, criticalTotal, nonCriticalOk, nonCriticalTotal };
  }

  function buildRecommendations(profiles, options = {}) {
    const list = Array.isArray(profiles) ? profiles : [];
    const activeProfile = options.activeProfile || null;
    const invalidSet = new Set(Array.isArray(options.invalid) ? options.invalid : []);
    const recommendedCount = Math.max(1, Number(options.recommendedCount) || 3);
    const targets = options.targets;

    const healthy = list
      .filter(p => p && p.name && !invalidSet.has(p.name) && healthOf(p, targets).healthy)
      .slice()
      .sort((a, b) => compare(a, b, 'best'));

    const recommended = healthy.slice(0, recommendedCount).map(p => p.name);
    const working = healthy.slice(recommendedCount).map(p => p.name);
    const recSet = new Set(recommended);
    const workSet = new Set(working);
    const byName = {};

    for (const p of list) {
      if (!p || !p.name) continue;
      const name = p.name;
      const bad = invalidSet.has(name);
      const isActive = name === activeProfile;
      let label = '';
      let note = '';
      if (recSet.has(name)) {
        label = 'Рекомендуется';
        note = `Лучшие по итогам проверки: критические цели ${healthOf(p, targets).criticalOk}/${healthOf(p, targets).criticalTotal}, успешных ответов ${stats(p).ok}`;
      } else if (workSet.has(name)) {
        label = 'Рабочий';
        note = 'Профиль проходит порог доступности критических и остальных целей';
      } else if (bad) {
        note = 'Профиль с ошибкой запуска: не входит в рекомендации, доступен для ручного выбора';
      } else if (!healthOf(p, targets).tested) {
        note = 'Профиль ещё не проверялся — запустите «Активный подбор»';
      } else {
        note = 'Недостаточно доступных целей для рекомендации; ручной выбор доступен';
      }
      byName[name] = { label, active: isActive, invalid: bad, note };
    }

    return {
      recommendedName: recommended[0] || null,
      recommended,
      working,
      byName,
    };
  }

  function filterAndSort(profiles, options = {}) {
    const filter = options.filter || 'all';
    const sort = options.sort || 'best';
    const invalid = new Set(Array.isArray(options.invalid) ? options.invalid : []);
    return (Array.isArray(profiles) ? profiles : [])
      .filter(p => p && matchesFilter(p, filter, invalid))
      .slice()
      .sort((a, b) => compare(a, b, sort));
  }

  return { stats, filterAndSort, healthOf, buildRecommendations };
});
