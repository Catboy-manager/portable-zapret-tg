const fs = require('fs');
const path = require('path');
const { redact, rotateIfNeeded } = require('./telemetry');
const { DEFAULT_HEALTH_TARGETS, normalizeHealthTargets } = require('./targets');
const { DEFAULT_ADAPTER_PATTERNS, DEFAULT_PROCESS_NAMES } = require('./vpn');

class Storage {
  constructor(baseDir) {
    this.baseDir = baseDir; // portable-zapret-tg root
    this.paths = {
      config: path.join(baseDir, 'config'),
      history: path.join(baseDir, 'history'),
      logs: path.join(baseDir, 'logs'),
      runtime: path.join(baseDir, 'runtime'),
    };
    for (const p of Object.values(this.paths)) fs.mkdirSync(p, { recursive: true });
    this.settingsFile = path.join(this.paths.config, 'settings.json');
    this.stateFile = path.join(this.paths.config, 'state.json');
    this.statsFile = path.join(this.paths.history, 'stats.json');
    this.eventsFile = path.join(this.paths.history, 'events.jsonl');
    this.logFile = path.join(this.paths.logs, 'app.log');
    this.diagnosticsFile = path.join(this.paths.history, 'diagnostics.jsonl');
    this.telemetryFile = path.join(this.paths.logs, 'telemetry.jsonl');
  }

  readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  writeJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  }

  getDefaultSettings() {
    return {
      autoSelect: true,
      autoSwitchEnabled: false,
      autoUpdate: true,
      autoUpdateCheckSec: 1800,
      autoFlowsealSync: true,
      telemetryEnabled: true,
      monitorIntervalSec: 120,
      probeTimeoutMs: 6000,
      failThreshold: 3,
      cooldownSec: 600,
      candidateCount: 3,
      winwsMode: 'user', // 'user' | 'service'
      tgAutoStart: true,
      tgProxy: { host: '127.0.0.1', port: 1080, secret: '' },
      lastGoodProfile: 'general (SIMPLE FAKE).bat',
      activeProfile: null,
      manualProfileLock: false,
      manualProfile: null,
      healthTargets: DEFAULT_HEALTH_TARGETS,
      vpnPause: {
        mode: 'auto', // 'auto' pauses the bypass while a VPN tunnel is up
        adapters: [...DEFAULT_ADAPTER_PATTERNS],
        processes: [...DEFAULT_PROCESS_NAMES],
        pauseDelaySec: 15,
        resumeDelaySec: 120,
      },
    };
  }

  normalizeSettings(raw) {
    const d = this.getDefaultSettings();
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      ...d,
      ...s,
      // Profiles never switch on their own and manual locks are retired.
      autoSwitchEnabled: false,
      manualProfileLock: false,
      manualProfile: null,
      tgProxy: { ...d.tgProxy, ...(s.tgProxy || {}) },
      vpnPause: { ...d.vpnPause, ...(s.vpnPause || {}) },
      healthTargets: normalizeHealthTargets(s.healthTargets === undefined ? d.healthTargets : s.healthTargets),
    };
  }

  loadSettings() {
    return this.normalizeSettings(this.readJson(this.settingsFile, {}));
  }
  saveSettings(settings) {
    const normalized = this.normalizeSettings(settings);
    this.writeJson(this.settingsFile, normalized);
    return normalized;
  }

  loadState() { return this.readJson(this.stateFile, { running: false }); }
  saveState(state) { this.writeJson(this.stateFile, state); }

  loadStats() { return this.readJson(this.statsFile, { profiles: {}, targets: {} }); }
  saveStats(stats) { this.writeJson(this.statsFile, stats); }

  appendEvent(event) {
    const safe = redact({ ts: new Date().toISOString(), ...event });
    const line = JSON.stringify(safe) + '\n';
    fs.appendFileSync(this.eventsFile, line, 'utf8');
  }

  log(level, message, meta) {
    const ts = new Date().toISOString();
    const safeMeta = meta ? redact(meta) : null;
    const line = `[${ts}] [${level}] ${redact(message)}${safeMeta ? ' ' + JSON.stringify(safeMeta) : ''}\n`;
    try { fs.appendFileSync(this.logFile, line, 'utf8'); rotateIfNeeded(this.logFile); } catch {}
    this.appendEvent({ type: 'log', level, message, meta: safeMeta });
    return { ts, level, message, meta: safeMeta };
  }

  readRecentLogs(maxLines = 300) {
    try {
      const text = fs.readFileSync(this.logFile, 'utf8');
      const lines = text.trimEnd().split(/\r?\n/);
      return lines.slice(-maxLines);
    } catch { return []; }
  }

  readEvents(max = 500) {
    try {
      const text = fs.readFileSync(this.eventsFile, 'utf8');
      const lines = text.trimEnd().split(/\r?\n/).filter(Boolean);
      return lines.slice(-max).map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } });
    } catch { return []; }
  }

  recordDiagnostics(row) {
    const safe = redact({ ts: new Date().toISOString(), ...row });
    try {
      fs.appendFileSync(this.diagnosticsFile, JSON.stringify(safe) + '\n', 'utf8');
      rotateIfNeeded(this.diagnosticsFile);
    } catch {}
    return safe;
  }

  recordTelemetry(scope, event) {
    if (this.loadSettings().telemetryEnabled === false) return null;
    const safe = redact({ ts: new Date().toISOString(), scope, ...event });
    try {
      fs.appendFileSync(this.telemetryFile, JSON.stringify(safe) + '\n', 'utf8');
      rotateIfNeeded(this.telemetryFile);
    } catch {}
    return safe;
  }

  readRecentDiagnostics(max = 300) {
    return this.readJsonLines(this.diagnosticsFile, max);
  }

  readRecentTelemetry(max = 300) {
    return this.readJsonLines(this.telemetryFile, max);
  }

  readJsonLines(file, max) {
    try {
      const texts = [];
      for (const candidate of [file, `${file}.1`, `${file}.2`, `${file}.3`]) {
        try { texts.push(fs.readFileSync(candidate, 'utf8')); } catch {}
      }
      if (!texts.length) return [];
      const rows = texts
        .join('\n')
        .trimEnd()
        .split(/\r?\n/)
        .filter(Boolean)
        .map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } });
      rows.sort((a, b) => String((a && a.ts) || '').localeCompare(String((b && b.ts) || '')));
      return rows.slice(-max);
    } catch { return []; }
  }
}

module.exports = { Storage };
