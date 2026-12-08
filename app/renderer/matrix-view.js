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

  function filterAndSort(profiles, options = {}) {
    const filter = options.filter || 'all';
    const sort = options.sort || 'best';
    const invalid = new Set(Array.isArray(options.invalid) ? options.invalid : []);
    return (Array.isArray(profiles) ? profiles : [])
      .filter(p => p && matchesFilter(p, filter, invalid))
      .slice()
      .sort((a, b) => compare(a, b, sort));
  }

  return { stats, filterAndSort };
});
