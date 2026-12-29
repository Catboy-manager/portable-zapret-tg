const $ = (id) => document.getElementById(id);

let currentStatus = null;
let pendingSettingsTimer = null;
let diagFilter = 'all';
let matrixFilter = 'all';
let matrixSort = 'best';
let profileSelectDirty = false;
let lastBannerKind = 'info';
let pendingClickMeta = null;
let runActive = false;
let unsubscribeRunProgress = null;
let unsubscribeUpdateProgress = null;

const ONBOARDING_KEY = 'zaprettg.onboarding.dismissed';

function onboardingDismissed() {
  try { return localStorage.getItem(ONBOARDING_KEY) === '1'; } catch { return false; }
}

function sendClickTelemetry() {
  if (!pendingClickMeta || !window.api || !window.api.trackUi) return;
  const meta = pendingClickMeta;
  pendingClickMeta = null;
  try { window.api.trackUi({ ...meta, action: 'click', bannerKind: lastBannerKind }); } catch {}
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function safeUrl(s) {
  return String(s == null ? '' : s).replace(/([?&](?:secret|token|password|authorization|cookie)=)[^&]*/gi, '$1[REDACTED]');
}
function setBanner(msg, kind = 'info') {
  const b = $('banner');
  b.textContent = msg;
  const bannerKind = kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : 'info';
  b.className = `banner ${bannerKind}`;
  lastBannerKind = bannerKind;
  sendClickTelemetry();
}

function setDot(id, state) {
  const d = $(id);
  d.className = 'dot' + (state ? ' ' + state : '');
}

function gatherSettingsPatch() {
  const mode = document.querySelector('#modeSegment .seg.active')?.dataset.mode || currentStatus?.settings?.winwsMode || 'user';
  return {
    winwsMode: mode,
    monitorIntervalSec: Number($('monInterval').value) || 120,
    probeTimeoutMs: Number($('monTimeout').value) || 6000,
    failThreshold: Number($('monFail').value) || 3,
    candidateCount: Number($('monCand')?.value) || 3,
    cooldownSec: Number($('monCooldown').value) || 600,
    autoSwitchEnabled: false,
    autoSelect: $('chkAutoSelect').checked,
    tgAutoStart: $('chkTgAuto').checked,
    telemetryEnabled: $('chkTelemetry') ? $('chkTelemetry').checked : true,
    autoUpdate: $('chkAutoUpdate') ? $('chkAutoUpdate').checked : true,
    autoUpdateCheckSec: Number($('autoUpdateCheckSec')?.value) || 1800,
    autoFlowsealSync: $('chkAutoFlowseal') ? $('chkAutoFlowseal').checked : true,
    tgProxy: {
      host: $('tgHost').value || '127.0.0.1',
      port: Number($('tgPort').value) || 1080,
      secret: $('tgSecret').value || '',
    },
    vpnPause: {
      mode: document.querySelector('#vpnSegment .seg.active')?.dataset.mode || currentStatus?.settings?.vpnPause?.mode || 'auto',
      adapters: ($('vpnAdapters')?.value || '').split(',').map(x => x.trim()).filter(Boolean),
      processes: ($('vpnProcesses')?.value || '').split(',').map(x => x.trim()).filter(Boolean),
      pauseDelaySec: Number($('vpnPauseDelay')?.value) || 15,
      resumeDelaySec: Number($('vpnResumeDelay')?.value) || 120,
    },
  };
}

function scheduleSettingsSave() {
  clearTimeout(pendingSettingsTimer);
  pendingSettingsTimer = setTimeout(async () => {
    try { await window.api.saveSettings(gatherSettingsPatch()); } catch {}
  }, 350);
}

function updateModeUI(mode) {
  document.querySelectorAll('#modeSegment .seg').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  $('modeHint').textContent = mode === 'service'
    ? 'Режим службы: выбранный general*.bat устанавливается как служба zapret (sc create/start, реестр стратегии). Нужны права администратора.'
    : 'Пользовательский режим: winws запускается как процесс. Нужны права администратора для WinDivert/драйвера.';
}

function diagType(kind) {
  const k = String(kind || 'event');
  if (k.startsWith('check')) return 'target';
  if (k.startsWith('profile_')) return 'profile';
  return 'event';
}

function diagDetail(row) {
  const parts = [];
  if (row.status != null) parts.push(`HTTP ${row.status}`);
  if (row.ms != null) parts.push(`${row.ms} мс`);
  if (row.errorCode) parts.push(row.errorCode);
  if (row.error) parts.push(row.error);
  if (row.bytes != null) parts.push(`${row.bytes} B`);
  if (row.url) parts.push(safeUrl(row.url));
  if (row.reason) parts.push(`причина: ${row.reason}`);
  if (row.decision) parts.push(row.decision);
  if (row.from || row.to) parts.push(`${row.from || '—'} → ${row.to || '—'}`);
  if (row.okCount != null && row.total != null) parts.push(`${row.okCount}/${row.total}`);
  if (row.overallOk != null) parts.push(row.overallOk ? 'стабильно' : 'деградация');
  if (row.applyMs != null) parts.push(`apply ${row.applyMs} мс`);
  if (row.probeMs != null) parts.push(`probe ${row.probeMs} мс`);
  if (row.postCheckCount) parts.push(`после: ${row.postCheckCount}`);
  if (row.candidates) {
    const names = Array.isArray(row.candidates)
      ? row.candidates.map(c => typeof c === 'string' ? c : `${c.name || '?'} (${c.score != null ? c.score : '—'})`).join(', ')
      : String(row.candidates);
    parts.push(`кандидаты: ${names}`.slice(0, 180));
  }
  if (row.applyResult && (row.applyResult.code || row.applyResult.message)) {
    parts.push(`apply: ${row.applyResult.code || ''} ${row.applyResult.message || ''}`.trim());
  }
  const known = ['ts','kind','target','profile','mode','admin','voiceActive','status','ms','errorCode','error','bytes','url','reason','decision','from','to','okCount','total','overallOk','applyMs','probeMs','postCheckCount','candidates','applyResult','ok','detail'];
  const extra = Object.entries(row).filter(([key]) => !known.includes(key));
  if (extra.length) parts.push(extra.slice(0, 4).map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' '));
  return parts.join(' · ').slice(0, 500);
}

function diagResult(row) {
  if (row.kind === 'profile_decision') {
    const classes = {
      applied: 'ok', 'deferred-voice': 'warn', 'skipped-manual-lock': 'warn',
      'skipped-cooldown': 'warn', 'skipped-disabled': 'warn', 'skipped-event': 'warn',
      'admin-required': 'bad', 'no-candidates': 'bad', 'no-candidate-passed': 'bad', 'rolled-back': 'bad',
    };
    const cls = classes[row.decision] || 'warn';
    return `<span class="badge ${cls}">${esc(row.decision || '—')}</span>`;
  }
  if (row.ok === true || row.overallOk === true) return '<span class="badge ok">OK</span>';
  if (row.ok === false || row.overallOk === false) return '<span class="badge bad">FAIL</span>';
  return `<span class="badge warn">${esc(row.kind || 'событие')}</span>`;
}

function renderDiagnostics(s) {
  const body = $('diagRows');
  if (!body) return;
  let rows = Array.isArray(s.diagnostics) ? s.diagnostics.slice() : [];
  if (!rows.length) {
    const last = s.monitor && s.monitor.lastCheck;
    if (last) {
      rows = (last.results || []).map(r => ({
        ts: last.ts, kind: 'check', target: r.name, url: r.url, ok: r.ok,
        status: r.status, ms: r.ms, error: r.error, errorCode: r.errorCode,
        bytes: r.bytes, reason: last.reason,
      }));
      rows.push({ ts: last.ts, kind: 'check_summary', ok: last.overallOk, overallOk: last.overallOk, okCount: last.okCount, total: last.total, reason: last.reason });
    }
  }
  rows = rows.filter(r => diagFilter === 'all' || diagType(r.kind) === diagFilter);
  rows.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
  rows = rows.slice(0, 300);
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="5" class="diag-empty">Нет данных для выбранного фильтра</td></tr>';
    return;
  }
  body.innerHTML = rows.map(r => {
    const name = r.target || r.profile || r.to || r.from || r.kind || '—';
    const detail = diagDetail(r);
    return `<tr>
      <td class="diag-time">${esc(r.ts ? new Date(r.ts).toLocaleTimeString() : '—')}</td>
      <td>${esc(r.kind || '—')}</td>
      <td title="${esc(name)}">${esc(name)}</td>
      <td>${diagResult(r)}</td>
      <td class="diag-detail" title="${esc(detail)}">${esc(detail)}</td>
    </tr>`;
  }).join('');
}

function renderMatrixCell(cell) {
  if (!cell) return '<span class="matrix-untested">—</span>';
  const cls = cell.ok ? 'matrix-ok' : 'matrix-fail';
  const label = cell.status != null ? `HTTP ${cell.status}` : (cell.errorCode || 'ошибка');
  const detail = [
    label,
    cell.ms != null ? `${cell.ms} мс` : null,
    cell.okCount != null && cell.failCount != null && cell.okCount + cell.failCount > 1
      ? `${cell.okCount}/${cell.okCount + cell.failCount}` : null,
    cell.error ? String(cell.error).slice(0, 120) : null,
  ].filter(Boolean).join(' · ');
  return `<span class="${cls}" title="${esc(detail)}">${esc(label)}</span>`;
}

function renderMatrix(s) {
  const body = $('matrixBody');
  const head = $('matrixHead');
  if (!body || !head) return;
  const matrix = s && s.profileMatrix;
  const targets = (matrix && matrix.targets) || [];
  const profiles = (matrix && matrix.profiles) || [];
  const active = (s && s.settings && s.settings.activeProfile) || null;
  const invalidList = Array.isArray(s && s.invalidProfiles) ? s.invalidProfiles : [];
  const hasMV = typeof window.MatrixView !== 'undefined';

  head.innerHTML = '<th>Профиль</th>' + targets.map(t => `<th title="${esc(t)}">${esc(t)}</th>`).join('') + '<th>Оценка</th><th>Действие</th>';

  const rec = hasMV && typeof window.MatrixView.buildRecommendations === 'function'
    ? window.MatrixView.buildRecommendations(profiles, { activeProfile: active, invalid: invalidList, recommendedCount: 3, targets })
    : { recommendedName: null, recommended: [], working: [], byName: {} };

  const recLine = $('matrixRecommendation');
  if (recLine) {
    if (rec.recommendedName) {
      const also = rec.recommended.filter(n => n !== rec.recommendedName);
      recLine.textContent = `Рекомендуется: ${rec.recommendedName}${also.length ? ` (также: ${also.join(', ')})` : ''}. ` +
        `Рабочие профили тоже подходят. Активный сейчас профиль: ${active || 'не выбран'} — подбор его не меняет.`;
      recLine.classList.remove('muted');
    } else {
      recLine.textContent = 'Рекомендуется: пока нет подходящих по результатам тестов — вы можете выбрать и применить любой профиль вручную.';
      recLine.classList.add('muted');
    }
  }

  const visible = hasMV
    ? window.MatrixView.filterAndSort(profiles, { filter: matrixFilter, sort: matrixSort, invalid: invalidList })
    : profiles;
  if (!visible.length) {
    const reason = profiles.length ? 'Нет профилей для выбранного фильтра' : 'Нет данных';
    body.innerHTML = `<tr><td class="diag-empty" colspan="${targets.length + 3}">${esc(reason)}</td></tr>`;
  } else {
    body.innerHTML = visible.map(p => {
      const info = (rec.byName && rec.byName[p.name]) || { label: '', active: p.name === active, invalid: invalidList.includes(p.name), note: '' };
      const isActive = p.name === active || !!info.active;
      const bad = !!info.invalid || invalidList.includes(p.name);
      const mark = isActive ? ' <span class="matrix-active" title="Активный профиль">★</span>' : '';
      const invalidMark = bad
        ? ' <span class="matrix-invalid" title="Ошибка запуска: не входит в рекомендации, доступен для ручного выбора">⚠ невалиден</span>'
        : '';
      let badgeHtml;
      if (info.label === 'Рекомендуется') {
        badgeHtml = `<span class="matrix-badge rec" title="${esc(info.note)}">Рекомендуется</span>`;
      } else if (info.label === 'Рабочий') {
        badgeHtml = `<span class="matrix-badge working" title="${esc(info.note)}">Рабочий</span>`;
      } else if (bad) {
        badgeHtml = `<span class="matrix-badge muted" title="${esc(info.note)}">Ручной выбор</span>`;
      } else {
        const st = hasMV ? window.MatrixView.stats(p) : null;
        const fallback = p.tested === false ? 'Не проверен' : (st && st.tested ? `${st.ok}/${st.ok + st.fail} OK` : '—');
        badgeHtml = `<span class="matrix-badge muted" title="${esc(info.note || '')}">${esc(fallback)}</span>`;
      }
      const cells = targets.map(t => `<td>${renderMatrixCell(p.cells && p.cells[t])}</td>`).join('');
      const rowCls = [isActive ? 'matrix-row-active' : '', bad ? 'matrix-row-invalid' : ''].filter(Boolean).join(' ');
      const chooseBtn = `<button type="button" class="btn small" data-apply-profile="${esc(p.name)}" title="Применить этот профиль сейчас">Выбрать</button>`;
      return `<tr${rowCls ? ` class="${rowCls}"` : ''}><td class="matrix-profile" title="${esc(info.note || p.name)}">${esc(p.name || '—')}${mark}${invalidMark}</td>${cells}<td class="matrix-score">${badgeHtml}</td><td class="matrix-action">${chooseBtn}</td></tr>`;
    }).join('');
  }
  const shown = $('matrixShown'); if (shown) shown.textContent = visible.length;
  const tested = $('matrixTested'); if (tested) tested.textContent = matrix ? matrix.testedCount : 0;
  const total = $('matrixTotal'); if (total) total.textContent = profiles.length;
}

function setRunProgress(data) {
  const el = $('runProgress');
  const runBtn = $('btnRunAll');
  const cancelBtn = $('btnCancelRunAll');
  if (!data) {
    if (el) { el.classList.add('hidden'); el.textContent = ''; }
    runActive = false;
    if (runBtn) runBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = true;
    return;
  }
  runActive = true;
  if (runBtn) runBtn.disabled = true;
  if (cancelBtn) cancelBtn.disabled = false;
  if (!el) return;
  const step = (data.index != null && data.total != null) ? `${data.index + 1}/${data.total}` : '';
  const result = data.result || {};
  const outcome = data.result ? (result.decision === 'applied' ? `OK ${result.okCount}/${result.total}` : result.decision) : 'старт';
  el.classList.remove('hidden');
  el.textContent = `Прогон ${data.runId || ''} · ${step} · ${data.profile || '—'} · ${outcome}`;
}

function renderCheck(check) {
  const meta = $('lastCheckMeta');
  if (!meta) return;
  if (!check) {
    meta.textContent = 'Проверка ещё не выполнялась';
    return;
  }
  const view = window.StatusView ? window.StatusView.checkSummary(check) : null;
  const summary = view ? view.detail : `${check.okCount}/${check.total} OK · ${check.overallOk ? 'стабильно' : 'деградация'}`;
  meta.textContent = `${new Date(check.ts).toLocaleString()} · ${summary}`;
}

function renderOverall(s) {
  const el = $('overallStrip');
  if (!el || !window.StatusView) return;
  const view = window.StatusView.overallSummary(s);
  el.className = `overall-strip ${view.state}`;
  setDot('dotOverall', view.state === 'ok' ? 'ok' : view.state === 'bad' ? 'bad' : view.state === 'warn' ? 'warn' : '');
  const title = $('overallTitle'); if (title) title.textContent = view.title;
  const detail = $('overallDetail'); if (detail) detail.textContent = view.detail;
}

function renderOnboarding(s) {
  const card = $('onboardingCard');
  if (!card) return;
  const hasProfile = !!(s && s.settings && s.settings.activeProfile);
  card.classList.toggle('hidden', hasProfile || onboardingDismissed());
}

function renderStats(stats, profiles) {
  const el = $('statsSummary');
  const prof = (stats && stats.profiles) || {};
  const rows = (profiles || []).map(p => {
    const s = prof[p] || { success: 0, fail: 0 };
    const total = (s.success || 0) + (s.fail || 0);
    if (!total) return null;
    const rate = Math.round((s.success / total) * 100);
    return `${p}: ${rate}% (${s.success}/${total})`;
  }).filter(Boolean).slice(0, 8);
  el.textContent = rows.length ? 'История профилей: ' + rows.join(' · ') : 'История успешности профилей пока пустая.';
}

function renderStatus(s) {
  currentStatus = s;
  const admin = !!s.isAdmin;
  $('adminBanner').classList.toggle('hidden', admin);
  setDot('dotAdmin', admin ? 'ok' : 'warn');
  $('sideAdmin').textContent = admin ? 'Администратор' : 'Нет прав';

  const voice = s.voice || {};
  setDot('dotVoice', voice.active ? 'warn' : 'ok');
  $('sideVoice').textContent = voice.active
    ? `Активен (${voice.endpointCount || 0} UDP)`
    : 'Нет';
  $('voiceBanner').classList.toggle('hidden', !voice.active);

  const invalidProfiles = Array.isArray(s.invalidProfiles) ? s.invalidProfiles : [];
  const blockedBanner = $('blockedBanner');
  if (blockedBanner) {
    blockedBanner.classList.toggle('hidden', invalidProfiles.length === 0);
    blockedBanner.textContent = invalidProfiles.length
      ? `Профили с ошибкой запуска: ${invalidProfiles.join(', ')}. Каждый такой профиль не входит в рекомендации, доступен для ручного выбора (⚠ в таблице).`
      : '';
  }

  const sel = $('profileSelect');
  const currentSel = sel.value;
  sel.innerHTML = '';
  for (const p of (s.profiles || [])) {
    const opt = document.createElement('option');
    opt.value = p; opt.textContent = p;
    sel.appendChild(opt);
  }
  const target = (profileSelectDirty && currentSel) ? currentSel : (s.settings.activeProfile || currentSel || s.settings.lastGoodProfile);
  if (target && [...sel.options].some(o => o.value === target)) sel.value = target;

  const winws = s.winws || {};
  const running = !!winws.running;
  setDot('dotWinws', running ? 'ok' : 'bad');
  $('sideWinws').textContent = running ? (s.settings.activeProfile || 'Запущен') : 'Остановлен';

  const svc = s.service || {};
  setDot('dotService', svc.running ? 'ok' : svc.installed ? 'warn' : '');
  $('sideService').textContent = svc.installed ? (svc.running ? 'Работает' : 'Остановлена') : 'Не установлена';

  const tg = s.telegram || {};
  const tgOk = !!(tg.running || tg.reachable);
  setDot('dotTg', tgOk ? 'ok' : 'bad');
  $('sideTg').textContent = tgOk ? 'Доступен' : (tg.running ? 'Запущен, нет TCP' : 'Остановлен');

  const mon = s.monitor || {};
  setDot('dotMon', mon.running ? 'ok' : 'warn');
    $('sideMon').textContent = (s.monitor && s.monitor.running) ? 'Активен' : 'Остановлен';
  const vpn = s.vpn || {};
  const vpnMatches = (vpn.pauseMatches && vpn.pauseMatches.length ? vpn.pauseMatches : vpn.matches) || [];
  const vpnWaiting = vpn.state === 'paused' && (vpn.active === false || vpn.waiting === true);
  setDot('dotVpn', vpn.state === 'paused' ? 'warn' : vpn.active ? 'warn' : (vpn.state === 'off' ? '' : 'ok'));
  $('sideVpn').textContent = vpn.state === 'paused'
    ? (vpnWaiting ? 'Возобновление' : 'Пауза обхода')
    : vpn.active ? 'Обнаружен' : (vpn.state === 'off' ? 'Выкл' : 'Нет');
  $('sideVpn').title = vpnMatches.join('\n');
  const vpnStateEl = $('vpnState');
  if (vpnStateEl) {
    if (vpn.state === 'off') {
      vpnStateEl.textContent = 'VPN-пауза выключена.';
    } else if (vpnWaiting) {
      const inSec = vpn.resumeInSec != null ? ` Возобновление через ~${vpn.resumeInSec} с.` : '';
      vpnStateEl.textContent = `VPN-клиент не обнаружен.${inSec} Обход можно вернуть сразу.`;
    } else if (vpn.state === 'paused') {
      vpnStateEl.textContent = `Обход на паузе: обнаружено ${vpnMatches.join(', ') || 'VPN'}.`;
    } else if (vpn.active) {
      vpnStateEl.textContent = `Обнаружено: ${vpnMatches.join(', ')}. Обход будет приостановлен.`;
    } else {
      vpnStateEl.textContent = 'VPN не обнаружен.';
    }
    vpnStateEl.title = vpnMatches.join('\n');
  }
  const btnResumeVpn = $('btnResumeVpn');
  if (btnResumeVpn) btnResumeVpn.classList.toggle('hidden', !(vpn.state === 'paused' || vpn.pausedByUs));
  renderOverall(s);
  renderOnboarding(s);
  renderDiagnostics(s);
  renderMatrix(s);

  $('tgHost').value = s.settings.tgProxy?.host || '127.0.0.1';
  $('tgPort').value = s.settings.tgProxy?.port || 1080;
  $('tgSecret').value = s.settings.tgProxy?.secret || '';
  $('monInterval').value = s.settings.monitorIntervalSec;
  $('monTimeout').value = s.settings.probeTimeoutMs;
  $('monFail').value = s.settings.failThreshold;
  $('monCooldown').value = s.settings.cooldownSec;
  $('chkAutoSelect').checked = !!s.settings.autoSelect;
  $('chkTgAuto').checked = !!s.settings.tgAutoStart;
  const telemetryBox = $('chkTelemetry'); if (telemetryBox) telemetryBox.checked = s.telemetry?.enabled !== false;
  const autoUpdateBox = $('chkAutoUpdate'); if (autoUpdateBox) autoUpdateBox.checked = s.settings?.autoUpdate !== false;
  const autoUpdateSec = $('autoUpdateCheckSec'); if (autoUpdateSec) autoUpdateSec.value = s.settings?.autoUpdateCheckSec || 1800;
  const autoFlowsealBox = $('chkAutoFlowseal'); if (autoFlowsealBox) autoFlowsealBox.checked = s.settings?.autoFlowsealSync !== false;
  const vpnCfg = (s.settings && s.settings.vpnPause) || {};
  const vpnAdapters = $('vpnAdapters'); if (vpnAdapters) vpnAdapters.value = (vpnCfg.adapters || []).join(', ');
  const vpnProcesses = $('vpnProcesses'); if (vpnProcesses) vpnProcesses.value = (vpnCfg.processes || []).join(', ');
  const vpnPauseDelay = $('vpnPauseDelay'); if (vpnPauseDelay) vpnPauseDelay.value = vpnCfg.pauseDelaySec != null ? vpnCfg.pauseDelaySec : 15;
  const vpnResumeDelay = $('vpnResumeDelay'); if (vpnResumeDelay) vpnResumeDelay.value = vpnCfg.resumeDelaySec != null ? vpnCfg.resumeDelaySec : 120;
  document.querySelectorAll('#vpnSegment .seg').forEach(b => b.classList.toggle('active', b.dataset.mode === (vpnCfg.mode || 'auto')));
  $('tgLinkInline').textContent = tg.link || '—';

  updateModeUI(s.settings.winwsMode || 'user');
  renderCheck(mon.lastCheck);
  renderStats(s.stats, s.profiles);
}

function renderUpdateState(state) {
  const label = $('updateState');
  const progress = $('updateProgress');
  if (!label || !state) return;
  const version = state.currentVersion || '—';
  let text = `Версия: ${version}`;
  if (state.latestVersion) text += ` · доступна ${state.latestVersion}`;
  if (state.error) text += ` · ошибка: ${String(state.error).slice(0, 120)}`;
  label.textContent = text;
  if (progress) {
    const messages = {
      idle: 'Проверка обновлений не выполнялась',
      checking: 'Проверка GitHub Releases…',
      available: 'Доступна новая версия — скачайте обновление',
      current: 'Установлена актуальная версия',
      downloading: 'Загрузка архива…',
      extracting: 'Проверка и распаковка архива…',
      ready: 'Обновление готово к установке',
      applying: 'Установка и перезапуск…',
      error: 'Ошибка обновления — подробности в логе',
    };
    progress.textContent = state.message || messages[state.phase] || '...';
  }
  const applyBtn = $('btnApplyUpdate');
  if (applyBtn) applyBtn.disabled = !state.staged;
}

function renderFlowsealState(state) {
  const label = $('flowsealState');
  const progress = $('flowsealProgress');
  if (!label || !state) return;
  const installed = state.installedVersion || '—';
  const latest = state.latestVersion || '—';
  let text = `Flowseal: установлен ${installed}`;
  if (state.latestVersion) text += ` · latest ${latest}`;
  if (state.error) text += ` · ошибка: ${String(state.error).slice(0, 120)}`;
  label.textContent = text;
  if (progress) {
    const messages = {
      idle: 'Нажмите «Проверить Flowseal», чтобы сравнить версии и конфиги.',
      checking: 'Проверка релиза Flowseal…',
      downloading: 'Скачивание архива Flowseal…',
      extracting: 'Распаковка и сравнение конфигов…',
      ready: 'Есть отличия — выберите файлы и нажмите «Синхронизировать выбранные».',
      current: 'Отличий нет (или уже синхронизировано).',
      applying: 'Применение выбранных изменений…',
      error: 'Ошибка синхронизации Flowseal — подробности в логе.',
    };
    progress.textContent = state.message || messages[state.phase] || '...';
  }
  renderFlowsealPlan(state.plan, state.summary);
  const applyBtn = $('btnApplyFlowseal');
  if (applyBtn) {
    const changed = (state.summary && state.summary.changed) || 0;
    applyBtn.disabled = !(state.phase === 'ready' && changed > 0);
  }
}

function renderFlowsealPlan(plan, summary) {
  const box = $('flowsealDetails');
  const list = $('flowsealPlanList');
  const meta = $('flowsealPlanMeta');
  const summaryEl = $('flowsealSummary');
  if (!box || !list) return;
  const items = Array.isArray(plan) ? plan : [];
  const changed = items.filter((x) => x.status !== 'same');
  box.classList.toggle('hidden', items.length === 0);
  if (summaryEl) summaryEl.textContent = changed.length ? `Отличия Flowseal (${changed.length})` : 'Отличия Flowseal (нет)';
  if (meta) meta.textContent = summary ? `всего ${summary.total}, изменить ${summary.change}, добавить ${summary.add}, без изменений ${summary.same}` : '';
  list.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'flowseal-item';
    const head = document.createElement('div');
    head.className = 'flowseal-item-head';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'flowseal-select';
    cb.dataset.dest = item.dest;
    // Lists are shown with diff but not selected by default to avoid overwriting local tweaks.
    cb.checked = item.status !== 'same' && item.kind !== 'list-diff';
    cb.disabled = item.status === 'same';
    const name = document.createElement('code');
    name.textContent = item.dest;
    const badge = document.createElement('span');
    badge.className = `flowseal-badge ${item.status}`;
    badge.textContent = item.status === 'same' ? 'совпадает' : (item.status === 'add' ? 'новый' : 'изменён');
    const kind = document.createElement('span');
    kind.className = 'flowseal-kind';
    kind.textContent = item.kind || '';
    head.appendChild(cb);
    head.appendChild(name);
    head.appendChild(badge);
    head.appendChild(kind);
    row.appendChild(head);
    if (item.diff && Array.isArray(item.diff.lines) && item.diff.lines.length) {
      const pre = document.createElement('pre');
      pre.className = 'flowseal-diff';
      pre.innerHTML = item.diff.lines.map((l) => {
        const cls = l.t === '+' ? 'add' : (l.t === '-' ? 'del' : '');
        const txt = esc((l.t === '…' ? '…' : l.t) + ' ' + (l.s ?? ''));
        return `<span class="${cls}">${txt}</span>`;
      }).join('\n');
      row.appendChild(pre);
    }
    list.appendChild(row);
  }
  const selectAll = $('flowsealSelectAll');
  if (selectAll) {
    selectAll.checked = changed.length > 0 && changed.every((c) => {
      const el = list.querySelector(`input.flowseal-select[data-dest="${CSS.escape(c.dest)}"]`);
      return !el || el.checked;
    });
  }
}

function selectedFlowsealDests() {
  return Array.from(document.querySelectorAll('input.flowseal-select:checked')).map((el) => el.dataset.dest).filter(Boolean);
}

async function refresh() {
  try {
    const s = await window.api.getStatus();
    renderStatus(s);
    renderUpdateState(s.update);
    renderFlowsealState(s.flowseal);
  } catch (e) { setBanner('Ошибка статуса: ' + e.message, 'error'); }
}
async function refreshLogs() {
  try {
    const lines = await window.api.getLogs(450);
    const el = $('logView');
    el.textContent = lines.join('\n');
    el.scrollTop = el.scrollHeight;
  } catch {}
}

async function withBusy(btn, label, fn) {
  const orig = btn.textContent; btn.disabled = true; btn.textContent = label;
  try { await fn(); }
  catch (e) { setBanner('Ошибка: ' + (e && e.message ? e.message : String(e)), 'error'); }
  finally { btn.disabled = false; btn.textContent = orig; }
}

async function saveAndRefresh() {
  await window.api.saveSettings(gatherSettingsPatch());
  await refresh();
}

async function finishProfileApply(profile, r) {
  if (r && r.status) renderStatus(r.status);
  if (r && r.ok) {
    profileSelectDirty = false;
    const sel = $('profileSelect');
    if (sel && [...sel.options].some(o => o.value === profile)) sel.value = profile;
    setBanner(`Профиль применён: ${profile}`, 'ok');
  } else {
    const msg = r && r.result && (r.result.message || r.result.hint);
    setBanner(msg || `Не удалось применить: ${profile}. Запустите от имени администратора.`, 'error');
  }
  await refresh();
  await refreshLogs();
}

async function applyChosenProfile(profile) {
  if (!profile) { setBanner('Выберите профиль для применения', 'warn'); return { ok: false }; }
  try {
    const r = await window.api.applyProfile(profile);
    await finishProfileApply(profile, r);
    return r;
  } catch (e) {
    setBanner('Ошибка применения профиля: ' + (e && e.message ? e.message : String(e)), 'error');
    return { ok: false, error: e.message };
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('#modeSegment .seg').forEach(btn => {
    btn.addEventListener('click', async () => {
      updateModeUI(btn.dataset.mode);
      await saveAndRefresh();
      setBanner(btn.dataset.mode === 'service' ? 'Режим: служба Windows' : 'Режим: пользовательский процесс', 'ok');
    });
  });

  const profileSelectEl = $('profileSelect');
  if (profileSelectEl) profileSelectEl.addEventListener('change', () => { profileSelectDirty = true; });

  if ($('matrixBody')) $('matrixBody').addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-apply-profile]') : null;
    if (!btn || btn.disabled) return;
    const name = btn.getAttribute('data-apply-profile');
    withBusy(btn, '…', async () => { await applyChosenProfile(name); });
  });

  document.querySelectorAll('#vpnSegment .seg').forEach(btn => {
    btn.addEventListener('click', async () => {
      const mode = btn.dataset.mode || 'auto';
      document.querySelectorAll('#vpnSegment .seg').forEach(b => b.classList.toggle('active', b === btn));
      try {
        await saveAndRefresh();
        if (mode === 'off') {
          const r = await window.api.resumeVpnBypass();
          if (r && r.status) renderStatus(r.status);
        }
        setBanner(mode === 'off' ? 'VPN-пауза выключена, обход возобновлён' : 'VPN-пауза включена (авто)', 'ok');
      } catch (e) {
        setBanner('Ошибка настройки VPN-паузы: ' + (e && e.message ? e.message : String(e)), 'error');
      }
    });
  });

  document.addEventListener('click', (ev) => {
    const el = ev.target && ev.target.closest ? ev.target.closest('button, .seg') : null;
    if (!el || !window.api || !window.api.trackUi) return;
    pendingClickMeta = { id: el.id || el.dataset.mode || el.className, action: 'click' };
    setTimeout(sendClickTelemetry, 2000);
  }, true);

  document.querySelectorAll('#diagFilter [data-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      diagFilter = btn.dataset.filter;
      document.querySelectorAll('#diagFilter [data-filter]').forEach(b => b.classList.toggle('active', b === btn));
      if (currentStatus) renderDiagnostics(currentStatus);
    });
  });
  document.querySelectorAll('#matrixFilter [data-mfilter]').forEach(btn => {
    btn.addEventListener('click', () => {
      matrixFilter = btn.dataset.mfilter;
      document.querySelectorAll('#matrixFilter [data-mfilter]').forEach(b => b.classList.toggle('active', b === btn));
      if (currentStatus) renderMatrix(currentStatus);
    });
  });
  const matrixSortEl = $('matrixSort');
  if (matrixSortEl) matrixSortEl.addEventListener('change', () => {
    matrixSort = matrixSortEl.value || 'best';
    if (currentStatus) renderMatrix(currentStatus);
  });
  const onboardingDismiss = $('btnOnboardingDismiss');
  if (onboardingDismiss) onboardingDismiss.onclick = () => {
    try { localStorage.setItem(ONBOARDING_KEY, '1'); } catch {}
    const card = $('onboardingCard'); if (card) card.classList.add('hidden');
  };
  const btnDiagRows = $('btnDiagRefresh');
  if (btnDiagRows) btnDiagRows.onclick = () => withBusy(btnDiagRows, 'Обновление…', async () => {
    const d = await window.api.getDiagnostics(300);
    if (currentStatus) {
      currentStatus.diagnostics = d.diagnostics || [];
      renderDiagnostics(currentStatus);
    }
    setBanner('Таблица диагностики обновлена', 'ok');
  });

  const btnRunAll = $('btnRunAll');
  if (btnRunAll) btnRunAll.onclick = () => withBusy(btnRunAll, 'Подбор…', async () => {
    if (runActive) { setBanner('Активный подбор уже идёт', 'warn'); return; }
    const CRITICAL_BLOCK_TEXT = 'все таргеты провалены, провайдер заблокировал все методы обхода';
    setRunProgress({ index: 0, total: 0, profile: 'запуск' });
    try {
      const r = await window.api.runAllProfiles();
      const restored = (r && r.restoredProfile) || (currentStatus && currentStatus.settings && currentStatus.settings.activeProfile) || 'прежний профиль';
      const restoreNote = r && r.restoreOk === false
        ? `Ваш профиль (${restored}) не удалось вернуть автоматически — ручной выбор профиля доступен в таблице и списке.`
        : `Ваш профиль: ${restored} (возвращён после теста).`;
      if (!r || r.reason === 'voice-active') {
        setBanner('Голос активен — прогон «Активного подбора» отложен, ручной выбор и применение профиля доступны', 'warn');
      } else if (r.aborted) {
        const abortReason = r.reason === 'voice-started'
          ? 'начался голос в Discord'
          : (r.reason === 'cancelled' ? 'отменено пользователем' : (r.reason || 'отмена'));
        setBanner(`Прогон прерван (${abortReason}). ${restoreNote}`, 'warn');
      } else if (r.criticalBlocked) {
        setBanner(`${CRITICAL_BLOCK_TEXT}. Метки «Рекомендуется» в таблице обновлены. ${restoreNote}`, 'error');
      } else if (r.ok === false) {
        setBanner(`Активный подбор не выполнен: ${r.reason || 'неизвестная причина'}. Ручной выбор профиля доступен.`, 'warn');
      } else if (r.winner) {
        setBanner(`Проверка завершена. Рекомендуется: ${r.winner} (отмечен в таблице, вместе с профилями «Рабочий»). ${restoreNote}`, 'ok');
      } else {
        setBanner(`Подходящий профиль не найден — метки «Рекомендуется» не выставлены. ${restoreNote}`, 'warn');
      }
      await refresh(); await refreshLogs();
    } finally { setRunProgress(null); }
  });
  const btnCancelRunAll = $('btnCancelRunAll');
  if (btnCancelRunAll) btnCancelRunAll.onclick = () => withBusy(btnCancelRunAll, 'Отмена…', async () => {
    const r = await window.api.cancelRunAllProfiles();
    setBanner(r && r.ok ? 'Отмена отправлена' : 'Активного прогона нет', r && r.ok ? 'warn' : 'info');
  });
  const btnMatrixRefresh = $('btnMatrixRefresh');
  if (btnMatrixRefresh) btnMatrixRefresh.onclick = () => withBusy(btnMatrixRefresh, 'Обновление…', async () => {
    const m = await window.api.getProfileMatrix();
    if (currentStatus && m) { currentStatus.profileMatrix = m; renderMatrix(currentStatus); }
    setBanner('Матрица профилей обновлена', 'ok');
  });
  if (window.api.onRunProgress) unsubscribeRunProgress = window.api.onRunProgress((data) => {
    setRunProgress(data);
  });
  window.addEventListener('beforeunload', () => {
    if (unsubscribeRunProgress) { try { unsubscribeRunProgress(); } catch {} }
    unsubscribeRunProgress = null;
    if (unsubscribeUpdateProgress) { try { unsubscribeUpdateProgress(); } catch {} }
    unsubscribeUpdateProgress = null;
  });

  const btnCheckUpdate = $('btnCheckUpdate');
  if (btnCheckUpdate) btnCheckUpdate.onclick = () => withBusy(btnCheckUpdate, 'Проверка…', async () => {
    const r = await window.api.checkForUpdates();
    renderUpdateState(await window.api.getUpdateState());
    setBanner(r && r.available ? `Доступна версия ${r.latestVersion}` : 'Актуальная версия уже установлена', r && r.available ? 'warn' : 'ok');
  });
  const btnDownloadUpdate = $('btnDownloadUpdate');
  if (btnDownloadUpdate) btnDownloadUpdate.onclick = () => withBusy(btnDownloadUpdate, 'Загрузка…', async () => {
    const r = await window.api.downloadUpdate();
    renderUpdateState(await window.api.getUpdateState());
    setBanner(r && r.ok ? 'Обновление скачано и проверено' : 'Не удалось скачать обновление', r && r.ok ? 'ok' : 'error');
  });
  const btnApplyUpdate = $('btnApplyUpdate');
  if (btnApplyUpdate) btnApplyUpdate.onclick = () => withBusy(btnApplyUpdate, 'Установка…', async () => {
    const r = await window.api.applyUpdate();
    setBanner(r && r.ok ? 'Установка обновления… приложение перезапустится' : 'Обновление не готово к установке', r && r.ok ? 'ok' : 'warn');
  });
  if (window.api.onUpdateProgress) unsubscribeUpdateProgress = window.api.onUpdateProgress((data) => renderUpdateState(data));

  const btnCheckFlowseal = $('btnCheckFlowseal');
  if (btnCheckFlowseal) btnCheckFlowseal.onclick = () => withBusy(btnCheckFlowseal, 'Проверка…', async () => {
    const r = await window.api.checkFlowseal();
    renderFlowsealState(r);
    const changed = (r && r.summary && r.summary.changed) || 0;
    setBanner(changed ? `Flowseal: найдено отличий ${changed}. Выберите файлы и синхронизируйте.` : 'Flowseal: отличий не найдено', changed ? 'warn' : 'ok');
  });
  const btnApplyFlowseal = $('btnApplyFlowseal');
  if (btnApplyFlowseal) btnApplyFlowseal.onclick = () => withBusy(btnApplyFlowseal, 'Синхронизация…', async () => {
    const selected = selectedFlowsealDests();
    if (!selected.length) { setBanner('Не выбрано ни одного файла для синхронизации', 'warn'); return; }
    const r = await window.api.applyFlowsealSync({ selected });
    renderFlowsealState(r);
    await refresh();
    setBanner(r && r.ok ? `Flowseal синхронизирован: ${(r.applied||[]).length} файл(ов)` : 'Синхронизация Flowseal не выполнена', r && r.ok ? 'ok' : 'warn');
  });
  const flowsealSelectAll = $('flowsealSelectAll');
  if (flowsealSelectAll) flowsealSelectAll.addEventListener('change', () => {
    document.querySelectorAll('input.flowseal-select:not(:disabled)').forEach((el) => { el.checked = flowsealSelectAll.checked; });
  });
  if (window.api.onFlowsealProgress) window.api.onFlowsealProgress((data) => renderFlowsealState(data));

  $('btnRefresh').onclick = () => withBusy($('btnRefresh'), 'Обновление…', async () => { await refresh(); await refreshLogs(); setBanner('Статус обновлён', 'ok'); });
  const btnDiag = $('btnExportDiag'); if (btnDiag) btnDiag.onclick = () => withBusy(btnDiag, 'Экспорт...', async () => { const r = await window.api.exportDiagnostics(); if (r && r.ok) setBanner('Диагностика сохранена: ' + r.path, 'ok'); else if (r && !r.canceled) setBanner('Не удалось экспортировать диагностику', 'error'); });
  $('btnProbe').onclick = () => withBusy($('btnProbe'), 'Проверка…', async () => {
    const r = await window.api.probeNow(); if (r.check) renderCheck(r.check); if (r.status) renderStatus(r.status); await refreshLogs();
    setBanner(r.check?.overallOk ? 'Проверка: цели доступны' : 'Проверка: есть деградация/недоступность', r.check?.overallOk ? 'ok' : 'warn');
  });

  $('btnApply').onclick = () => withBusy($('btnApply'), 'Применяю…', async () => {
    const profile = $('profileSelect').value;
    profileSelectDirty = false;
    await saveAndRefresh();
    const r = await window.api.applyProfile(profile);
    await finishProfileApply(profile, r);
  });

  $('btnStopBypass').onclick = () => withBusy($('btnStopBypass'), 'Останавливаю…', async () => {
    const r = await window.api.stopBypass(); if (r.status) renderStatus(r.status); await refreshLogs();
    setBanner('Bypass остановлен', 'ok');
  });

  const btnResumeVpn = $('btnResumeVpn');
  if (btnResumeVpn) btnResumeVpn.onclick = () => withBusy(btnResumeVpn, 'Возобновляю…', async () => {
    const r = await window.api.resumeVpnBypass();
    if (r && r.status) renderStatus(r.status);
    await refreshLogs();
    setBanner(r && r.ok ? 'Обход возобновлён' : 'Возобновить обход не удалось', r && r.ok ? 'ok' : 'error');
  });

  $('btnInstallService').onclick = () => withBusy($('btnInstallService'), 'Служба…', async () => {
    const profile = $('profileSelect').value;
    profileSelectDirty = false;
    await window.api.saveSettings({ ...gatherSettingsPatch(), winwsMode: 'service' });
    updateModeUI('service');
    const r = await window.api.startService(profile);
    if (r.ok) profileSelectDirty = false;
    if (r.status) renderStatus(r.status); await refreshLogs();
    setBanner(r.ok ? 'Служба zapret установлена/запущена' : (r.result?.hint || r.result?.error || 'Ошибка службы. Нужны права администратора.'), r.ok ? 'ok' : 'error');
  });

  $('btnRemoveService').onclick = () => withBusy($('btnRemoveService'), 'Удаление…', async () => {
    const r = await window.api.removeService(); if (r.status) renderStatus(r.status); await refreshLogs();
    setBanner(r.ok ? 'Служба удалена' : 'Не удалось удалить службу', r.ok ? 'ok' : 'error');
  });

  $('btnStartTg').onclick = () => withBusy($('btnStartTg'), 'Запуск…', async () => { await saveAndRefresh(); const r = await window.api.startTg(); if (r.status) renderStatus(r.status); await refreshLogs(); setBanner(r.ok ? 'TgWsProxy запущен' : 'Не удалось запустить TgWsProxy', r.ok ? 'ok' : 'error'); });
  $('btnStopTg').onclick = () => withBusy($('btnStopTg'), 'Остановка…', async () => { const r = await window.api.stopTg(); if (r.status) renderStatus(r.status); await refreshLogs(); setBanner('TgWsProxy остановлен', 'ok'); });
  $('btnSaveTg').onclick = () => withBusy($('btnSaveTg'), 'Сохранение…', async () => { await saveAndRefresh(); setBanner('Настройки Telegram сохранены', 'ok'); });
  $('btnSaveMon').onclick = () => withBusy($('btnSaveMon'), 'Сохранение…', async () => { await saveAndRefresh(); setBanner('Настройки мониторинга сохранены', 'ok'); });
  $('btnSaveVpn').onclick = () => withBusy($('btnSaveVpn'), 'Сохранение:', async () => { await saveAndRefresh(); setBanner('Настройки VPN-паузы сохранены', 'ok'); });
  $('btnReloadLogs').onclick = () => refreshLogs();

  ['monInterval','monTimeout','monFail','monCooldown','chkAutoSelect','chkTgAuto','chkTelemetry','chkAutoUpdate','chkAutoFlowseal','autoUpdateCheckSec','tgHost','tgPort','tgSecret','vpnAdapters','vpnProcesses','vpnPauseDelay','vpnResumeDelay'].forEach(id => {
    const el = $(id); if (!el) return;
    el.addEventListener('change', scheduleSettingsSave);
  });

  window.api.on('check', (check) => { renderCheck(check); refresh(); });
  window.api.on('status', (data) => {
    if (data && data.message) {
      const blocked = /провал|заблокир/i.test(data.message);
      const deferred = !blocked && /discord|голос/i.test(data.message);
      setBanner(data.message, blocked ? 'error' : deferred ? 'warn' : 'info');
    }
    refresh();
  });

  refresh(); refreshLogs();
  setInterval(refresh, 12000);
  setInterval(refreshLogs, 10000);
});
