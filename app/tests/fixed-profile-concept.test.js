const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
const monitorSrc = fs.readFileSync(path.join(root, 'src', 'monitor.js'), 'utf8');
const { Storage } = require('../src/storage');
const { Monitor } = require('../src/monitor');

function functionBody(source, name) {
  const marker = `function ${name}(`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

test('no sleep/resume or degradation auto-recovery machinery remains in main, monitor or preload', () => {
  assert.equal(fs.existsSync(path.join(root, 'src', 'recovery.js')), false, 'src/recovery.js must be removed');
  assert.doesNotMatch(main, /powerMonitor|RecoveryTrigger|\brecovery\b|registerHandler\('autoSwitchNow'|registerHandler\('setManualLock'/);
  assert.doesNotMatch(main, /isManualLocked|manualProfileLock|onDegraded|onVoiceChecked/);
  assert.doesNotMatch(monitorSrc, /autoSwitch|onDegraded|onVoiceChecked|manualProfileLock/);
  assert.doesNotMatch(preload, /autoSwitchNow|setManualLock/);
  assert.equal(typeof Monitor.prototype.autoSwitch, 'undefined');
});

test('storage forces auto-switch and manual lock flags off even when settings.json enables them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zapret-storage-fixed-'));
  const storage = new Storage(dir);
  assert.equal(storage.getDefaultSettings().autoSwitchEnabled, false);

  storage.saveSettings({
    activeProfile: 'general (ALT7).bat',
    lastGoodProfile: 'general (ALT7).bat',
    autoSwitchEnabled: true,
    manualProfileLock: true,
    manualProfile: 'general (ALT1).bat',
  });
  const loaded = storage.loadSettings();
  assert.equal(loaded.activeProfile, 'general (ALT7).bat');
  assert.equal(loaded.autoSwitchEnabled, false);
  assert.equal(loaded.manualProfileLock, false);
  assert.equal(loaded.manualProfile, null);

  // Simulate a hand-edited legacy file that bypassed saveSettings.
  fs.writeFileSync(storage.settingsFile, JSON.stringify({
    activeProfile: 'general (ALT9).bat',
    autoSwitchEnabled: true,
    manualProfileLock: true,
    manualProfile: 'general (ALT1).bat',
  }), 'utf8');
  const reread = storage.loadSettings();
  assert.equal(reread.activeProfile, 'general (ALT9).bat');
  assert.equal(reread.autoSwitchEnabled, false);
  assert.equal(reread.manualProfileLock, false);
  assert.equal(reread.manualProfile, null);
});

test('applyProfile stops existing user winws and saves the chosen profile without locks', () => {
  const body = functionBody(main, 'applyProfile');
  const stopAt = body.indexOf('winws.stopUser()');
  const startAt = body.indexOf('winws.startUser(');
  assert.ok(stopAt >= 0 && startAt > stopAt, 'winws.stopUser() must run before winws.startUser()');
  assert.match(body, /settings\.activeProfile = profileName/);
  assert.match(body, /settings\.lastGoodProfile = profileName/);
  assert.doesNotMatch(body, /manualProfileLock|manualProfile\b/);
});

test('runFullRun restores the pre-run user profile and never applies the test winner', () => {
  const body = functionBody(main, 'runFullRun');
  assert.match(body, /restoreProfile\s*=/);
  assert.match(body, /applyProfile\(restoreProfile, \{ manual: false \}\)/);
  assert.doesNotMatch(body, /applyProfile\(winner/);
  assert.doesNotMatch(body, /recovery\.noteRun/);
});

test('startup autoSelect applies only the saved profile (activeProfile || lastGoodProfile)', () => {
  assert.match(main, /if \(settings\.autoSelect\)\s*\{[\s\S]{0,200}settings\.activeProfile \|\| settings\.lastGoodProfile/);
});
