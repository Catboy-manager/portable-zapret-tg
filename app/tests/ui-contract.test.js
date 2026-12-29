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

test('only Active run exists; auto-switch, manual lock and degradation toggle are fully removed', () => {
  assert.match(html, /id="btnRunAll"[^>]*>Активный подбор</);
  assert.ok(html.includes('id="matrixRecommendation"'), 'missing #matrixRecommendation');
  for (const id of ['btnAutoSwitch', 'btnManualLock', 'btnClearLock', 'lockBanner', 'manualLockInfo', 'chkAutoSwitch']) {
    assert.ok(!html.includes(`id="${id}"`), `html still has #${id}`);
    assert.ok(!js.includes(id), `renderer.js still references ${id}`);
  }
  assert.doesNotMatch(js, /manualProfileLock|winnerApplied|Ручной lock|autoSwitchNow|setManualLock/);
  assert.doesNotMatch(html, /Автопереключение при деградации|Авто-подбор|Ручной lock/);
  // Referenced without optional chaining in gatherSettingsPatch and renderStatus:
  assert.ok(html.includes('id="monFail"'), 'monFail input must stay in the DOM');
  assert.ok(html.includes('id="monCooldown"'), 'monCooldown input must stay in the DOM');
  assert.ok(html.includes('id="chkAutoSelect"'), 'chkAutoSelect (apply saved profile at startup) stays');
});

test('help, banners, onboarding and summary describe fixed-profile concept only', () => {
  const helpStart = html.indexOf('id="helpPanel"');
  const helpBlock = html.slice(helpStart, html.indexOf('</dl>', helpStart));
  assert.doesNotMatch(helpBlock, /Авто-подбор|Ручной lock|автопереключ|авто-переключение|Проверить все профили|победитель применяется|исключены из авто-подбора/i);
  assert.match(html, /Голос активен — прогон «Активного подбора» отложен, ручной выбор и применение профиля доступны/i);
  assert.doesNotMatch(html, /автоматическое переключение профиля отложено/i);
  assert.ok(html.includes('не входит в рекомендации, доступен для ручного выбора'), 'matrixSummary explains manual choice of invalid profiles');
  assert.doesNotMatch(html, /исключён из авто-подбора|исключены из авто-подбора/);
  const onboardingBlock = html.slice(html.indexOf('id="onboardingCard"'), html.indexOf('id="onboardingCard"') + 2000);
  assert.match(onboardingBlock, /Активный подбор/);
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

test('matrix rows show recommendation badges and a per-row Выбрать button wired by delegation', () => {
  assert.match(js, /MatrixView\.buildRecommendations/);
  assert.match(js, /data-apply-profile=/);
  assert.match(js, /Рекомендуется/);
  assert.match(js, /Рабочий/);
  assert.match(js, /Выбрать/);
  assert.match(js, /colspan="\$\{targets\.length \+ 3\}"/);
  assert.match(js, /\$\('matrixHead'\)/);
  const matrixBlock = js.slice(js.indexOf('function renderMatrix('), js.indexOf('function setRunProgress('));
  assert.match(matrixBlock, /<th>Профиль<\/th>/);
  assert.match(matrixBlock, /Оценка/);
  assert.match(matrixBlock, /Действие/);
  assert.match(matrixBlock, /matrixRecommendation/);
  assert.doesNotMatch(matrixBlock, /исключён из авто-подбора/);

  assert.match(js, /\$\('matrixBody'\)\.addEventListener\('click'/);
  assert.match(js, /closest\('button\[data-apply-profile\]'\)/);
  assert.match(js, /applyChosenProfile\(/);
});

test('hover help explains workflow, buttons and run caveats without auto-switching', () => {
  for (const id of ['btnHelp', 'helpPanel']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /aria-label="Подсказка по кнопкам"/);
  assert.match(html, /role="tooltip"/);
  for (const text of [
    'Порядок работы',
    'Активный подбор',
    'голос Discord',
    'критические цели',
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

test('invalid profiles are surfaced in status and matrix as manually selectable', () => {
  assert.match(js, /invalidProfiles/);
  assert.match(js, /matrix-invalid/);
  assert.match(js, /blockedBanner/);
  assert.match(js, /не входит в рекомендации, доступен для ручного выбора/);
  assert.doesNotMatch(js, /исключены из авто-подбора|исключён из авто-подбора/);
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

test('btnApply reads profileSelect before saving settings and resets dirty selection flag', () => {
  assert.match(js, /let profileSelectDirty = false/);
  assert.match(js, /profileSelectDirty\s*=\s*true/);
  assert.match(js, /profileSelectDirty\s*&&\s*currentSel/);
  const start = js.indexOf("$('btnApply').onclick");
  assert.ok(start >= 0, 'btnApply handler missing');
  const block = js.slice(start, start + 800);
  const valAt = block.indexOf("const profile = $('profileSelect').value");
  const dirtyAt = block.indexOf('profileSelectDirty = false');
  const saveAt = block.indexOf('await saveAndRefresh()');
  const applyAt = block.indexOf('await window.api.applyProfile(profile)');
  assert.ok(valAt >= 0 && dirtyAt > valAt && saveAt > dirtyAt && applyAt > saveAt,
    'btnApply must read value, clear dirty flag, save settings, then apply that profile');

  const installStart = js.indexOf("$('btnInstallService').onclick");
  const installBlock = js.slice(installStart, installStart + 700);
  const ipVal = installBlock.indexOf("const profile = $('profileSelect').value");
  const ipSave = installBlock.indexOf('saveSettings(');
  const ipStart = installBlock.indexOf('startService(profile)');
  assert.ok(ipVal >= 0 && ipSave > ipVal && ipStart > ipSave, 'btnInstallService must read profile before saveSettings/renderStatus');
});

test('Active run banner reports recommendation and restored profile without auto-applying winner', () => {
  const start = js.indexOf("const btnRunAll = $('btnRunAll');");
  const block = js.slice(start, js.indexOf('const btnCancelRunAll', start));
  assert.doesNotMatch(block, /winnerApplied|lockBlocked|Ручной lock/);
  assert.match(block, /voice-active/);
  assert.match(block, /ручной выбор профиля доступен/);
  assert.match(block, /criticalBlocked/);
  assert.match(block, /провайдер заблокировал все методы обхода/);
  assert.match(block, /aborted/);
  assert.match(block, /Рекомендуется/);
  assert.match(block, /Ваш профиль/);
});

test('vpnSegment toggles real mode with saveAndRefresh; btnResumeVpn shows when paused or pausedByUs', () => {
  const domAt = js.indexOf('DOMContentLoaded');
  const vpnSegAt = js.indexOf("document.querySelectorAll('#vpnSegment .seg')", domAt);
  assert.ok(vpnSegAt > 0, 'vpnSegment click wiring missing inside DOMContentLoaded');
  const vpnSegBlock = js.slice(vpnSegAt, vpnSegAt + 700);
  assert.match(vpnSegBlock, /addEventListener\('click'/);
  assert.match(vpnSegBlock, /classList\.toggle\('active'/);
  assert.match(vpnSegBlock, /await saveAndRefresh\(\)/);
  assert.match(vpnSegBlock, /resumeVpnBypass\(\)/);
  assert.match(js, /vpn\.state === 'paused'\s*\|\|\s*vpn\.pausedByUs/);
});
