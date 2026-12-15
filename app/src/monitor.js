const https = require('https');
const http = require('http');
const dns = require('dns');
const { exec } = require('./winws');
const { readTargets, parseProfile, listProfiles } = require('./profiles');
const { tcpReachable } = require('./tgproxy');
const { CRITICAL_TARGETS, DEFAULT_HEALTH_TARGETS, normalizeHealthTargets, isCriticalTarget } = require('./targets');
const { buildProfileMatrix, MATRIX_ROWS } = require('./profile-matrix');
const { looksInvalidApplyResult, isInvalidProfile, recentlyFailed, recordFailedProfile, markInvalidProfile } = require('./profile-health');

function sleep(ms){ return new Promise(r=>setTimeout(r, ms)); }

// YouTube answer headers are ~18 KB, above Node's 16 KB default limit. Without
// a larger limit every YouTube probe fails with HPE_HEADER_OVERFLOW and the
// monitor wrongly treats a healthy profile as degraded.
const PROBE_MAX_HEADER_SIZE = 256 * 1024;
// Some ISPs blackhole individual Cloudflare/Google edges, so a name can resolve
// to a mix of reachable and dead addresses. Try each address (IPv4 first) and
// keep the whole probe inside one timeout budget.
const PROBE_MAX_ADDRESSES = 4;
const PROBE_ATTEMPT_TIMEOUT_MS = 1600;

function lookupProbeAddresses(hostname) {
  return new Promise((resolve) => {
    try {
      dns.lookup(hostname, { all: true }, (err, list) => {
        if (err || !Array.isArray(list) || !list.length) return resolve(null);
        const unique = [...new Map(list.map(a => [a.address, a])).values()];
        // IPv4 first: broken IPv6 routes are common on the networks zapret runs on.
        unique.sort((a, b) => (a.family || 0) - (b.family || 0));
        resolve(unique.slice(0, PROBE_MAX_ADDRESSES));
      });
    } catch {
      resolve(null);
    }
  });
}

function httpProbe(url, timeoutMs = 6000) {
  const started = Date.now();
  const limitMs = Math.max(1, Number(timeoutMs) || 6000);
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return Promise.resolve({ ok: false, error: e.message, errorCode: e.code || 'NO_CODE', ms: 0 });
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port || (parsed.protocol === 'https:' ? 443 : 80);
  const path = parsed.pathname + (parsed.search || '') || '/';
  const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const lib = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve) => {
    let req = null;
    let deadlineTimer = null;
    let settled = false;
    const timeoutResult = () => ({ ok: false, error: 'timeout', errorCode: 'ETIMEDOUT', ms: Date.now() - started });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      resolve(result);
    };
    const abort = () => {
      const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      // Destroying the request also covers DNS/connect, which `timeout` alone
      // does not bound.
      if (req && typeof req.destroy === 'function') req.destroy(error);
      finish(timeoutResult());
    };
    deadlineTimer = setTimeout(abort, limitMs);

    const attempt = (address) => new Promise((done) => {
      if (settled) return done(null);
      const remaining = started + limitMs - Date.now();
      if (remaining <= 0) return done(null);
      const attemptMs = Math.min(PROBE_ATTEMPT_TIMEOUT_MS, remaining);
      let attemptTimer = null;
      const settle = (result) => {
        if (attemptTimer) clearTimeout(attemptTimer);
        done(result);
      };
      const fail = () => {
        const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
        if (req && typeof req.destroy === 'function') req.destroy(error);
        settle({ ok: false, error: 'timeout', errorCode: 'ETIMEDOUT', ms: Date.now() - started });
      };
      try {
        const options = {
          method: 'GET',
          host: address || hostname,
          port,
          path,
          timeout: attemptMs,
          maxHeaderSize: PROBE_MAX_HEADER_SIZE,
          headers: {
            Host: hostHeader,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) zapret-portable-monitor/1.0',
          },
        };
        if (parsed.protocol === 'https:') options.servername = hostname;
        req = lib.request(options, (res) => {
          // Only a real 2xx document counts as service availability; redirects
          // and error pages are recorded as failures with their metadata.
          const bytes = Number(res.headers['content-length']) || null;
          const status = res.statusCode;
          res.resume();
          settle({ ok: status >= 200 && status < 300, status, ms: Date.now() - started, bytes });
        });
        attemptTimer = setTimeout(fail, attemptMs);
        req.on('timeout', fail);
        req.on('error', (e) => settle({
          ok: false,
          error: e.message,
          errorCode: e.code || 'NO_CODE',
          ms: Date.now() - started,
        }));
        req.end();
      } catch (e) {
        settle({ ok: false, error: e.message, errorCode: e.code || 'NO_CODE', ms: Date.now() - started });
      }
    });

    (async () => {
      // When resolution itself fails, fall back to the hostname so the request
      // still reports the real DNS error.
      const seen = new Set();
      let last = null;
      for (let pass = 0; pass < 2; pass++) {
        const list = await lookupProbeAddresses(hostname);
        if (settled) return;
        if (!list && pass === 0) {
          const result = await attempt(null);
          if (settled) return;
          return finish(result || timeoutResult());
        }
        // Google/Cloudflare rotate A records; a second lookup often yields an
        // edge that is not blackholed while the first set is.
        const addresses = (list && list.length ? list.map(a => a.address) : [])
          .filter(address => !seen.has(address));
        if (!addresses.length) break;
        for (const address of addresses) {
          seen.add(address);
          const result = await attempt(address);
          if (settled) return;
          if (!result) break;
          last = result;
          // An HTTP response is definitive: other edges would answer the same.
          if (result.status !== undefined) return finish(result);
        }
      }
      finish(last || timeoutResult());
    })();
  });
}

async function pingHost(host) {
  // Windows ping: -n 1 -w 2000
  const r = await exec('ping.exe', ['-n', '1', '-w', '2000', host], { timeout: 5000 });
  const ok = r.ok && /ttl=/i.test(r.stdout || '');
  let ms = null;
  const m = (r.stdout || '').match(/time[=<]([\d]+)ms/i);
  if (m) ms = Number(m[1]);
  return { ok, ms };
}

function pickMonitorTargets(runtimeDir, settings) {
  const targets = readTargets(runtimeDir);
  const configured = normalizeHealthTargets(settings?.healthTargets);
  const pickNames = new Set(configured.length ? configured : DEFAULT_HEALTH_TARGETS);
  let picked = targets.filter(t => pickNames.has(t.name) && t.type === 'http');
  // Critical targets must survive the 10-target cap even if the user added extras.
  picked = [...picked.filter(t => isCriticalTarget(t.name)), ...picked.filter(t => !isCriticalTarget(t.name))];
  if (picked.length < 2) {
    const fallback = new Set(DEFAULT_HEALTH_TARGETS);
    picked = targets.filter(t => fallback.has(t.name) && t.type === 'http');
  }
  if (picked.length < 2) picked = targets.filter(t => t.type === 'http').slice(0, 8);
  return picked.slice(0, 10);
}

class Monitor {
  constructor({ runtimeDir, storage, winws, service, tg, emit, voice, admin, onDegraded = null, onVoiceChecked = null }) {
    this.runtimeDir = runtimeDir;
    this.storage = storage;
    this.admin = admin || null;
    this.winws = winws;
    this.service = service;
    this.tg = tg;
    this.emit = emit || (()=>{});
    this.voice = voice;
    this.onDegraded = onDegraded;
    this.onVoiceChecked = onVoiceChecked;
    this.timer = null;
    this.running = false;
    this.busy = false;
    this.paused = false;
    this.consecutiveFails = 0;
    this.lastSwitchAt = 0;
    this.lastCheck = null;
  }

  recordDiagnostic(kind, row, profileOverride) {
    if (!this.storage || typeof this.storage.recordDiagnostics !== 'function') return null;
    const settings = this.storage.loadSettings ? this.storage.loadSettings() : {};
    return this.storage.recordDiagnostics({
      kind,
      ...row,
      profile: profileOverride || settings.activeProfile || null,
      mode: settings.winwsMode || 'user',
      admin: this.admin ? !!this.admin() : null,
      voiceActive: this.voice && typeof this.voice.isActive === 'function' ? !!this.voice.isActive() : null,
    });
  }

  start() {
    if (this.timer) clearInterval(this.timer);
    this.running = true;
    const s = this.storage.loadSettings();
    const interval = Math.max(30, Number(s.monitorIntervalSec)||120) * 1000;
    this.timer = setInterval(() => this.tick('interval'), interval);
    this.storage.log('info', 'Monitor started', { intervalSec: interval/1000 });
    // initial gentle check shortly after start
    setTimeout(() => this.tick('startup'), 8000);
  }

  stop() {
    this.running = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.storage.log('info', 'Monitor stopped');
  }

  pause(reason) {
    if (this.paused) return;
    this.paused = true;
    this.storage.log('info', reason ? `Monitor paused (${reason})` : 'Monitor paused for profile test run');
  }

  resume(reason) {
    if (!this.paused) return;
    this.paused = false;
    this.storage.log('info', reason ? `Monitor resumed (${reason})` : 'Monitor resumed after profile test run');
  }

  isPaused() {
    return !!this.paused;
  }

  async probeOnce(reason = 'manual', runId = null, profileName = null, settingsOverride = null) {
    const settings = settingsOverride || this.storage.loadSettings();
    const targets = pickMonitorTargets(this.runtimeDir, settings);
    const timeoutMs = Number(settings.probeTimeoutMs) || 6000;
    const runMeta = runId ? { runId } : {};
    // Independent targets are probed in parallel: the full profile run has to
    // wait for the slowest target instead of the sum of all target timeouts.
    const probed = await Promise.all(targets.map(async (t) => ({
      target: t,
      probe: await httpProbe(t.url, timeoutMs),
    })));
    const results = probed.map(({ target, probe }) => ({
      name: target.name,
      url: target.url,
      critical: isCriticalTarget(target.name),
      ...probe,
    }));
    for (const { target, probe } of probed) {
      this.recordDiagnostic('check', {
        target: target.name, url: target.url, reason,
        critical: isCriticalTarget(target.name), ...runMeta, ...probe,
      }, profileName);
    }
    const okCount = results.filter(r => r.ok).length;
    const failedTargets = results.filter(r => !r.ok).map(r => r.name);
    const total = results.length || 1;
    const criticalResults = results.filter(r => r.critical);
    const criticalOk = criticalResults.filter(r => r.ok).length;
    const criticalTotal = criticalResults.length;
    const criticalMissing = CRITICAL_TARGETS.filter(name => !criticalResults.some(r => r.name === name));
    const failedCriticalTargets = criticalResults.filter(r => !r.ok).map(r => r.name);
    const nonCritical = results.filter(r => !r.critical);
    const nonCriticalOk = nonCritical.filter(r => r.ok).length;
    const nonCriticalTotal = nonCritical.length;
    const failedInformationalTargets = nonCritical.filter(r => !r.ok).map(r => r.name);
    // A single dead edge (DNS rotation sometimes hands out a blackholed
    // Google/Cloudflare IP) must not look like a blocked provider and restart
    // winws. Require every critical target to be probed and all but one to
    // respond 2xx, plus enough informational targets.
    const criticalOkRequired = Math.max(0, CRITICAL_TARGETS.length - 1);
    const overallOk = criticalMissing.length === 0 && criticalOk >= criticalOkRequired && nonCriticalOk >= Math.ceil(nonCriticalTotal * 0.6);
    const tgStatus = await this.tg.status(settings.tgProxy || { host:'127.0.0.1', port:1080, secret:'' });
    const check = {
      ts: new Date().toISOString(),
      reason,
      ...runMeta,
      overallOk,
      okCount, total,
      criticalOk, criticalTotal, criticalMissing,
      nonCriticalOk, nonCriticalTotal,
      failedTargets,
      failedCriticalTargets,
      failedInformationalTargets,
      results,
      telegram: { running: tgStatus.running, reachable: tgStatus.reachable },
    };
    this.lastCheck = check;
    this.recordDiagnostic('check_summary', {
      reason,
      ...runMeta,
      overallOk,
      okCount,
      total,
      criticalOk,
      criticalTotal,
      criticalMissing,
      nonCriticalOk,
      nonCriticalTotal,
      failedTargets,
      failedCriticalTargets,
      failedInformationalTargets,
      telegramRunning: !!tgStatus.running,
      telegramReachable: !!tgStatus.reachable,
    }, profileName);
    if (!overallOk) {
      this.storage.log('warn', 'Quick check failed targets', {
        reason, ...runMeta, ok: `${okCount}/${total}`,
        criticalOk, criticalTotal, failedCriticalTargets, failedInformationalTargets,
      });
    } else if (failedTargets.length) {
      // Informational targets (DiscordMedia 401 and friends) and the one
      // tolerated flaky critical edge fail regularly without saying anything
      // about the active profile. Keep them visible in the event feed but out
      // of warning logs and auto-switch decisions.
      this.storage.log('info', 'Quick check tolerated target failures', {
        reason, ...runMeta, failedTargets, failedInformationalTargets,
      });
    }
    // update stats
    const stats = this.storage.loadStats();
    stats.targets = stats.targets || {};
    for (const r of results) {
      const st = stats.targets[r.name] || { ok: 0, fail: 0 };
      if (r.ok) st.ok++; else st.fail++;
      st.last = r.ok ? 'ok' : 'fail';
      st.lastTs = check.ts;
      stats.targets[r.name] = st;
    }
    stats.lastCheck = { ts: check.ts, overallOk, okCount, total };
    this.storage.saveStats(stats);
    this.storage.appendEvent({ type: 'check', ...check });
    this.emit('check', check);
    return check;
  }

  scoreProfile(profileName, stats) {
    const p = (stats.profiles || {})[profileName] || {};
    const success = p.success || 0;
    const fail = p.fail || 0;
    const total = success + fail;
    const rate = total ? success / total : 0.5;
    const recencyBonus = p.lastSuccessTs ? Math.max(0, 1 - (Date.now() - Date.parse(p.lastSuccessTs)) / (7*24*3600*1000)) * 0.2 : 0;
    return rate + recencyBonus;
  }

  readMatrixRows() {
    if (this.storage && typeof this.storage.readRecentDiagnostics === 'function') {
      return this.storage.readRecentDiagnostics(MATRIX_ROWS);
    }
    return [];
  }

  scoreMatrixProfile(row, legacyScore = 0, now = Date.now()) {
    // Profiles without matrix data stay reachable but always rank below tested ones.
    if (!row || !row.tested) return Math.max(0, Number(legacyScore) || 0);
    const currentOk = Object.values(row.cells).filter(c => c && c.ok).length;
    const parsedTs = row.lastTs ? Date.parse(row.lastTs) : NaN;
    const ageDays = Number.isFinite(parsedTs)
      ? Math.max(0, (now - parsedTs) / (24 * 3600 * 1000))
      : 7;
    const freshness = Math.max(0, 1 - ageDays / 7);
    return 1e6 + row.criticalOk * 1e4 + currentOk * 10 + freshness;
  }

  rankCandidates(settings) {
    const all = listProfiles(this.runtimeDir);
    const matrix = buildProfileMatrix({
      rows: this.readMatrixRows(),
      profiles: all,
      targets: normalizeHealthTargets(settings.healthTargets),
    });
    const stats = this.storage.loadStats();
    const profileStats = stats.profiles || {};
    const byName = new Map(matrix.profiles.map(p => [p.name, p]));
    const eligible = all.filter(name => !isInvalidProfile(profileStats[name]));
    const ranked = eligible.map(name => {
      const failedRecently = recentlyFailed(profileStats[name]);
      let score = this.scoreMatrixProfile(byName.get(name), this.scoreProfile(name, stats));
      // Recently failed profiles stay available for manual use but go behind
      // untested exploration in passive mode so the same three never cycle.
      if (failedRecently) score = -1;
      return { name, score, tested: !!(byName.get(name) && byName.get(name).tested), failedRecently };
    }).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.name === settings.lastGoodProfile) return -1;
      if (b.name === settings.lastGoodProfile) return 1;
      return a.name.localeCompare(b.name);
    });
    const count = Math.max(1, Number(settings.candidateCount) || 3);
    return ranked.slice(0, count);
  }

  getCandidates(settings) {
    return this.rankCandidates(settings).map(x => x.name);
  }

  async applyProfile(profileName, settings) {
    const profilePath = require('path').join(this.runtimeDir, profileName);
    const parsed = parseProfile(profilePath, this.runtimeDir);
    let res;
    if (settings.winwsMode === 'service') {
      await this.winws.stopUser();
      res = await this.service.installService(profileName, parsed);
      if (!res.ok) {
        res = await this.service.startService();
      }
    } else {
      try { await this.service.stopService(); } catch {}
      await this.winws.stopUser();
      res = await this.winws.startUser(profileName, parsed);
    }
    if (res && res.ok) {
      // The process is only started here. Persisting activeProfile is deferred
      // to autoSwitch's post-check commit so an unverified candidate can never
      // overwrite the user's locked or last good profile.
      this.storage.log('info', 'Applied profile', { profile: profileName, mode: settings.winwsMode });
    } else {
      if (looksInvalidApplyResult(res)) {
        const stats = this.storage.loadStats();
        markInvalidProfile(stats, profileName, res);
        this.storage.saveStats(stats);
        this.recordDiagnostic('profile_decision', {
          decision: 'invalid-profile', from: settings.activeProfile, to: profileName,
          reason: res && res.message, invalidReason: stats.profiles[profileName].invalidReason,
        });
      }
      this.storage.log('warn', 'Failed to apply profile', { profile: profileName, mode: settings.winwsMode, res });
    }
    return res;
  }

  async autoSwitch(reason, opts = {}) {
    const settings = this.storage.loadSettings();
    const ranked = this.rankCandidates(settings);
    if (!settings.autoSwitchEnabled && reason !== 'manual') {
      this.recordDiagnostic('profile_decision', { decision: 'skipped-disabled', reason, from: settings.activeProfile, candidates: ranked });
      return { ok: false, reason: 'auto-switch disabled' };
    }
    const now = Date.now();
    const cooldown = Math.max(60, Number(settings.cooldownSec)||600) * 1000;
    if (reason !== 'manual' && now - this.lastSwitchAt < cooldown) {
      this.storage.log('info', 'Auto-switch skipped (cooldown)', { reason });
      this.recordDiagnostic('profile_decision', { decision: 'skipped-cooldown', reason, from: settings.activeProfile, candidates: ranked, waitMs: cooldown - (now - this.lastSwitchAt) });
      return { ok: false, reason: 'cooldown' };
    }

    // Discord voice is protected: automatic switching can restart winws and cut audio.
    // Manual choices and explicit "Автоподбор сейчас" always win.
    if (reason !== 'manual' && !opts.force && this.voice && this.voice.isActive()) {
      this.storage.log('info', 'Auto-switch deferred: Discord voice active', { reason });
      this.storage.appendEvent({ type: 'switch_deferred', reason, cause: 'discord-voice-active' });
      this.emit('status', { message: 'Автопереключение отложено: идёт голос в Discord' });
      this.recordDiagnostic('profile_decision', { decision: 'deferred-voice', reason, from: settings.activeProfile, candidates: ranked });
      return { ok: false, reason: 'discord-voice-active' };
    }

    // User-priority: a manual selection is authoritative. Neither a background
    // degradation switch nor the explicit "Авто-подбор" button may replace it.
    if (settings.manualProfileLock) {
      this.storage.log('info', 'Auto-switch skipped: manual profile lock active', { reason, manualProfile: settings.manualProfile, activeProfile: settings.activeProfile });
      this.emit('status', { message: `Ручной профиль зафиксирован: ${settings.manualProfile || settings.activeProfile || 'unknown'}. Авто-подбор пропущен.` });
      this.recordDiagnostic('profile_decision', { decision: 'skipped-manual-lock', reason, from: settings.activeProfile, to: settings.manualProfile, candidates: ranked });
      return { ok: false, reason: 'manual-lock' };
    }

    const prev = settings.activeProfile;
    const rankedNames = ranked.map(x => x.name);
    const alternatives = rankedNames.filter(p => p !== prev);
    // A manual pick/auto-pick keeps the current profile first (re-applying it is
    // the cheapest, least disruptive option). A degradation switch is different:
    // the current profile already failed the check, so trying it first both hides
    // better candidates and can "succeed" on the same stale profile. Put it last
    // as a last-resort soft restart and try the ranked alternatives first.
    const candidates = (reason === 'degradation'
      ? [...alternatives, prev]
      : [prev, ...alternatives]).filter(Boolean);
    if (!candidates.length) {
      this.recordDiagnostic('profile_decision', { decision: 'no-candidates', reason, from: prev, candidates: ranked });
      return { ok: false, reason: 'no candidates' };
    }

    this.storage.log('warn', 'Starting auto-switch', { reason, from: prev, candidates, ranked });
    let lastApplied = null;
    for (const cand of candidates) {
      const liveSettings = this.storage.loadSettings();
      if (liveSettings.manualProfileLock) {
        this.storage.log('info', 'Auto-switch aborted: manual lock enabled during switch', { reason, manualProfile: liveSettings.manualProfile, candidate: cand });
        this.emit('status', { message: `Ручной lock включён: профиль ${liveSettings.manualProfile || liveSettings.activeProfile || 'unknown'} остаётся зафиксированным` });
        this.recordDiagnostic('profile_decision', { decision: 'skipped-manual-lock', reason, from: liveSettings.activeProfile, to: liveSettings.manualProfile, candidates: ranked });
        return { ok: false, reason: 'manual-lock' };
      }
      this.emit('status', { message: `Пробую профиль: ${cand}` });
      const applyStarted = Date.now();
      const applyRes = await this.applyProfile(cand, settings);
      const applyMs = Date.now() - applyStarted;
      if (!applyRes || !applyRes.ok) {
        this.storage.appendEvent({ type: 'switch_attempt', from: prev, to: cand, ok: false, applyRes });
        this.recordDiagnostic('profile_attempt', { from: prev, to: cand, ok: false, reason, applyMs, applyResult: { code: applyRes && applyRes.code, message: applyRes && applyRes.message } });
        const accessErr = applyRes && (applyRes.requiresAdmin || applyRes.code === 'EACCES' || applyRes.code === 'EPERM' || /Administrator|EACCES|access/i.test(String(applyRes.message || '')));
        if (accessErr) {
          this.lastSwitchAt = Date.now();
          this.storage.log('warn', 'Auto-switch stopped: admin/access required', { profile: cand, message: applyRes.message });
          this.emit('status', { message: 'Нужны права администратора для запуска winws/службы' });
          this.recordDiagnostic('profile_decision', { decision: 'admin-required', reason, from: prev, to: cand, candidates: ranked });
          return { ok: false, reason: 'admin-required', message: applyRes.message };
        }
        continue;
      }
      lastApplied = cand;
      await sleep(4500);
      const probeStarted = Date.now();
      const check = await this.probeOnce('post-switch');
      const probeMs = Date.now() - probeStarted;
      const stats = this.storage.loadStats();
      stats.profiles = stats.profiles || {};
      const ps = stats.profiles[cand] || { success: 0, fail: 0 };
      if (check.overallOk) {
        ps.success++; ps.lastSuccessTs = check.ts; stats.profiles[cand] = ps; this.storage.saveStats(stats);
        this.lastSwitchAt = Date.now();
        this.consecutiveFails = 0;
        // Re-read settings after the async apply/probe. A lock enabled during
        // the switch must win over the candidate that just passed its check.
        const latest = this.storage.loadSettings();
        if (latest.manualProfileLock) {
          const lockedProfile = latest.manualProfile || latest.activeProfile || prev;
          this.storage.log('warn', 'Auto-switch discarded: manual lock enabled during check', { reason, candidate: cand, manualProfile: lockedProfile });
          this.emit('status', { message: `Ручной lock включён: профиль ${lockedProfile || 'unknown'} остаётся зафиксированным` });
          this.recordDiagnostic('profile_decision', { decision: 'discarded-manual-lock', reason, from: prev, to: lockedProfile, candidate: cand, candidates: ranked });
          if (lockedProfile && lockedProfile !== cand) await this.applyProfile(lockedProfile, settings);
          return { ok: false, reason: 'manual-lock', profile: lockedProfile };
        }
        latest.activeProfile = cand;
        latest.lastGoodProfile = cand;
        this.storage.saveSettings(latest);
        this.lastSwitch = { ts: new Date().toISOString(), from: prev, to: cand, ok: true, reason };
        this.storage.appendEvent({ type: 'switch', from: prev, to: cand, ok: true, reason, check: { ok: check.overallOk, okCount: check.okCount, total: check.total } });
        this.storage.log('info', 'Auto-switch succeeded', { to: cand, reason });
        this.emit('status', { message: `Проверка профиля: ${cand}` });
        this.recordDiagnostic('profile_attempt', { from: prev, to: cand, ok: true, reason, applyMs, probeMs, postCheckOk: true, postCheckCount: `${check.okCount}/${check.total}` });
        this.recordDiagnostic('profile_decision', { decision: 'applied', reason, from: prev, to: cand, candidates: ranked });
        return { ok: true, profile: cand };
      } else {
        recordFailedProfile(stats, cand, check);
        this.storage.saveStats(stats);
        this.storage.appendEvent({ type: 'switch_attempt', from: prev, to: cand, ok: false, check: { ok: check.overallOk, failedTargets: check.failedTargets } });
        this.storage.log('warn', 'Candidate did not pass quick check', { cand, ok: `${check.okCount}/${check.total}`, failedTargets: check.failedTargets });
        this.recordDiagnostic('profile_attempt', { from: prev, to: cand, ok: false, reason, applyMs, probeMs, postCheckOk: false, postCheckCount: `${check.okCount}/${check.total}`, failedTargets: check.failedTargets });
      }
    }

    // The last tried candidate is still running even though its check failed.
    // Restore the previous profile so a bad profile is not left active.
    if (prev && lastApplied !== prev) {
      this.storage.log('warn', 'Rolling back to previous profile', { prev });
      await this.applyProfile(prev, settings);
      this.recordDiagnostic('profile_decision', { decision: 'rolled-back', reason, from: prev, to: prev, candidates: ranked });
    }
    this.lastSwitchAt = Date.now();
    this.recordDiagnostic('profile_decision', { decision: 'no-candidate-passed', reason, from: prev, candidates: ranked });
    return { ok: false, reason: 'no candidate passed' };
  }

  async tick(reason = 'interval') {
    if (!this.running || this.busy || this.paused) return;
    this.busy = true;
    try {
      if (this.voice) {
        try { await this.voice.check(); } catch (e) { this.storage.log('warn', 'Voice detection failed', { error: e.message }); }
      }
      if (typeof this.onVoiceChecked === 'function') {
        // A recovery run may have been deferred while voice was active. Give it
        // the first chance to run now that voice state is known; its own probe
        // makes this regular check redundant.
        const flushed = await this.onVoiceChecked();
        if (flushed && flushed.ran === true) return;
      }
      const settings = this.storage.loadSettings();
      const check = await this.probeOnce(reason);
      // Proxy can stay listening while its upstream is stuck in SYN_SENT.
      // Restart it after two consecutive degraded checks.
      try {
        if (this.tg && this.tg.ensureHealthy) {
          const tg = await this.tg.ensureHealthy();
          if (tg && tg.restarted) {
            this.storage.appendEvent({ type: 'tg_watchdog', health: tg.health, started: tg.started });
            this.emit('status', { message: 'TgWsProxy перезапущен: upstream не отвечал' });
          }
        }
      } catch (e) {
        this.storage.log('warn', 'TgWsProxy watchdog failed', { error: e.message });
      }
      const threshold = Math.max(1, Number(settings.failThreshold)||3);
      if (check.overallOk) {
        if (this.consecutiveFails) this.storage.log('info', 'Targets recovered', { afterFails: this.consecutiveFails });
        this.consecutiveFails = 0;
      } else {
        this.consecutiveFails += 1;
        this.storage.log('warn', 'Targets degraded', { consecutiveFails: this.consecutiveFails, ok: `${check.okCount}/${check.total}` });
      }
      if (this.consecutiveFails >= threshold) {
        if (typeof this.onDegraded === 'function') await this.onDegraded('degradation');
        else await this.autoSwitch('degradation');
        this.consecutiveFails = 0; // reset after attempt cycle
      }
    } catch (e) {
      this.storage.log('error', 'Monitor tick error', { error: e.message, stack: e.stack });
    } finally {
      this.busy = false;
    }
  }

  getSnapshot() {
    return { running: this.running, busy: this.busy, consecutiveFails: this.consecutiveFails, lastSwitchAt: this.lastSwitchAt, lastCheck: this.lastCheck };
  }
}

module.exports = { Monitor, httpProbe, pingHost };
