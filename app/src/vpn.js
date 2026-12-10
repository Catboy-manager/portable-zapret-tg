//! VPN coexistence: pause the bypass while a VPN tunnel is up.
//!
//! WinDivert intercepts every packet on the machine, including the tunneled
//! traffic of TUN-mode VPN clients (WireGuard, Clash/mihomo, sing-box, ...),
//! which breaks those tunnels. While a configured VPN adapter or process is
//! active, the bypass is stopped and the monitor paused; once the VPN has been
//! gone for a while, the previous profile is applied back. A profile the user
//! applied manually during the pause is never overridden.

const { spawn } = require('child_process');

const DEFAULT_ADAPTER_PATTERNS = [
  'wireguard', 'wintun', 'clash', 'mihomo', 'sing-box', 'singbox',
  'tun2socks', 'openvpn', 'tap-windows', 'koala',
];
const DEFAULT_PROCESS_NAMES = [
  'wireguard', 'openvpn', 'sing-box', 'clash', 'clash-meta', 'mihomo', 'wiresock', 'koala',
];

/// One PowerShell round-trip that returns every adapter and the full list of
/// running processes with their session id. Matching happens in JS, so
/// configured names are substrings: «koala» finds `koala-clash` /
/// `koala-mihomo`, which exact `Get-Process -Name koala` would never match.
/// Session 0 means a Windows service: Koala's auto-start service and the core
/// it spawns live there, so they must not keep the bypass paused forever.
function detectCommand() {
  return [
    '$ErrorActionPreference="SilentlyContinue"',
    '$a=Get-NetAdapter|ForEach-Object{@{name=[string]$_.Name;desc=[string]$_.InterfaceDescription;status=[string]$_.Status}}',
    '$p=Get-Process|ForEach-Object{@{name=[string]$_.Name;session=[int]$_.SessionId}}',
    '@{adapters=$a;processes=$p}|ConvertTo-Json -Depth 3 -Compress',
  ].join(';');
}

/// Normalise one configured process name to a lowercase substring.
function processPattern(name) {
  return String(name).replace(/\.exe$/i, '').trim().toLowerCase();
}

function asArray(v) {
  if (v === null || v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/// True when the adapter is up and its name or description matches one of the
/// patterns. Matching is a plain substring over `name + description`, so both
/// «WireGuard» and «Wintun Userspace Tunnel» hit the same pattern.
function adapterMatches(adapter, patterns) {
  const status = String(adapter.status || '').toLowerCase();
  if (status && status !== 'up') return false;
  const hay = `${adapter.name || ''} ${adapter.desc || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

async function defaultRun(command) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
      windowsHide: true,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('VPN detection timed out'));
    }, 20000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) return reject(new Error(`VPN detection exited ${code}: ${err.trim().slice(0, 200)}`));
      resolve({ stdout: out, stderr: err });
    });
  });
}

/// One OS round-trip: adapters plus which of the configured VPN processes run.
async function detectVpn(options = {}) {
  const run = options.run || defaultRun;
  if (options.platform !== undefined && options.platform !== 'win32') {
    return { active: false, matches: [], adapters: [], processes: [], checkedAt: new Date().toISOString(), unsupported: true };
  }
  const patterns = (options.adapterPatterns && options.adapterPatterns.length)
    ? options.adapterPatterns
    : DEFAULT_ADAPTER_PATTERNS;
  const processNames = (options.processNames && options.processNames.length)
    ? options.processNames
    : DEFAULT_PROCESS_NAMES;
  const { stdout } = await run(detectCommand());
  let raw;
  try { raw = JSON.parse(stdout); } catch {
    throw new Error('VPN detection returned no JSON');
  }
  const adapters = asArray(raw.adapters).filter((a) => a && typeof a === 'object');
  const patternsByName = processNames.map(processPattern).filter(Boolean);
  const running = asArray(raw.processes).map((p) => {
    if (p && typeof p === 'object') return { name: String(p.name || ''), session: Number(p.session) };
    return { name: String(p), session: null };
  });
  const processes = [...new Set(running
    .filter((p) => p.name)
    // Session 0 is a service, not a user-facing VPN client. Its TUN adapter
    // (if any) still matches below, so real tunnels are not lost.
    .filter((p) => p.session === null || p.session !== 0)
    .filter((p) => {
      const hay = p.name.toLowerCase();
      return patternsByName.some((q) => hay.includes(q));
    })
    .map((p) => p.name))];
  const hits = [];
  for (const a of adapters) {
    if (adapterMatches(a, patterns)) hits.push(`adapter:${a.name || a.desc || '?'}`);
  }
  for (const p of processes) hits.push(`process:${p}`);
  return {
    active: hits.length > 0,
    matches: hits,
    adapters: adapters.length,
    processes,
    checkedAt: new Date().toISOString(),
  };
}

/// Reoccuring watcher. Ticks are driven by the caller (or `start()`); every
/// tick re-reads settings, so changing `vpnPause` in the UI applies at once.
class VpnWatcher {
  constructor(storage, hooks, options = {}) {
    this.storage = storage;
    this.hooks = hooks || {};
    this.intervalMs = Number(options.intervalMs) || 30000;
    this.run = options.run; // injectable detection runner (tests)
    this.timer = null;
    this.ticking = false;
    this.hitStreak = 0;
    this.missStreak = 0;
    this.pausedByUs = false;
    this.prevProfile = null;
    this.last = { active: false, matches: [], checkedAt: null, error: null };
  }

  settings() {
    const s = (this.hooks.getSettings ? this.hooks.getSettings() : {}) || {};
    const vp = (s.vpnPause && typeof s.vpnPause === 'object') ? s.vpnPause : {};
    return {
      mode: vp.mode === 'off' ? 'off' : 'auto',
      adapters: Array.isArray(vp.adapters) ? vp.adapters.map(String).filter(Boolean) : [],
      processes: Array.isArray(vp.processes) ? vp.processes.map(String).filter(Boolean) : [],
      pauseDelaySec: Number(vp.pauseDelaySec) || 15,
      resumeDelaySec: Number(vp.resumeDelaySec) || 120,
    };
  }

  snapshot() {
    const mode = this.settings().mode;
    return {
      state: this.pausedByUs ? 'paused' : (mode === 'off' ? 'off' : 'watching'),
      active: !!this.last.active,
      matches: this.last.matches,
      checkedAt: this.last.checkedAt,
      error: this.last.error,
      pausedByUs: this.pausedByUs,
      prevProfile: this.prevProfile,
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  async tick() {
    if (this.ticking) return { action: 'skipped' };
    this.ticking = true;
    try {
      const cfg = this.settings();
      if (cfg.mode === 'off') {
        this.hitStreak = 0;
        this.missStreak = 0;
        if (this.pausedByUs) await this.resume('vpn pause disabled');
        this.last = { ...this.last, active: false, matches: [], checkedAt: new Date().toISOString() };
        return { action: 'watching-off' };
      }
      let detection;
      try {
        detection = await detectVpn({
          run: this.run,
          adapterPatterns: cfg.adapters,
          processNames: cfg.processes,
        });
        this.last.error = null;
      } catch (e) {
        this.last.error = e.message;
        this.storage.log('warn', 'VPN detection failed', { error: e.message });
        return { action: 'none' };
      }
      this.last = {
        active: detection.active,
        matches: detection.matches,
        checkedAt: detection.checkedAt,
        error: null,
      };
      // Streaks keep counting during a full profile run; only the actions are
      // deferred, so the pause fires right after the run if the VPN is still up.
      if (detection.active) {
        this.missStreak = 0;
        this.hitStreak += 1;
      } else {
        this.hitStreak = 0;
        if (this.pausedByUs) this.missStreak += 1;
      }
      if (this.hooks.isBusy && this.hooks.isBusy()) return { action: 'deferred' };
      if (detection.active) {
        if (!this.pausedByUs && this.hitStreak * this.intervalMs >= cfg.pauseDelaySec * 1000) {
          await this.pause(detection);
        }
      } else if (this.pausedByUs && this.missStreak * this.intervalMs >= cfg.resumeDelaySec * 1000) {
        await this.resume('vpn gone');
      }
      return { action: this.pausedByUs ? 'paused' : 'watching' };
    } finally {
      this.ticking = false;
    }
  }

  async pause(detection) {
    const settings = (this.hooks.getSettings ? this.hooks.getSettings() : {}) || {};
    this.pausedByUs = true;
    this.missStreak = 0;
    this.prevProfile = settings.activeProfile || settings.lastGoodProfile || null;
    try { if (this.hooks.monitorPause) this.hooks.monitorPause(); } catch {}
    let stopped = null;
    try { stopped = await this.hooks.stopBypass(); } catch (e) { stopped = { ok: false, error: e.message }; }
    this.storage.log('warn', 'VPN detected — bypass paused', {
      matches: detection.matches,
      profile: this.prevProfile,
      stopOk: !stopped || stopped.ok !== false,
      stopError: stopped && stopped.error ? stopped.error : undefined,
    });
    this.storage.appendEvent({ type: 'vpn_pause', matches: detection.matches, profile: this.prevProfile });
  }

  async resume(reason) {
    const settings = (this.hooks.getSettings ? this.hooks.getSettings() : {}) || {};
    this.pausedByUs = false;
    this.hitStreak = 0;
    this.missStreak = 0;
    try { if (this.hooks.monitorResume) this.hooks.monitorResume(); } catch {}
    const wanted = this.prevProfile;
    this.prevProfile = null;
    if (wanted && settings.activeProfile && settings.activeProfile !== wanted) {
      this.storage.log('info', 'VPN gone — keeping the profile chosen during the pause', {
        pausedProfile: wanted,
        activeProfile: settings.activeProfile,
      });
    } else if (wanted) {
      try {
        const r = await this.hooks.resumeBypass(wanted);
        this.storage.log('info', 'VPN gone — bypass restored', { profile: wanted, ok: !!(r && r.ok) });
      } catch (e) {
        this.storage.log('warn', 'VPN gone — failed to restore bypass', { profile: wanted, error: e.message });
      }
    }
    this.storage.appendEvent({ type: 'vpn_resume', reason, profile: wanted });
  }
}

module.exports = {
  VpnWatcher,
  detectVpn,
  adapterMatches,
  detectCommand,
  DEFAULT_ADAPTER_PATTERNS,
  DEFAULT_PROCESS_NAMES,
};
