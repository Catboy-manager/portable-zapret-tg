const https = require('https');
const http = require('http');
const { exec } = require('./winws');
const { readTargets } = require('./profiles');
const { CRITICAL_TARGETS, DEFAULT_HEALTH_TARGETS, normalizeHealthTargets, isCriticalTarget } = require('./targets');

// YouTube answer headers are ~18 KB, above Node's 16 KB default limit. Without
// a larger limit every YouTube probe fails with HPE_HEADER_OVERFLOW and the
// monitor wrongly treats a healthy profile as degraded.
const PROBE_MAX_HEADER_SIZE = 256 * 1024;
// Connecting by hostname (instead of a manually resolved IP) keeps WinDivert
// hostlist matching and Node's Happy Eyeballs working the same way as a browser.
// Raw-IP probes with fake-TLS desync profiles produced false negatives and
// triggered endless full-profile test runs. One retry with a fresh DNS
// lookup covers rotating/blackholed Google and Cloudflare edges.
const PROBE_RETRY_MIN_MS = 1200;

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

    const attempt = (budgetMs) => new Promise((done) => {
      if (settled) return done(null);
      const remaining = started + limitMs - Date.now();
      if (remaining <= 0) return done(null);
      const attemptMs = Math.min(budgetMs, remaining);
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
          host: hostname,
          port,
          path,
          timeout: attemptMs,
          maxHeaderSize: PROBE_MAX_HEADER_SIZE,
          autoSelectFamily: true,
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
      let last = await attempt(limitMs);
      if (settled) return;
      // An HTTP response is definitive: another edge would answer the same.
      if (last && last.status !== undefined) return finish(last);
      const remaining = started + limitMs - Date.now();
      if (remaining >= PROBE_RETRY_MIN_MS) {
        last = await attempt(remaining);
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
  constructor({ runtimeDir, storage, winws, service, tg, emit, voice, admin }) {
    this.runtimeDir = runtimeDir;
    this.storage = storage;
    this.admin = admin || null;
    this.winws = winws;
    this.service = service;
    this.tg = tg;
    this.emit = emit || (()=>{});
    this.voice = voice;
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
      // of warning logs.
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

  async tick(reason = 'interval') {
    if (!this.running || this.busy || this.paused) return;
    this.busy = true;
    try {
      if (this.voice) {
        try { await this.voice.check(); } catch (e) { this.storage.log('warn', 'Voice detection failed', { error: e.message }); }
      }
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
      // Monitoring only observes and reports; it never switches profiles.
      if (check.overallOk) {
        if (this.consecutiveFails) this.storage.log('info', 'Targets recovered', { afterFails: this.consecutiveFails });
        this.consecutiveFails = 0;
      } else {
        this.consecutiveFails += 1;
        this.storage.log('warn', 'Targets degraded', { consecutiveFails: this.consecutiveFails, ok: `${check.okCount}/${check.total}` });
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
