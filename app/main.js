const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const { app, BrowserWindow, ipcMain, Menu, screen } = require('electron');
const { shouldElevate, buildElevateCommand, buildDetachedPowerShellSpawn } = require('./main-helpers');
const { Storage } = require('./src/storage');
const { listProfiles, parseProfile, ensureUserLists, readGameFilter } = require('./src/profiles');
const { WinwsManager, isAdmin } = require('./src/winws');
const service = require('./src/service');
const { TgProxyManager } = require('./src/tgproxy');
const { Monitor } = require('./src/monitor');
const { VoiceDetector } = require('./src/voice');
const { VpnWatcher } = require('./src/vpn');
const { redact, systemInfo } = require('./src/telemetry');
const { buildProfileMatrix, runFullSelection, createRunToken, MATRIX_ROWS } = require('./src/profile-matrix');
const { normalizeHealthTargets } = require('./src/targets');
const { compareVersions, parseLatestRelease, fetchJsonWithRetry, shouldAutoUpdate, verifySha256, planUpdate, removeDirNative, createStagingDir, buildApplyScript } = require('./src/updater');
const flowseal = require('./src/flowseal');

Menu.setApplicationMenu(null);
app.setName('ZapretTG');

function windowIconPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'icon.ico')
    : path.join(__dirname, 'build', 'icon.ico');
}

const BASE_DIR = app.isPackaged
  ? path.dirname(process.execPath)
  : path.resolve(__dirname, '..'); // portable-zapret-tg root (or folder next to exe when packaged)
const RUNTIME_DIR = path.join(BASE_DIR, 'runtime');
const RELEASES_URL = 'https://api.github.com/repos/Catboy-manager/portable-zapret-tg/releases/latest';
const UPDATES_DIR = path.join(BASE_DIR, '.updates');
const MAX_UPDATE_BYTES = 300 * 1024 * 1024;

let mainWindow = null;
const storage = new Storage(BASE_DIR);
const winws = new WinwsManager(RUNTIME_DIR, storage);
const tg = new TgProxyManager(RUNTIME_DIR, storage);
const voice = new VoiceDetector({});
// Created inside the !elevating branch below: its hooks reference async
// functions declared there, and block-level async declarations are not visible
// from the outer scope.
let vpnWatcher = null;
let monitor = null;
let runToken = null;
let settingsRestartPending = false;
let updateState = {
  phase: 'idle', currentVersion: app.getVersion(), latestVersion: null,
  available: false, checkedAt: null, error: null, staged: false,
};
let updateInfo = null;
let stagedDir = null;

let flowsealState = {
  phase: 'idle',
  installedVersion: null,
  latestVersion: null,
  available: false,
  checkedAt: null,
  error: null,
  plan: null,
  summary: null,
  assetName: null,
};
let flowsealInfo = null;
let flowsealStaging = null;

function isAdminSync() {
  try {
    execFileSync('net.exe', ['session'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function spawnPowerShellDetached(params, deps) {
  const spawnImpl = (deps && deps.spawn) || spawn;
  const spec = buildDetachedPowerShellSpawn(params);
  return spawnImpl(spec.file, spec.args, spec.options);
}

const elevating = process.platform === 'win32' && shouldElevate(isAdminSync(), process.argv);
if (elevating) {
  const childArgs = app.isPackaged ? ['--elevated'] : [__dirname, '--elevated'];
  const cmd = buildElevateCommand(process.execPath, childArgs);
  try {
    storage.log('info', 'Requesting administrator rights (UAC)', { command: cmd });
    const child = spawnPowerShellDetached({ command: cmd });
    child.on('error', (err) => {
      try { storage.log('error', 'Elevation helper spawn failed', { error: err && err.message ? err.message : String(err) }); } catch {}
    });
    child.unref();
  } catch (e) {
    storage.log('error', 'Failed to request administrator rights', { error: e.message });
  }
  app.quit();
} else {

function emit(channel, data) {
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data); } catch {}
}

function registerHandler(channel, handler) {
  ipcMain.handle(channel, async (...args) => {
    const started = Date.now();
    try {
      const result = await handler(...args);
      storage.recordTelemetry('ipc', { channel, ms: Date.now() - started, ok: true });
      return result;
    } catch (e) {
      storage.recordTelemetry('ipc', {
        channel, ms: Date.now() - started, ok: false,
        errorCode: e && e.code ? e.code : 'NO_CODE',
        error: e && e.message ? e.message : String(e),
      });
      throw e;
    }
  });
}

function getProfiles() {
  return listProfiles(RUNTIME_DIR);
}

// getStatus is polled every 12 s and attached to the result of every action,
// and several of its inputs spawn processes or hit the disk. Short-lived
// caches keep the poll light; mutating handlers drop the cache so their own
// freshly returned status is accurate.
const statusCache = new Map();
function cachedStatus(key, ttlMs, build) {
  const now = Date.now();
  const hit = statusCache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value;
  const value = Promise.resolve().then(build);
  statusCache.set(key, { at: now, value });
  value.catch(() => statusCache.delete(key));
  return value;
}
function invalidateStatusCache() {
  statusCache.clear();
}

async function getStatus() {
  const settings = storage.loadSettings();
  const profiles = await cachedStatus('profiles', 10 * 1000, () => getProfiles());
  const admin = await cachedStatus('admin', 30 * 1000, () => isAdmin());
  const winwsStatus = await cachedStatus('winws', 5 * 1000, () => winws.status());
  const svc = await cachedStatus('service', 30 * 1000, () => service.queryService());
  const svcStrategy = await cachedStatus('svcStrategy', 30 * 1000, () => service.getInstalledStrategy());
  const tgCfg = settings.tgProxy || { host: '127.0.0.1', port: 1080, secret: '' };
  const tgStatus = await cachedStatus(`tg:${tgCfg.host}:${tgCfg.port}`, 5 * 1000, () => tg.status(tgCfg));
  const stats = await cachedStatus('stats', 10 * 1000, () => storage.loadStats());
  const mon = monitor ? monitor.getSnapshot() : { running: false };
  let targets = [];
  try {
    targets = (await cachedStatus('targets', 30 * 1000, () => require('./src/profiles').readTargets(RUNTIME_DIR)))
      .filter(t => t.type === 'http').map(t => ({ name: t.name, url: t.url }));
  } catch {}
  const gameFilter = await cachedStatus('gameFilter', 30 * 1000, () => readGameFilter(RUNTIME_DIR));
  const diagnosticsRows = await cachedStatus('diagnostics', 5 * 1000, () => storage.readRecentDiagnostics(MATRIX_ROWS));
  return {
    baseDir: BASE_DIR,
    runtimeDir: RUNTIME_DIR,
    isAdmin: admin,
    settings,
    profiles,
    targets,
    winws: winwsStatus,
    service: { ...svc, strategy: svcStrategy },
    telegram: tgStatus,
    monitor: mon,
    vpn: vpnWatcher.snapshot(),
    voice: voice.snapshot(),
    stats,
    invalidProfiles: Object.entries(stats.profiles || {})
      .filter(([, p]) => p && p.invalid === true)
      .map(([name]) => name),
    gameFilter,
    diagnostics: diagnosticsRows,
    profileMatrix: buildProfileMatrix({
      rows: diagnosticsRows,
      profiles,
      targets: normalizeHealthTargets(settings.healthTargets),
    }),
    telemetry: { enabled: settings.telemetryEnabled !== false, file: storage.telemetryFile },
    update: { ...updateState },
    flowseal: { ...flowsealState, installedVersion: flowsealState.installedVersion || flowseal.readInstalledVersion(RUNTIME_DIR) },
  };
}

async function applyProfile(profileName, opts) {
  opts = opts || {};
  const settings = storage.loadSettings();
  if (!profileName) throw new Error('profileName required');
  ensureUserLists(RUNTIME_DIR);
  const profilePath = path.join(RUNTIME_DIR, profileName);
  const parsed = parseProfile(profilePath, RUNTIME_DIR);
  let result;
  if (settings.winwsMode === 'service') {
    await winws.stopUser();
    result = await service.installService(profileName, parsed);
  } else {
    try { await service.stopService(); } catch {}
    await winws.stopUser();
    result = await winws.startUser(profileName, parsed);
  }
  if (result && result.ok) {
    settings.activeProfile = profileName;
    settings.lastGoodProfile = profileName;
    storage.saveSettings(settings);
    storage.log('info', 'Profile applied', { profileName, mode: settings.winwsMode, manual: opts.manual !== false });
  } else {
    storage.log('warn', 'Profile apply failed', { profileName, mode: settings.winwsMode, result, manual: opts.manual !== false });
  }
  invalidateStatusCache();
  return { ok: !!(result && result.ok), result, status: await getStatus() };
}

// Starts winws/service for a profile during a full test run without writing
// activeProfile or lastGoodProfile to settings.
async function applyProfileTransient(profileName, settingsOverride = null) {
  const settings = settingsOverride || storage.loadSettings();
  if (!profileName) throw new Error('profileName required');
  ensureUserLists(RUNTIME_DIR);
  const parsed = parseProfile(path.join(RUNTIME_DIR, profileName), RUNTIME_DIR);
  let result;
  if (settings.winwsMode === 'service') {
    await winws.stopUser();
    result = await service.installService(profileName, parsed);
  } else {
    try { await service.stopService(); } catch {}
    await winws.stopUser();
    result = await winws.startUser(profileName, parsed);
  }
  storage.log('info', 'Transient profile applied for test run', { profileName, mode: settings.winwsMode, ok: !!(result && result.ok) });
  return { ok: !!(result && result.ok), result };
}

async function stopBypass() {
  try {
    const settings = storage.loadSettings();
    let res1 = { ok: true }, res2 = { ok: true };
    try { res1 = await winws.stopUser(); } catch (e) { res1 = { ok:false, error:e.message }; }
    if (settings.winwsMode === 'service') {
      try { res2 = await service.stopService(); } catch (e) { res2 = { ok:false, error:e.message }; }
    }
    try { storage.log('info', 'Bypass stopped', { mode: settings.winwsMode, userOk: res1 && res1.ok, userError: res1 && res1.error, serviceOk: res2 && res2.ok }); } catch {}
    invalidateStatusCache();
    let status = null;
    try { status = await getStatus(); } catch (e) { try { storage.log('warn', 'Status after bypass stop failed', { error: e.message }); } catch {} }
    return { ok: !!(res1 && res1.ok !== false && res2 && res2.ok !== false), user: res1, service: res2, status };
  } catch (e) {
    try { storage.log('warn', 'Bypass stop failed', { error: e.message }); } catch {}
    return { ok: false, error: e.message };
  }
}

// While a VPN tunnel is up, WinDivert breaks it: stop the bypass, pause the
// monitor, and start the active profile back once the VPN has been gone.
vpnWatcher = new VpnWatcher(storage, {
  getSettings: () => storage.loadSettings(),
  stopBypass: () => stopBypass(),
  resumeBypass: (profile) => applyProfile(profile, { manual: false }),
  monitorPause: () => { if (monitor) monitor.pause('VPN'); },
  monitorResume: () => { if (monitor) monitor.resume('VPN gone'); },
  isBusy: () => !!runToken,
});

let boundsTimer = null;

function recordWindow(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const b = mainWindow.getBounds();
  let scaleFactor = 1;
  try { scaleFactor = screen.getDisplayMatching(b).scaleFactor || 1; } catch {}
  storage.recordTelemetry('window', { event, width: b.width, height: b.height, x: b.x, y: b.y, scaleFactor });
}

function scheduleWindowBounds() {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => recordWindow('bounds'), 300);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 980,
    minHeight: 700,
    title: 'Zapret + TG Proxy (Portable)',
    icon: windowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  mainWindow.on('resize', scheduleWindowBounds);
  mainWindow.on('move', scheduleWindowBounds);
  mainWindow.on('focus', () => recordWindow('focus'));
  mainWindow.on('close', () => recordWindow('close'));
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function setUpdateState(patch, message) {
  updateState = { ...updateState, ...patch };
  emit('update-progress', { ...updateState, message: message || '' });
}

function runCommand(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${path.basename(file)} failed (${code}): ${err.trim().slice(0, 400)}`));
    });
  });
}

async function checkForUpdates() {
  stagedDir = null;
  setUpdateState({ phase: 'checking', error: null });
  try {
    const info = parseLatestRelease(await fetchJsonWithRetry(fetch, RELEASES_URL, {
      headers: { 'User-Agent': 'ZapretTG-Updater', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    }));
    const available = compareVersions(info.version, app.getVersion()) > 0;
    updateInfo = info;
    updateState = {
      ...updateState,
      phase: available ? 'available' : 'current',
      latestVersion: info.version,
      available,
      checkedAt: new Date().toISOString(),
      error: null,
      staged: false,
    };
    emit('update-progress', {
      ...updateState,
      message: available ? `Доступна версия ${info.version}` : 'Актуальная версия уже установлена',
    });
    return {
      ok: true,
      currentVersion: app.getVersion(),
      latestVersion: info.version,
      available,
      notes: info.notes,
      sha256: info.sha256,
      assetName: info.assetName,
    };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    updateState = { ...updateState, phase: 'error', error: message };
    emit('update-progress', { ...updateState, message });
    throw e;
  }
}

async function downloadUpdate(force = false) {
  if (!updateInfo || force) await checkForUpdates();
  if (!updateInfo) throw new Error('no release information');
  if (!updateState.available) return { ok: true, alreadyCurrent: true, version: updateInfo.version };

  setUpdateState({ phase: 'downloading', error: null, staged: false }, 'Загрузка обновления…');
  const res = await fetch(updateInfo.assetUrl, {
    headers: { 'User-Agent': 'ZapretTG-Updater' },
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`download HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_UPDATE_BYTES) throw new Error('update archive is too large');
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > MAX_UPDATE_BYTES) throw new Error('update archive is too large');
    chunks.push(chunk);
  }
  const archive = Buffer.concat(chunks);
  if (!verifySha256(archive, updateInfo.sha256)) throw new Error('SHA-256 mismatch: update was not applied');

  fs.mkdirSync(UPDATES_DIR, { recursive: true });
  const zipPath = path.join(UPDATES_DIR, updateInfo.assetName);
  fs.writeFileSync(zipPath, archive);
  const stagingDir = createStagingDir(UPDATES_DIR, updateInfo.version);
  stagedDir = null;

  setUpdateState({ phase: 'extracting' }, 'Проверка архива…');
  const listing = execFileSync('tar.exe', ['-tf', zipPath], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  const entries = listing.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((s) => s.replace(/^\.\//, ''));
  const plan = planUpdate(entries);
  await runCommand('tar.exe', ['-xf', zipPath, '-C', stagingDir]);
  for (const entry of plan.preserve) {
    const target = path.resolve(stagingDir, entry);
    if (target.startsWith(stagingDir + path.sep)) {
      try { removeDirNative(target); } catch {}
    }
  }
  if (!fs.existsSync(path.join(stagingDir, 'ZapretTG.exe'))) {
    throw new Error('archive has no ZapretTG.exe at its root');
  }
  stagedDir = stagingDir;
  updateState = { ...updateState, phase: 'ready', staged: true, error: null };
  emit('update-progress', { ...updateState, message: `Версия ${updateInfo.version} готова к установке` });
  return { ok: true, version: updateInfo.version, staged: true };
}

async function applyUpdate() {
  if (!updateState.staged || !updateInfo || !stagedDir) return { ok: false, reason: 'nothing-staged' };
  const stagingDir = stagedDir;
  if (!path.resolve(stagingDir).startsWith(path.resolve(UPDATES_DIR) + path.sep) || !fs.existsSync(path.join(stagingDir, 'ZapretTG.exe'))) {
    return { ok: false, reason: 'staging-invalid' };
  }
  const scriptPath = path.join(UPDATES_DIR, 'apply.ps1');
  fs.writeFileSync(scriptPath, buildApplyScript({
    appRoot: BASE_DIR,
    stagingDir,
    exeName: 'ZapretTG.exe',
    parentPid: process.pid,
  }), 'utf8');
  storage.log('info', 'Applying portable update', { version: updateInfo.version });
  const child = spawnPowerShellDetached({ scriptPath });
  child.on('error', (err) => {
    try { storage.log('error', 'Update helper spawn failed', { error: err && err.message ? err.message : String(err) }); } catch {}
  });
  child.unref();
  updateState = { ...updateState, phase: 'applying' };
  emit('update-progress', { ...updateState, message: 'Приложение перезапустится…' });
  setTimeout(() => app.quit(), 1000).unref();
  return { ok: true, restarting: true, version: updateInfo.version };
}

let autoUpdateTimer = null;
let autoUpdateRunning = false;

async function autoFlowsealSync() {
  const settings = storage.loadSettings();
  if (settings.autoFlowsealSync === false) return;
  await checkFlowseal();
  const selected = flowseal.autoSelectDests(flowsealState.plan);
  if (!selected.length) return;
  const result = await applyFlowsealSync({ selected });
  if (!result.ok || !result.applied || !result.applied.length) return;
  storage.log('info', 'Auto Flowseal sync applied', {
    applied: result.applied.length,
    files: result.applied.map((a) => a.dest),
  });
  // Re-apply the active profile so synced winws/bin/lua/general*.bat take effect.
  if (!runToken) {
    const active = settings.activeProfile || settings.lastGoodProfile;
    if (active) {
      try {
        await applyProfile(active, { manual: false });
        storage.log('info', 'Auto Flowseal sync: profile re-applied', { profile: active });
      } catch (e) {
        storage.log('warn', 'Auto Flowseal sync: profile re-apply failed', { error: e && e.message ? e.message : String(e) });
      }
    }
  }
}

async function autoMaintenanceTick() {
  if (autoUpdateRunning) return;
  let settings;
  try {
    settings = storage.loadSettings();
  } catch (e) {
    return;
  }
  const canUpdate = shouldAutoUpdate(settings, { busy: Boolean(runToken) });
  const canFlowseal = settings.autoFlowsealSync !== false && !runToken;
  if (!canUpdate && !canFlowseal) return;
  autoUpdateRunning = true;
  try {
    if (canUpdate) {
      const check = await checkForUpdates();
      if (check.ok && check.available) {
        storage.log('info', 'Auto-update: new version available', { version: check.latestVersion });
        const download = await downloadUpdate();
        if (download.ok && !download.alreadyCurrent && download.staged) {
          storage.log('info', 'Auto-update: applying staged update', { version: download.version });
          await applyUpdate();
          return; // app is restarting
        }
      }
    }
    if (canFlowseal) {
      await autoFlowsealSync();
    }
  } catch (e) {
    storage.log('warn', 'Auto maintenance failed', { error: e && e.message ? e.message : String(e) });
  } finally {
    autoUpdateRunning = false;
  }
}

function scheduleAutoUpdate(settings) {
  if (autoUpdateTimer) {
    clearInterval(autoUpdateTimer);
    autoUpdateTimer = null;
  }
  if (!settings) return;
  const updateOn = shouldAutoUpdate(settings, { busy: false });
  const flowsealOn = settings.autoFlowsealSync !== false;
  if (!updateOn && !flowsealOn) return;
  const seconds = Math.max(60, Number(settings.autoUpdateCheckSec) || 1800);
  setTimeout(() => { autoMaintenanceTick().catch(() => {}); }, 15000).unref();
  autoUpdateTimer = setInterval(() => { autoMaintenanceTick().catch(() => {}); }, seconds * 1000);
  autoUpdateTimer.unref();
}

app.whenReady().then(async () => {
  try {
    ensureUserLists(RUNTIME_DIR);
    const settings = storage.loadSettings();
    // Ensure defaults persisted
    storage.saveSettings(settings);
    scheduleAutoUpdate(settings);
    storage.recordTelemetry('app', systemInfo(BASE_DIR, {
      event: 'app_start',
      packaged: app.isPackaged,
      elevated: isAdminSync(),
      screen: screen.getPrimaryDisplay().workAreaSize,
    }));
    monitor = new Monitor({
      runtimeDir: RUNTIME_DIR, storage, winws, service, tg, voice, emit, admin: isAdminSync,
    });
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });

    // auto start behaviors (non-blocking)
    try {
      if (settings.tgAutoStart) {
        tg.start(settings.tgProxy).catch(e => storage.log('warn', 'TG autostart failed', { error: e && e.message ? e.message : String(e) }));
      }
      if (settings.autoSelect) {
        const p = settings.activeProfile || settings.lastGoodProfile || 'general (SIMPLE FAKE).bat';
        if (p && getProfiles().includes(p)) {
          applyProfile(p, { manual: false }).catch(e => storage.log('warn', 'Auto-apply profile failed', { error: e && e.message ? e.message : String(e), profile: p }));
        }
      }
      if (monitor) monitor.start();
      vpnWatcher.start();
    } catch (e) {
      storage.log('error', 'Startup behaviors error', { error: e && e.message ? e.message : String(e) });
    }
  } catch (e) {
    try { storage.log('error', 'Fatal startup error', { error: e && e.message ? e.message : String(e), stack: e && e.stack }); } catch {}
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  try { if (monitor) monitor.stop(); } catch {}
  try { vpnWatcher.stop(); } catch {}
});

// IPC
registerHandler('getStatus', async () => await getStatus());
registerHandler('getLogs', async (_e, n) => storage.readRecentLogs(Number(n)||300));
registerHandler('getEvents', async (_e, n) => storage.readEvents(Number(n)||400));
registerHandler('getDiagnostics', async (_e, n) => ({
  ts: new Date().toISOString(),
  diagnostics: storage.readRecentDiagnostics(Number(n) || 300),
}));
registerHandler('getProfileMatrix', async (_e, n) => {
  const settings = storage.loadSettings();
  return buildProfileMatrix({
    rows: storage.readRecentDiagnostics(Number(n) || MATRIX_ROWS),
    profiles: getProfiles(),
    targets: settings.healthTargets,
  });
});
registerHandler('trackUi', async (_e, meta) => {
  storage.recordTelemetry('ui', meta || {});
  return { ok: true };
});
registerHandler('exportDiagnostics', async () => {
  const { dialog } = require('electron');
  const diag = {
    ts: new Date().toISOString(),
    status: redact(await getStatus()),
    logs: storage.readRecentLogs(300),
    events: storage.readEvents(250),
    diagnostics: storage.readRecentDiagnostics(300),
    telemetry: storage.readRecentTelemetry(300),
  };
  const defaultPath = path.join(BASE_DIR, `zaprettg-diagnostics-${Date.now()}.json`);
  const res = await dialog.showSaveDialog(mainWindow, { defaultPath, filters: [{name:'JSON', extensions:['json']}] });
  if (res.canceled || !res.filePath) return { ok:false, canceled:true };
  fs.writeFileSync(res.filePath, JSON.stringify(redact(diag), null, 2), 'utf8');
  return { ok:true, path: res.filePath };
});
registerHandler('saveSettings', async (_e, patch) => {
  const cur = storage.loadSettings();
  const next = { ...cur, ...(patch||{}) , tgProxy: { ...(cur.tgProxy||{}), ...((patch||{}).tgProxy||{}) }, vpnPause: { ...(cur.vpnPause||{}), ...((patch||{}).vpnPause||{}) } };
  const saved = storage.saveSettings(next);
  scheduleAutoUpdate(saved);
  storage.log('info', 'Settings updated');
  invalidateStatusCache();
  if (runToken) {
    settingsRestartPending = true;
    storage.log('info', 'Settings restart deferred until full run finishes');
  } else if (monitor) {
    monitor.stop(); monitor.start();
  }
  if (patch && patch.vpnPause && vpnWatcher) {
    try { await vpnWatcher.tick(); } catch {}
  }
  return { ok: true, settings: saved };
});
registerHandler('applyProfile', async (_e, profileName, opts) => await applyProfile(profileName, opts || { manual: true }));
registerHandler('stopBypass', async () => await stopBypass());
registerHandler('resumeVpnBypass', async () => {
  if (!vpnWatcher) return { ok: false, error: 'VPN watcher not ready' };
  const r = await vpnWatcher.resumeNow('manual');
  invalidateStatusCache();
  storage.log('info', 'VPN pause released manually', { released: !!(r && r.ok) });
  return { ...r, status: await getStatus() };
});
registerHandler('startService', async (_e, profileName) => {
  const settings = storage.loadSettings();
  const p = profileName || settings.activeProfile || settings.lastGoodProfile || 'general (SIMPLE FAKE).bat';
  ensureUserLists(RUNTIME_DIR);
  const parsed = parseProfile(path.join(RUNTIME_DIR, p), RUNTIME_DIR);
  await winws.stopUser();
  const r = await service.installService(p, parsed);
  if (r.ok) { settings.activeProfile = p; settings.lastGoodProfile = p; settings.winwsMode = 'service'; storage.saveSettings(settings); }
  storage.log('info', 'Service install/start requested', { profile: p, ok: r.ok });
  invalidateStatusCache();
  return { ok: !!r.ok, result: r, status: await getStatus() };
});
registerHandler('removeService', async () => {
  const r = await service.removeServicesAndCleanup();
  storage.log('info', 'Service remove requested');
  invalidateStatusCache();
  return { ok: !!r.ok, result: r, status: await getStatus() };
});
registerHandler('startTg', async () => {
  const settings = storage.loadSettings();
  const r = await tg.start(settings.tgProxy);
  invalidateStatusCache();
  return { ...r, status: await getStatus() };
});
registerHandler('stopTg', async () => {
  const r = await tg.stop();
  invalidateStatusCache();
  return { ...r, status: await getStatus() };
});
registerHandler('probeNow', async () => {
  if (!monitor) return { ok:false, error:'monitor not ready' };
  const check = await monitor.probeOnce('manual');
  invalidateStatusCache();
  return { ok: true, check, status: await getStatus() };
});
registerHandler('probeVoiceNow', async () => {
  const voiceStatus = await voice.check();
  return { ok: true, voice: voiceStatus, status: await getStatus() };
});
registerHandler('refreshStatus', async () => await getStatus());
// Active selection ("Активный подбор"): tests all profiles transiently, marks
// recommendations in the matrix and always restores the user's own profile.
async function runFullRun(reason = 'manual') {
  if (runToken) return { ok: false, reason: 'already-running' };
  if (!monitor) return { ok: false, reason: 'monitor-not-ready' };
  if (voice.isActive()) {
    return {
      ok: false, completed: false, aborted: true, reason: 'voice-active',
      results: [], winner: null, winnerApplied: false, runId: null,
      attempts: 0, criticalBlocked: false, blockedTargets: [],
    };
  }
  runToken = createRunToken();
  monitor.pause();
  storage.log('info', `Active selection run requested (${reason})`, { reason });
  const emitRunProgress = (channel, payload) => {
    if (channel === 'run-progress') emit('run-progress', redact(payload));
    else emit(channel, redact(payload));
  };
  try {
    const frozenSettings = storage.loadSettings();
    const restoreProfile = frozenSettings.activeProfile || frozenSettings.lastGoodProfile;
    const fullRunProbeTimeoutMs = Number(frozenSettings.fullRunProbeTimeoutMs) || 3000;
    const result = await runFullSelection({
      profiles: getProfiles(),
      apply: async (p, opts) => await applyProfileTransient(p, (opts && opts.settings) || frozenSettings),
      probe: (reason, runId, p, settings) => monitor.probeOnce(reason, runId, p, settings || frozenSettings),
      voice,
      storage,
      emit: emitRunProgress,
      settings: frozenSettings,
      probeTimeoutMs: fullRunProbeTimeoutMs,
      finish: async () => {
        monitor.consecutiveFails = 0;
        if (restoreProfile && !vpnWatcher.pausedByUs && !(vpnWatcher.last && vpnWatcher.last.active)) {
          const r = await applyProfile(restoreProfile, { manual: false });
          storage.log('info', 'Active run finished; user profile restored', { profile: restoreProfile, ok: !!(r && r.ok) });
          return { restoredProfile: restoreProfile, restoreOk: !!(r && r.ok) };
        }
        return { restoredProfile: restoreProfile, restoreOk: false };
      },
      token: runToken,
    });
    return redact(result);
  } finally {
    runToken = null;
    // If a VPN is up after the run, keep the bypass and monitor paused and let
    // VpnWatcher restore the active profile once the VPN disconnects.
    if (vpnWatcher.pausedByUs) {
      if (vpnWatcher.last && vpnWatcher.last.active) {
        monitor.pause('VPN');
      } else {
        try { await vpnWatcher.resume('vpn gone after test'); } catch {}
      }
    } else {
      monitor.resume();
    }
    if (settingsRestartPending) {
      settingsRestartPending = false;
      monitor.stop();
      monitor.start();
      if (vpnWatcher.pausedByUs) monitor.pause('VPN');
    }
  }
}

registerHandler('runAllProfiles', async () => {
  if (runToken) return { ok: false, reason: 'already-running' };
  return redact(await runFullRun('manual'));
});
registerHandler('cancelRunAllProfiles', async () => {
  if (!runToken) return { ok: false, reason: 'no-active-run' };
  runToken.cancel();
  return { ok: true };
});

function setFlowsealState(patch, message) {
  flowsealState = { ...flowsealState, ...patch };
  emit('flowseal-progress', { ...flowsealState, message: message || '' });
}

async function checkFlowseal() {
  setFlowsealState({ phase: 'checking', error: null, plan: null, summary: null });
  try {
    const info = flowseal.parseLatestRelease(await fetchJsonWithRetry(fetch, flowseal.RELEASES_URL, {
      headers: { 'User-Agent': 'ZapretTG-FlowsealSync', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    }));
    const installedVersion = flowseal.readInstalledVersion(RUNTIME_DIR);
    const available = installedVersion ? flowseal.compareVersions(info.version, installedVersion) > 0 : true;
    flowsealInfo = info;
    // download & plan
    setFlowsealState({ phase: 'downloading', installedVersion, latestVersion: info.version, available, checkedAt: new Date().toISOString(), assetName: info.assetName }, 'Скачивание архива Flowseal…');
    const dl = await fetch(info.assetUrl, { headers: { 'User-Agent': 'ZapretTG-FlowsealSync' }, signal: AbortSignal.timeout(180000) });
    if (!dl.ok) throw new Error(`download HTTP ${dl.status}`);
    const chunks = [];
    let total = 0;
    for await (const chunk of dl.body) {
      total += chunk.length;
      if (total > MAX_UPDATE_BYTES) throw new Error('archive is too large');
      chunks.push(chunk);
    }
    const archive = Buffer.concat(chunks);
    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    const zipPath = path.join(UPDATES_DIR, 'flowseal.zip');
    fs.writeFileSync(zipPath, archive);
    const stagingDir = path.join(UPDATES_DIR, 'flowseal-staging');
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    setFlowsealState({ phase: 'extracting' }, 'Распаковка и сравнение…');
    const entries = flowseal.listZipEntries(zipPath);
    flowseal.extractZip(zipPath, stagingDir);
    flowsealStaging = { stagingDir, entries, zipPath };
    const plan = flowseal.planSync({ stagingDir, runtimeDir: RUNTIME_DIR, entries });
    const summary = flowseal.summarizePlan(plan);
    flowsealState = {
      ...flowsealState,
      phase: summary.changed.length ? 'ready' : 'current',
      installedVersion,
      latestVersion: info.version,
      available,
      checkedAt: new Date().toISOString(),
      error: null,
      plan,
      summary: { total: summary.total, add: summary.add, change: summary.change, same: summary.same, changed: summary.changed.length },
      assetName: info.assetName,
    };
    emit('flowseal-progress', { ...flowsealState, message: summary.changed.length ? `Найдено отличий: ${summary.changed.length}` : 'Отличий в конфигурациях Flowseal не найдено' });
    return { ok: true, ...flowsealState };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    flowsealState = { ...flowsealState, phase: 'error', error: message };
    emit('flowseal-progress', { ...flowsealState, message });
    throw e;
  }
}

async function applyFlowsealSync(payload = {}) {
  if (runToken) return { ok: false, reason: 'run-in-progress' };
  if (!flowsealStaging || !flowsealState.plan) return { ok: false, reason: 'no-plan' };
  const selected = Array.isArray(payload.selected) && payload.selected.length ? new Set(payload.selected) : null;
  setFlowsealState({ phase: 'applying' }, 'Применение синхронизации Flowseal…');
  try {
    const { stagingDir, entries } = flowsealStaging;
    const result = flowseal.applySyncPlan({ stagingDir, runtimeDir: RUNTIME_DIR, entries, selectedDests: selected });
    // refresh installed version from service.bat after sync
    const installedVersion = flowseal.readInstalledVersion(RUNTIME_DIR);
    const plan = flowseal.planSync({ stagingDir, runtimeDir: RUNTIME_DIR, entries });
    const summary = flowseal.summarizePlan(plan);
    flowsealState = {
      ...flowsealState,
      phase: summary.changed.length ? 'ready' : 'current',
      installedVersion,
      error: null,
      plan,
      summary: { total: summary.total, add: summary.add, change: summary.change, same: summary.same, changed: summary.changed.length },
    };
    storage.log('info', 'Flowseal sync applied', { applied: result.applied.length, installedVersion });
    invalidateStatusCache();
    emit('flowseal-progress', { ...flowsealState, message: `Синхронизировано файлов: ${result.applied.length}` });
    return { ok: true, applied: result.applied, ...flowsealState };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    flowsealState = { ...flowsealState, phase: 'error', error: message };
    emit('flowseal-progress', { ...flowsealState, message });
    throw e;
  }
}
// Manual Flowseal apply: stop winws before overwriting bin/winws2.exe (locked
// while running) and restart the active profile afterwards so new lua/profiles
// take effect. Mirrors autoFlowsealSync's re-apply, and never runs during a full
// selection pass (runToken).
async function manualFlowsealSync(payload = {}) {
  if (runToken) return { ok: false, reason: 'run-in-progress' };
  if (!flowsealStaging || !flowsealState.plan) return applyFlowsealSync(payload);
  const selected = Array.isArray(payload.selected) && payload.selected.length ? new Set(payload.selected) : null;
  const hasChanges = flowsealState.plan.some((a) => a && a.status !== 'same' && (!selected || selected.has(a.dest)));
  if (!hasChanges) return applyFlowsealSync(payload);

  const settings = storage.loadSettings();
  const st = await winws.status();
  const wasRunning = Boolean(st && st.running);
  let stopped = false;
  try {
    if (runToken) return { ok: false, reason: 'run-in-progress' };
    if (wasRunning || settings.winwsMode === 'service') {
      await winws.stopUser();
      if (settings.winwsMode === 'service') { try { await service.stopService(); } catch {} }
      stopped = true;
    }
    const result = await applyFlowsealSync(payload);
    storage.log('info', 'Manual Flowseal sync finished', {
      ok: Boolean(result && result.ok),
      applied: result && Array.isArray(result.applied) ? result.applied.length : 0,
    });
    return result;
  } finally {
    if (stopped) {
      if (wasRunning && !runToken) {
        const after = storage.loadSettings();
        const active = after.activeProfile || after.lastGoodProfile;
        if (active) {
          try {
            await applyProfile(active, { manual: false });
          } catch (e) {
            storage.log('warn', 'Flowseal sync: profile re-apply failed', { error: e && e.message ? e.message : String(e) });
          }
        } else {
          invalidateStatusCache();
        }
      } else {
        invalidateStatusCache();
      }
    }
  }
}

registerHandler('getUpdateState', async () => ({ ok: true, ...updateState }));
registerHandler('checkForUpdates', async () => await checkForUpdates());
registerHandler('downloadUpdate', async () => await downloadUpdate());
registerHandler('applyUpdate', async () => await applyUpdate());
registerHandler('getFlowsealState', async () => ({
  ok: true,
  ...flowsealState,
  installedVersion: flowsealState.installedVersion || flowseal.readInstalledVersion(RUNTIME_DIR),
}));
registerHandler('checkFlowseal', async () => redact(await checkFlowseal()));
registerHandler('applyFlowsealSync', async (_e, payload) => await manualFlowsealSync(payload || {}));

} // end !elevating

