# Fixed Profile Selection (v1.3.7) Implementation Plan

## Goal
Only a fixed user-chosen profile runs (`settings.activeProfile`); there is no automatic profile switching anywhere. The single «Активный подбор» button runs a test and annotates the existing matrix with recommendation marks, then restores the user's profile. Manual selection of different profiles (dropdown + «Применить профиль», or «Выбрать» per matrix row) always applies that profile. After a VPN disconnects (or VPN pause is switched to «Выкл»), the bypass resumes automatically with the user's chosen profile.

## Decisions (confirmed with the user)
- Remove all auto-switch UI and controls: `btnAutoSwitch`, `btnManualLock`, `lockBanner`/`btnClearLock`/`manualLockInfo`, `chkAutoSwitch`.
- Remove `RecoveryTrigger` (`src/recovery.js`), `powerMonitor` resume/unlock hooks, `Monitor.autoSwitch`/`onDegraded`/`onVoiceChecked`, IPC `autoSwitchNow`/`setManualLock` (+ preload bridges).
- `autoSwitchEnabled`, `manualProfileLock`, `manualProfile` are forced to `false`/`false`/`null` in `Storage.loadSettings()` and `Storage.saveSettings()` so existing user `settings.json` cannot re-enable legacy behavior.
- Manual `applyProfile` stops the old user `winws` before starting the new one and saves `activeProfile`/`lastGoodProfile` — no lock fields.
- `runAllProfiles` / `runFullSelection` never apply the winner (`winnerApplied: false` always). `finish(winner, info)` runs once per selection at the end (after any single critical-block retry, on cancel, on mid-run voice start) and restores the profile captured at start (`settings.activeProfile || settings.lastGoodProfile`) via `applyProfile(..., { manual: false })`, unless a VPN tunnel is currently active (bypass stays paused for VPN).
- VPN watcher `resume()` / `resumeNow()` always (re)start `settings.activeProfile || wanted || settings.lastGoodProfile` via `resumeBypass`, return real `{ ok, profile }`, record `vpn_resume` with `profile` and `ok`, and retry on later ticks (`needsResume`) if `resumeBypass` failed. `vpnPause.mode === 'off'` releases any pause immediately; renderer `#vpnSegment` persists `mode` and `saveSettings` triggers `vpnWatcher.tick()` right away. `btnResumeVpn` is visible whenever bypass is on VPN pause.

## TDD Tasks
1. **Tests (Red)**
   - Remove obsolete tests/files for deleted behavior: `tests/resume-full-run.test.js`, `tests/monitor-autoswitch.test.js`, `tests/monitor-matrix-ranking.test.js`, `tests/main-recovery.test.js` (replaced by `tests/fixed-profile-concept.test.js`).
   - Rewrite `monitor-recovery.test.js`, `monitor-voice.test.js`, tail of `monitor-diagnostics.test.js` to assert `Monitor` never switches profiles on degradation/voice/legacy settings.
   - Update `run-all-profiles.test.js` and `full-run-retry.test.js`: `winnerApplied === false` always; `finish` called once (with `winner` or `null` on abort/block) after retry loop, not between attempts; `ok` false on abort/block; early `voice-active` does not call `finish`.
   - Update `main-profile-run.test.js` and `ui-contract.test.js`: source contracts for no auto-switch/lock, `btnApply` ordering, `applyChosenProfile`, matrix `data-apply-profile`, `#vpnSegment` handler, «Активный подбор» label.
   - Update `vpn.test.js` and add `matrix-view.test.js` + storage tests: `resume`/`resumeNow` restore `activeProfile` even if changed during pause, retry on failure, manual resume when not paused; `MatrixView.buildRecommendations` badges and `buildProfileMatrix` `nonCriticalOk`/`nonCriticalTotal`.
   - Run `node --test tests/*.test.js` in `app/` and confirm the new assertions fail before implementation.
2. **Backend (Green)**
   - Delete `app/src/recovery.js`. Clean `app/src/monitor.js` (remove autoSwitch/candidate ranking/profile applying/lock logic).
   - `app/src/storage.js`: force `autoSwitchEnabled:false`, `manualProfileLock:false`, `manualProfile:null`; `saveSettings` returns saved normalized object.
   - `app/src/vpn.js`: `needsResume`, `resume`/`resumeNow` returning `{ ok, profile }`, retry on failed restore, tick hysteresis handles `needsResume`.
   - `app/src/profile-matrix.js`: remove `isManualLocked`/`lockBlocked`; `winnerApplied:false`; `finish` once in `runAllProfiles` (except initial `voice-active`) and once at end of `runFullSelection`; pass `restoredProfile`/`restoreOk` through; `ok: !aborted && !criticalBlocked`; expose `nonCriticalOk`/`nonCriticalTotal` in `buildProfileMatrix`.
   - `app/main.js`: drop `powerMonitor`, `RecoveryTrigger`, `autoSwitchNow`, `setManualLock`; `applyProfile` stops user winws before start; `runFullRun` restores `restoreProfile` in `finish` and reconciles VPN/monitor in `finally` after `runToken = null`; `saveSettings` triggers VPN tick on `vpnPause` patch; `VpnWatcher` `intervalMs: 10000`.
   - `app/preload.js`: drop `autoSwitchNow` and `setManualLock`.
3. **Renderer (Green)**
   - `index.html`: remove lock/auto-switch markup, rewrite help texts and `voiceBanner` for fixed-profile concept, rename `btnRunAll` to «Активный подбор», add `#matrixRecommendation`, update `#matrixSummary`.
   - `matrix-view.js`: add `healthOf` / `buildRecommendations` (`Рекомендуется` top-N healthy non-invalid by `best`, `Рабочий` other healthy, invalid excluded).
   - `renderer.js`: dirty-track `profileSelect` (never clobber user dropdown choice on `refresh()`); shared `applyChosenProfile`; `btnApply` reads value first then saves settings then applies; matrix `★ Активный` / `Рекомендуется` / `Рабочий` / `⚠ невалиден` badges + `Выбрать` button (`colspan = targets.length + 2`) + delegated click; `btnRunAll` summary banners (recommendation + restored profile, `CRITICAL_BLOCK_MESSAGE` on critical block); `#vpnSegment` click handler saving `vpnPause.mode`; `btnResumeVpn` shown while on VPN pause; remove `chkAutoSwitch` and lock references.
   - `status-view.js`: drop `manualProfileLock` extra. `styles.css`: badge/row-active/button styles.
4. **Verify, version, release, update `F:\ZTG`**
   - Full `node --test tests/*.test.js` green; bump `app/package.json` to `1.3.7`.
   - `electron-builder --win dir --x64 -c.directories.output=../dist-1.3.7`; verify `app.asar` contents; zip unpacked dir root files as `dist-1.3.7/ZapretTG-1.3.7-win-x64.zip` (no `config/`, `history/`, `logs/`, `.updates`); compute SHA-256.
   - Commit and push branch + tag `v1.3.7` with `Catboy-manager` credential (`CredReadW`); publish GitHub release `v1.3.7` with asset and plain `SHA256: <hex>` line; verify `releases/latest` → `v1.3.7` and `parseLatestRelease`.
   - Let built-in auto-update update `F:\ZTG` (or ask user to click «Проверить обновления» → «Скачать» → «Установить»); verify new PID/version, profile stability, manual apply of different profiles, «Активный подбор» restore, VPN disconnect resume. Do not kill `F:\ZTG` processes without permission.
