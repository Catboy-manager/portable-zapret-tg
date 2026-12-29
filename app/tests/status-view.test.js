const test = require('node:test');
const assert = require('node:assert/strict');

const StatusView = require('../renderer/status-view');

test('null check summary points at the first probe', () => {
  const view = StatusView.checkSummary(null);
  assert.equal(view.state, 'info');
  assert.match(view.title, /не выполнялась/);
  assert.match(view.detail, /Проверить/);
});

test('informational-only failure keeps the summary green', () => {
  const view = StatusView.checkSummary({
    overallOk: true,
    criticalOk: 4,
    criticalTotal: 4,
    nonCriticalOk: 4,
    nonCriticalTotal: 5,
    failedTargets: ['DiscordMedia'],
    failedCriticalTargets: [],
    failedInformationalTargets: ['DiscordMedia'],
  });
  assert.equal(view.state, 'ok');
  assert.equal(view.title, 'Критичные цели доступны');
  assert.equal(view.criticalText, '4/4');
  assert.equal(view.infoText, '4/5');
  assert.match(view.detail, /Критичные 4\/4/);
  assert.match(view.detail, /DiscordMedia/);
});

test('missing and failed critical targets make the summary red', () => {
  const view = StatusView.checkSummary({
    overallOk: false,
    criticalOk: 1,
    criticalTotal: 4,
    nonCriticalOk: 4,
    nonCriticalTotal: 5,
    failedTargets: ['YouTubeWeb', 'RuTrackerMain', 'DiscordMedia'],
    failedCriticalTargets: ['YouTubeWeb', 'RuTrackerMain'],
    failedInformationalTargets: ['DiscordMedia'],
    reason: 'interval',
  });
  assert.equal(view.state, 'bad');
  assert.equal(view.title, 'Есть проблемы с доступом');
  assert.deepEqual(view.failedCritical, ['YouTubeWeb', 'RuTrackerMain']);
  assert.deepEqual(view.failedInfo, ['DiscordMedia']);
  assert.match(view.detail, /причина: interval/);
});

function status(overrides = {}) {
  return {
    isAdmin: true,
    settings: { activeProfile: 'general (ALT12).bat', manualProfileLock: false },
    winws: { running: true },
    service: { running: false },
    vpn: { state: 'off' },
    monitor: { running: true, lastCheck: null },
    ...overrides,
  };
}

test('overall summary prioritises admin, VPN pause and bypass state', () => {
  assert.equal(StatusView.overallSummary(status({ isAdmin: false })).title, 'Нужны права администратора');
  assert.equal(StatusView.overallSummary(status({ vpn: { state: 'paused' } })).title, 'Обход на паузе (VPN)');
  assert.equal(StatusView.overallSummary(status({ winws: { running: false } })).title, 'Bypass выключен');
  assert.match(StatusView.overallSummary(status()).title, /проверка ещё не выполнялась/);
});

test('a cleared VPN reports the countdown instead of claiming the VPN is active', () => {
  const view = StatusView.overallSummary(status({
    vpn: { state: 'paused', active: false, waiting: true, resumeInSec: 42, pauseMatches: ['process:koala-clash'] },
  }));
  assert.equal(view.title, 'VPN отключён — возобновляем обход');
  assert.match(view.detail, /42/);
  assert.doesNotMatch(view.detail, /VPN активен/);
});

test('an active VPN names the process that keeps the bypass paused', () => {
  const view = StatusView.overallSummary(status({
    vpn: { state: 'paused', active: true, pauseMatches: ['process:koala-clash'] },
  }));
  assert.equal(view.title, 'Обход на паузе (VPN)');
  assert.match(view.detail, /koala-clash/);
});

test('overall summary reports healthy critical targets separately from informational noise', () => {
  const view = StatusView.overallSummary(status({
    monitor: {
      running: true,
      lastCheck: {
        overallOk: true,
        criticalOk: 4,
        criticalTotal: 4,
        nonCriticalOk: 4,
        nonCriticalTotal: 5,
        failedTargets: ['DiscordMedia'],
        failedCriticalTargets: [],
        failedInformationalTargets: ['DiscordMedia'],
      },
    },
  }));
  assert.equal(view.state, 'ok');
  assert.equal(view.title, 'Критичные цели доступны');
  assert.match(view.detail, /DiscordMedia/);
});

test('overall summary never mentions manual lock even for legacy settings', () => {
  const view = StatusView.overallSummary(status({
    settings: { activeProfile: 'general (ALT12).bat', manualProfileLock: true, manualProfile: 'x.bat' },
    monitor: {
      running: true,
      lastCheck: {
        overallOk: true, criticalOk: 4, criticalTotal: 4, nonCriticalOk: 4, nonCriticalTotal: 5,
        failedTargets: [], failedCriticalTargets: [], failedInformationalTargets: [],
      },
    },
  }));
  assert.doesNotMatch(view.detail, /lock/i);
});
