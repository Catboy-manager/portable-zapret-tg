# Profile matrix, speed and Telegram media Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the manual profile authoritative, keep the test matrix stable, halve full-run time, and add honest Telegram media guidance without risky automation.

**Architecture:** Data-source fixes first (one `MATRIX_ROWS`, rotated-log reads), then hard probe deadlines and faster winws readiness, then lock semantics, then Telegram documentation plus a safe user-list writer. Each task is independently testable via `node --test`.

**Tech Stack:** Electron 33, Node CommonJS, `node:test`, existing `Storage`/`Monitor`/`ProfileMatrix` modules.

**Spec:** `docs/superpowers/specs/2026-12-01-profile-matrix-speed-proxy-design.md`

## Global Constraints

- Version source is `app/package.json`; currently `1.2.2`. Do not bump or release without a separate user request.
- Portable layout is mandatory: settings/history/logs live beside the app; no installer.
- Preserve `config/`, `history/`, `logs/`, `RUN_AS_ADMIN.txt` across updates.
- Linux copy is untouched. Root `.bat`/`service.bat` are untouched.
- No raw secret, token, password, proxy secret or CF credential in UI, logs, events, history, repo or command lines.
- `dist*/` remains gitignored; binaries are release assets, not git files.
- Every commit author/committer: `Catboy-manager <81859149+Catboy-manager@users.noreply.github.com>`.
- TDD: every production change has a RED test first.
- Full suite command: from `app/`, `node --test tests/*.test.js`.

## Review Focus

- Lock toggled while `Monitor.autoSwitch` is between `await`s — it must abort before writing `activeProfile`, or the manual choice is lost.
- Full run finishing while lock is on — winner must be reported but not applied, with a visible banner/log.
- `diagnostics.jsonl` rotated to `.1`/`.2`/`.3` — matrix must still contain rows from all available files.
- Slow DNS/connect in `httpProbe` — the configured deadline must abort the request, not only the socket timeout.
- User enters a CF domain that looks like a secret/token — writer must reject or redact it and never log the raw value.

---

### Task 1: One matrix source of truth

**Files:**
- Modify: `app/main.js:120-130`, `app/main.js:413-424`
- Modify: `app/src/storage.js:122-136`
- Modify: `app/src/targets.js` (reuse `normalizeHealthTargets`)
- Test: `app/tests/main-profile-run.test.js`, `app/tests/storage-diagnostics.test.js` (create if absent)

**Interfaces:**
- Consumes: `MATRIX_ROWS` from `app/src/profile-matrix.js`; `normalizeHealthTargets()` from `app/src/targets.js`.
- Produces: `Storage.readRecentDiagnostics(maxRows)` returns newest rows across `diagnostics.jsonl`, `.1`, `.2`, `.3`; `getStatus()` builds its matrix from `MATRIX_ROWS`.

- [ ] **Step 1: Write the failing test** for `getStatus()` matrix using 2000 rows: assert the source text passes `MATRIX_ROWS` to `buildProfileMatrix` and that a 2000-row fixture keeps a profile visible after 300 newer rows. Add a storage test that writes rows to `diagnostics.jsonl.1` and asserts `readRecentDiagnostics(2000)` includes them.
- [ ] **Step 2: Run the tests** from `app/`: `node --test tests/main-profile-run.test.js tests/storage-diagnostics.test.js`. Expected: FAIL because `getStatus` still hardcodes 300 and rotated files are ignored.
- [ ] **Step 3: Implement** `getStatus()` to call `readRecentDiagnostics` once with `MATRIX_ROWS`, pass those rows to both `buildProfileMatrix` and the diagnostics feed, and normalize `healthTargets`. Extend `readJsonLines` to concatenate current + rotated files, parse all lines, sort by `ts`, then slice `-max`.
- [ ] **Step 4: Run the two tests**; expected PASS. Then run `node --test tests/*.test.js`; expected all green.
- [ ] **Step 5: Commit** with message `fix: keep full profile matrix visible after monitoring churn`.

### Task 2: Hard probe deadline and full-run timeout

**Files:**
- Modify: `app/src/monitor.js:12-40`, `app/src/monitor.js:132-150`
- Modify: `app/main.js:509-550` (full-run options)
- Modify: `app/src/profile-matrix.js:80-91`, `:145-147`
- Test: `app/tests/http-probe.test.js`, `app/tests/monitor-speed.test.js`, `app/tests/full-run-retry.test.js`

**Interfaces:**
- Consumes: `httpProbe(url, timeoutMs)`; `probe(reason, runId, profileName, settingsOverride)` passed into `runAllProfiles`.
- Produces: `httpProbe` honors an absolute deadline; `runFullSelection` accepts `probeTimeoutMs` override used only by the full run.

- [ ] **Step 1: Write failing tests**: (a) stub `dns.lookup` with a 700 ms delay and assert `httpProbe(url, 250)` resolves in <600 ms; (b) assert `runAllProfiles` forwards `options.probeTimeoutMs` into its `probe` call. Restore `dns.lookup` in `finally`.
- [ ] **Step 2: Run** `node --test tests/http-probe.test.js tests/monitor-speed.test.js tests/full-run-retry.test.js`. Expected: FAIL — current `timeout` option does not cover DNS/connect and no override is forwarded.
- [ ] **Step 3: Implement** an `AbortController`-style hard timer created before `lib.request`, cleared on settle, destroying the request with `Error('timeout')`. Forward `probeTimeoutMs` from `runAllProfiles` into `probe(reason, runId, name, settingsOverride)` via the override object. In `main.js`, pass `fullRunProbeTimeoutMs` (default 3000) for full runs only; keep `probeTimeoutMs` default 6000 for monitoring.
- [ ] **Step 4: Run the three tests**, then the full suite. Expected all green; output pristine.
- [ ] **Step 5: Commit** with message `perf: enforce hard probe deadline for full runs`.

### Task 3: Faster winws readiness and bounded retry

**Files:**
- Modify: `app/src/winws.js:95-99`
- Modify: `app/src/profile-matrix.js:217-233`
- Modify: `app/renderer/renderer.js:436-439`
- Test: `app/tests/winws-readiness.test.js` (create), `app/tests/full-run-retry.test.js`

**Interfaces:**
- Consumes: `isWinwsRunning()` from `app/src/winws.js`; `runFullSelection({ maxAttempts, retryProfiles })`.
- Produces: `startUser()` returns as soon as `isWinwsRunning()` is true, with the same 1500 ms ceiling; second attempt uses at most `retryProfiles` ranked candidates.

- [ ] **Step 1: Write failing tests**: (a) stub `isWinwsRunning` to become true after 300 ms and assert `startUser()` resolves in <800 ms; (b) assert a critical-blocked retry passes a `profiles` subset of length 5 derived from best scores.
- [ ] **Step 2: Run** `node --test tests/winws-readiness.test.js tests/full-run-retry.test.js`. Expected: FAIL — fixed 1500 ms wait and full 22-profile retry.
- [ ] **Step 3: Implement** polling every 100 ms up to 1500 ms; sort `runAllProfiles` results by score and pass top `retryProfiles` to attempt 2 while preserving one candidate per critical target. Remove `getStatus()` from `renderer.js` `onRunProgress` handler; keep refresh on final result and interval.
- [ ] **Step 4: Run the two tests**, then full suite. Expected all green.
- [ ] **Step 5: Commit** with message `perf: poll winws readiness and bound full-run retry`.

### Task 4: Manual lock is authoritative

**Files:**
- Modify: `app/main.js:503-550`
- Modify: `app/src/monitor.js:278-312`, `:336-418`
- Modify: `app/renderer/index.html` (help text), `app/renderer/renderer.js` (banner)
- Test: `app/tests/monitor-autoswitch.test.js`, `app/tests/main-profile-run.test.js`, `app/tests/ui-contract.test.js`

**Interfaces:**
- Consumes: `settings.manualProfileLock`, `settings.manualProfile`; `Monitor.autoSwitch(reason)`.
- Produces: `applyProfile` does not persist `activeProfile`; `autoSwitch` reloads settings before writes and aborts on lock change; full run respects lock.

- [ ] **Step 1: Write failing tests**: (a) `applyProfile` succeeds but `settings.activeProfile` is unchanged; (b) `autoSwitch('manual')` with `manualProfileLock:true` returns `{ok:false, reason:'manual-lock'}` and leaves lock true; (c) lock toggled during an in-flight switch prevents the later write; (d) full-run `finish` is not called when lock is active and emits a status mentioning the winner and lock.
- [ ] **Step 2: Run** `node --test tests/monitor-autoswitch.test.js tests/main-profile-run.test.js tests/ui-contract.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**: remove `settings.activeProfile` write from `Monitor.applyProfile`; make the lock guard apply to every reason; reload settings immediately before each persisted write and compare a captured lock snapshot; in `runFullSelection`/`main.js`, if lock is active, skip `finish(winner)` and emit/log a proposal banner without changing settings. Update help text to state lock priority.
- [ ] **Step 4: Run the three tests**, then full suite. Expected all green.
- [ ] **Step 5: Commit** with message `fix: make manual profile lock authoritative`.

### Task 5: Telegram stage 1 — honest guidance and safe CF domain

**Files:**
- Modify: `README.md`, `app/renderer/index.html`
- Create: `app/src/telegram-media.js`
- Test: `app/tests/telegram-media.test.js` (create)

**Interfaces:**
- Consumes: `runtime/lists/list-general-user.txt` path under the app root.
- Produces: `appendCfDomain(appRoot, domain)` validates hostname shape, rejects secret-like input, appends one domain line, and returns `{ok, added, reason}` without logging the raw value.

- [ ] **Step 1: Write failing tests**: valid domain is appended once; duplicate is a no-op; input containing `@`, `?`, `=`, `token`, `secret` or a path is rejected; returned messages contain a redacted placeholder, never the raw input.
- [ ] **Step 2: Run** `node --test tests/telegram-media.test.js`. Expected: FAIL because helper does not exist.
- [ ] **Step 3: Implement** helper with strict hostname regex and `redact()`-safe messages. Add README/FAQ and hover-help text explaining MTProto ≠ system proxy, media split tunneling, upstream `DC → IP`/`cfproxy`/`h2` advice, and optional CF domain in zapret. No UI field yet; wire helper only when a future task adds the field.
- [ ] **Step 4: Run the test**, then full suite. Expected all green.
- [ ] **Step 5: Commit** with message `docs: explain Telegram media routing and add safe CF domain helper`.

### Task 6: Final verification and local build

**Files:**
- No new production files; build output goes to `dist10`.
- Verify: `app/tests/*.test.js`, changed JS syntax, secret scan, real diagnostics fixture, build.

- [ ] **Step 1: Run** from `app/`: `node --test tests/*.test.js` and record count. Expected: 0 failures.
- [ ] **Step 2: Run** `node --check` on every changed JS file. Expected: `syntax OK`.
- [ ] **Step 3: Replay the real diagnostics fixture** with `MATRIX_ROWS` and assert visible profile count ≥21 at the 08:42 and 09:15 cuts.
- [ ] **Step 4: Secret scan** changed files and new help text for `ddbc1753...`, `192.168.31.`, `/home/cat`, `cat@192`, `C:\Users\Kisa`, `Shalfey`, `kisa@local`. Expected: no matches.
- [ ] **Step 5: Build** `npx electron-builder --win dir --x64 --config.directories.output=../dist10` from `app/`; verify `app.asar` version and profile/bin counts. Do not replace `dist8` or `dist8-icon`.
- [ ] **Step 6: Report** results. Do not tag, release, push, or restart the running app without a new user request.

---

## Self-review notes

- Every spec requirement maps to a task: matrix (T1), speed (T2–T3), lock/auto-pick (T4), Telegram (T5), verification (T6).
- Interfaces are stable: `MATRIX_ROWS`, `readRecentDiagnostics`, `httpProbe`, `runAllProfiles`, `Monitor.autoSwitch`, `appendCfDomain`.
- Review Focus inputs are pinned by tests in T1, T2, T4 and T5.
- No production code is written until each task's RED test is observed.
