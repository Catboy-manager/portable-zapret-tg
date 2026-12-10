// Pure presentation helpers for the status strip. Kept as a tiny UMD module so
// the Electron renderer can load it with a normal <script> tag and the Node
// test runner can require it directly.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.StatusView = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function asNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function names(value) {
    return Array.isArray(value) ? value.filter(Boolean) : [];
  }

  function checkSummary(check) {
    if (!check) {
      return {
        state: 'info',
        title: 'Проверка ещё не выполнялась',
        detail: 'Нажмите «Проверить сейчас», чтобы увидеть доступность целей.',
        criticalText: '—',
        infoText: '—',
        failed: [],
      };
    }
    const criticalTotal = asNumber(check.criticalTotal);
    const criticalOk = asNumber(check.criticalOk);
    const infoTotal = asNumber(check.nonCriticalTotal);
    const infoOk = asNumber(check.nonCriticalOk);
    const failed = names(check.failedTargets);
    const failedCritical = names(check.failedCriticalTargets);
    const failedInfo = names(check.failedInformationalTargets);
    const criticalText = criticalTotal ? `${criticalOk}/${criticalTotal}` : '—';
    const infoText = infoTotal ? `${infoOk}/${infoTotal}` : '—';

    const parts = [`Критичные ${criticalText}`];
    if (infoTotal) parts.push(`информационные ${infoText}`);
    if (failed.length) parts.push(`не прошли: ${failed.join(', ')}`);
    if (check.reason) parts.push(`причина: ${check.reason}`);
    const detail = parts.join(' · ');

    if (check.overallOk) {
      const title = failed.length ? 'Критичные цели доступны' : 'Все цели доступны';
      return { state: 'ok', title, detail, criticalText, infoText, failed, failedCritical, failedInfo };
    }
    return {
      state: 'bad',
      title: 'Есть проблемы с доступом',
      detail,
      criticalText,
      infoText,
      failed,
      failedCritical,
      failedInfo,
    };
  }

  function overallSummary(status) {
    if (!status) {
      return { state: 'info', title: 'Нет данных о состоянии', detail: 'Подождите первую проверку статуса.' };
    }
    const settings = status.settings || {};
    const last = status.monitor && status.monitor.lastCheck;
    const serviceRunning = !!(status.service && status.service.running);
    const bypassRunning = !!(status.winws && status.winws.running) || serviceRunning;
    const profile = settings.activeProfile || status.winws && status.winws.profile || '—';

    if (!status.isAdmin) {
      return {
        state: 'warn',
        title: 'Нужны права администратора',
        detail: 'Bypass и служба Windows недоступны. Закройте приложение и запустите ZapretTG.exe от имени администратора.',
      };
    }
    if (status.vpn && status.vpn.state === 'paused') {
      const vpn = status.vpn;
      const matches = (vpn.pauseMatches && vpn.pauseMatches.length ? vpn.pauseMatches : vpn.matches) || [];
      const waiting = vpn.active === false || vpn.waiting === true;
      if (waiting) {
        const inSec = vpn.resumeInSec != null ? ` через ~${vpn.resumeInSec} с` : '';
        return {
          state: 'warn',
          title: 'VPN отключён — возобновляем обход',
          detail: `VPN-клиент больше не обнаружен. winws вернётся автоматически${inSec}; можно возобновить сразу кнопкой «Возобновить обход сейчас».`,
        };
      }
      return {
        state: 'warn',
        title: 'Обход на паузе (VPN)',
        detail: matches.length
          ? `Обнаружено: ${matches.join(', ')}. winws остановлен; профиль вернётся после отключения VPN.`
          : 'VPN активен, winws остановлен. Профиль вернётся автоматически после отключения VPN.',
      };
    }
    if (!bypassRunning) {
      return {
        state: 'warn',
        title: 'Bypass выключен',
        detail: profile !== '—'
          ? `Профиль ${profile} не запущен. Нажмите «Применить профиль» или «Установить/запустить службу».`
          : 'Выберите профиль и нажмите «Применить профиль».',
      };
    }
    if (!last) {
      return {
        state: 'info',
        title: 'Bypass запущен, проверка ещё не выполнялась',
        detail: profile !== '—' ? `Профиль ${profile}. Нажмите «Проверить сейчас».` : 'Нажмите «Проверить сейчас».',
      };
    }

    const check = checkSummary(last);
    const extras = [];
    if (settings.manualProfileLock) extras.push(`ручной lock: ${settings.manualProfile || profile}`);
    if (status.monitor && !status.monitor.running) extras.push('мониторинг выключен');
    return {
      state: check.state,
      title: check.state === 'ok'
        ? (check.failed.length ? 'Критичные цели доступны' : 'Всё работает')
        : check.title,
      detail: [check.detail, ...extras].filter(Boolean).join(' · '),
      failed: check.failed,
    };
  }

  return { checkSummary, overallSummary };
});
