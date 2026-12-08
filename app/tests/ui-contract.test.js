const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

test('diagnostics table markup replaces old cards', () => {
  for (const id of ['diagRows', 'diagFilter', 'btnDiagRefresh', 'chkTelemetry', 'lastCheckMeta']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.doesNotMatch(html, /id="checkResults"/);
  assert.doesNotMatch(html, /id="diagCard"/);
});

test('profile matrix is the primary card with full-run controls', () => {
  for (const id of [
    'matrixCard', 'matrixHead', 'matrixBody', 'matrixTested', 'matrixTotal',
    'btnRunAll', 'btnCancelRunAll', 'btnMatrixRefresh', 'runProgress', 'eventCard',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /<details[^>]*id="eventCard"/);
  assert.match(html, /Лента событий/);
  assert.match(html, / id="matrixBody"/);
  assert.ok(html.indexOf('id="matrixCard"') < html.indexOf('id="eventCard"'));
});

test('renderer renders diagnostics and tracks clicks', () => {
  assert.match(js, /function renderDiagnostics/);
  assert.match(js, /function renderCheck/);
  assert.match(js, /trackUi\(/);
  assert.match(js, /data-filter/);
  assert.match(js, /telemetryEnabled:/);
});

test('renderer renders the matrix and wires the full run', () => {
  assert.match(js, /function renderMatrix/);
  assert.match(js, /function renderMatrixCell/);
  assert.match(js, /function setRunProgress/);
  assert.match(js, /renderMatrix\(s\)/);
  assert.match(js, /runAllProfiles\(/);
  assert.match(js, /cancelRunAllProfiles\(/);
  assert.match(js, /onRunProgress\(/);
});

test('run progress does not refetch the whole status for every profile', () => {
  const block = js.match(/onRunProgress\(\(data\) => \{([\s\S]*?)\n  \}\);/);
  assert.ok(block, 'run-progress handler is missing');
  assert.match(block[1], /setRunProgress\(data\)/);
  assert.doesNotMatch(block[1], /\brefresh\(\)/);
});

test('full-run banner distinguishes a locked winner from an applied one', () => {
  assert.match(js, /winnerApplied/);
  assert.match(js, /Ручной lock/);
});

test('help text makes manual lock authoritative', () => {
  assert.match(html, /При активном ручном lock/);
  assert.match(html, /полный прогон[\s\S]{0,220}не применяет/i);
});

test('click telemetry includes the resulting banner kind', () => {
  assert.match(js, /lastBannerKind/);
  assert.match(js, /bannerKind:/);
});

test('table styles exist', () => {
  assert.match(css, /\.diag-table/);
  assert.match(css, /\.diag-toolbar/);
  assert.match(css, /\.diag-detail/);
});

test('matrix styles distinguish ok, fail and untested cells', () => {
  assert.match(css, /\.matrix-table/);
  assert.match(css, /\.matrix-ok/);
  assert.match(css, /\.matrix-fail/);
  assert.match(css, /\.matrix-untested/);
  assert.match(css, /\.run-progress/);
});

test('hover help explains matrix-driven passive ranking', () => {
  for (const text of [
    'из таблицы «Профили и результаты тестов»',
    'критические цели',
    'свежесть',
  ]) {
    assert.ok(html.includes(text), `missing help text: ${text}`);
  }
});

test('hover help explains workflow, buttons and run caveats', () => {
  for (const id of ['btnHelp', 'helpPanel']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /aria-label="Подсказка по кнопкам"/);
  assert.match(html, /role="tooltip"/);
  for (const text of [
    'Порядок работы',
    'Проверить все профили',
    'голос Discord',
    'победитель применяется только в конце',
  ]) {
    assert.ok(html.includes(text), `missing help text: ${text}`);
  }
  for (const selector of ['.help-wrap', '.help-btn', '.help-panel', ':focus-within', 'position:absolute']) {
    assert.ok(css.includes(selector), `missing CSS: ${selector}`);
  }
});

test('blocked-target warnings are shown as errors', () => {
  assert.match(js, /\/провал\|заблокир\/i/);
  assert.match(js, /blocked \? 'error'/);
  assert.ok(html.includes('id="blockedBanner"'), 'missing #blockedBanner');
});

test('invalid profiles are surfaced in status and matrix', () => {
  assert.match(js, /invalidProfiles/);
  assert.match(js, /matrix-invalid/);
  assert.match(js, /blockedBanner/);
  assert.match(js, /исключены из авто-подбора/);
});

test('overall status strip summarises critical targets in one place', () => {
  for (const id of ['overallStrip', 'dotOverall', 'overallTitle', 'overallDetail']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(js, /function renderOverall/);
  assert.match(js, /StatusView\.overallSummary/);
  assert.match(css, /\.overall-strip/);
  assert.match(css, /\.overall-strip\.ok/);
});

test('matrix filters and sort are wired to the view helpers', () => {
  for (const id of ['matrixFilter', 'matrixSort', 'matrixShown']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  for (const mode of ['working', 'problems', 'invalid']) {
    assert.match(html, new RegExp(`data-mfilter="${mode}"`));
  }
  assert.match(js, /MatrixView\.filterAndSort/);
  assert.match(js, /matrixFilter/);
  assert.match(js, /matrixSort/);
  assert.match(css, /\.matrix-tools/);
});

test('first-run onboarding card is dismissible and hidden once a profile is active', () => {
  for (const id of ['onboardingCard', 'btnOnboardingDismiss']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(js, /function renderOnboarding/);
  assert.match(js, /ONBOARDING_KEY/);
  assert.match(js, /localStorage\.setItem/);
  assert.ok(html.indexOf('id="onboardingCard"') < html.indexOf('id="matrixCard"'));
});

test('view helpers are loaded before the renderer', () => {
  assert.ok(html.indexOf('src="status-view.js"') < html.indexOf('src="renderer.js"'));
  assert.ok(html.indexOf('src="matrix-view.js"') < html.indexOf('src="renderer.js"'));
});


test('hover help explains the critical-block warning and retry', () => {
  assert.ok(html.includes('провайдер заблокировал все методы обхода'), 'missing block warning text');
  assert.ok(html.includes('Повторяю полный подбор'), 'missing retry text');
});

test('update controls and progress line exist', () => {
  for (const id of ['btnCheckUpdate', 'btnDownloadUpdate', 'btnApplyUpdate', 'updateState', 'updateProgress']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /Проверить обновления/);
  assert.match(css, /\.update-bar/);
});

test('renderer wires the update flow and progress events', () => {
  for (const name of ['checkForUpdates', 'downloadUpdate', 'applyUpdate', 'onUpdateProgress']) {
    assert.match(js, new RegExp(`window\\.api\\.${name}\\(`));
  }
  assert.match(js, /function renderUpdateState/);
  assert.match(js, /версия|обновлен/);
});

test('hover help explains the updater safety guarantees', () => {
  for (const text of [
    'SHA-256',
    'config/',
    'history/',
    'logs/',
    'перезапустится',
  ]) {
    assert.ok(html.includes(text), `missing help text: ${text}`);
  }
});
