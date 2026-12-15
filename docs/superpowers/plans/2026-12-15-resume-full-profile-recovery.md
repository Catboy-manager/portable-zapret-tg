# Resume Full Profile Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a sleep/resume or repeated health degradation, automatically run the same full profile selection that the user currently triggers by hand.

**Architecture:** Add a small `RecoveryTrigger` that owns debounce/cooldown/guards and calls one extracted `runFullRun(reason)` in `main.js`. `Monitor` gets two optional callbacks: `onDegraded` replaces the three-candidate degradation switch, and `onVoiceChecked` flushes a voice-deferred recovery request. `powerMonitor.resume`/`unlock-screen` feed the same trigger.

**Tech Stack:** Electron 33 main process, CommonJS, Node built-in `node:test`, existing `runFullSelection`/`Monitor`/`VpnWatcher` code.

**Spec:** `docs/superpowers/specs/2026-12-15-resume-full-profile-recovery-design.md`

## Global Constraints

- Electron main process + CommonJS; тесты `node --test tests/*.test.js` из `app/`.
- Секреты (`tgProxy`, ключи, токены) не логируются и не попадают в события.
- `dist*` не версионируется; бинарники — только GitHub release assets.
- TDD: сначала RED-тесты, затем production-правки.
- Любые коммиты — от `Catboy-manager`.
- Не изменять Linux-копию, корневые `.bat`/`service.bat`, `config/`, `history/`, `logs/`, `RUN_AS_ADMIN.txt` основной установки `F:\ZTG`.
- Не перезаписывать уже опубликованный release asset `v1.3.2`.
- Не менять StreamTube и SABR-исследования.
- Не добавлять новый UI-экран; прогресс и статус идут через существующие `run-progress`/статусные сообщения.
- Не отключать ручной «Авто-подбор» и не менять его семантику.

## Review Focus

- `resume`/`unlock-screen` в быстрой последовательности: expected — один полный прогон, не два; pinned in Task 1 debounce/dedupe test and Task 3 wiring test.
- Голос в Discord активен в момент resume: expected — не прерывать аудио, отложить прогон до voice-idle; pinned in Task 1 `flushPending` test and Task 2 `onVoiceChecked` test.
- `manualProfileLock` активен: expected — автоматический прогон не применяет winner; pinned in Task 1 manual-lock test and Task 3 source-wiring test.
- VPN-пауза активна: expected — не проверять профили через туннель; pinned in Task 1 VPN-pause test.
- `cooldownSec` и `criticalBlocked`: expected — повторные триггеры не запускают full-run подряд, но существующий один retry и warning сохраняются; pinned in Task 1 cooldown test and Task 4 `full-run-retry` regression test.

---

### Task 1: RecoveryTrigger module

**Files:**
- Create: `app/src/recovery.js`
- Create: `app/tests/resume-full-run.test.js`

**Interfaces:**
- Consumes: `storage.loadSettings()`, `storage.log(level, message, meta?)`, `storage.appendEvent(event)`, `voice.isActive()`, injected `isBusy()`, `isVpnPaused()`, `isManualLocked()`, `runFullRun(reason)`.
- Produces: `RecoveryTrigger` with `request(reason)`, `flushPending()`, `noteRun()`, `dispose()`, plus exported `RESUME_DELAY_MS = 20000` and `DEGRADATION_DELAY_MS = 0`.
- `request('resume')` uses a 20 s debounce; `request('degradation')` uses 0 ms. Repeated requests clear/reschedule the one pending timer.
- `flushPending()` clears the pending timer and fires it immediately; returns `{ ran: boolean, reason?: string }`.
- `noteRun()` anchors the cooldown; `_fire()` also calls it before `runFullRun`.
- Cooldown is `Math.max(60, Number(settings.cooldownSec) || 600) * 1000`; `lastRunAt` starts at `-Infinity`.
- Guard order: busy → voice active → VPN paused → manual lock → cooldown → run.
- Voice-active guard keeps `pendingReason` for `flushPending()`; other guards clear it.
- Log messages: `Full run scheduled (${reason})`, `Full run deferred (${reason})`, `Full run skipped (${reason})`; event type `full_run_trigger`.

- [ ] **Step 1: Write failing unit tests with injected timers**

Create `app/tests/resume-full-run.test.js` using this harness shape:

```js
const test = require('node:test');
const assert = require('node:assert/strict');
const { RecoveryTrigger, RESUME_DELAY_MS, DEGRADATION_DELAY_MS } = require('../src/recovery');

function harness(overrides = {}) {
  const state = { nowMs: 0, voiceActive: false, busy: false, vpnPaused: false, manualLocked: false };
  const timers = [];
  const calls = [];
  const logs = [];
  const events = [];
  const deps = {
    storage: {
      loadSettings: () => ({ cooldownSec: 600 }),
      log: (level, message, meta) => logs.push({ level, message, meta }),
      appendEvent: (event) => events.push(event),
    },
    voice: { isActive: () => state.voiceActive },
    isBusy: () => state.busy,
    isVpnPaused: () => state.vpnPaused,
    isManualLocked: () => state.manualLocked,
    runFullRun: async (reason) => { calls.push(reason); return { ok: true, reason }; },
    now: () => state.nowMs,
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeoutFn: (t) => { if (t) t.cleared = true; },
    ...overrides,
  };
  const recovery = new RecoveryTrigger(deps);
  const pendingTimers = () => timers.filter(t => !t.cleared);
  const fire = async () => {
    const pending = pendingTimers();
    assert.equal(pending.length, 1);
    timers.length = 0;
    await pending[0].fn();
  };
  return { recovery, state, calls, logs, events, timers, pendingTimers, fire };
}
```

Add tests with these exact assertions:

```js
test('resume schedules one debounced full run and de-duplicates repeats', async () => {
  const h = harness();
  assert.deepEqual(h.recovery.request('resume'), { scheduled: true, delayMs: RESUME_DELAY_MS });
  h.recovery.request('resume');
  h.recovery.request('resume');
  assert.equal(h.pendingTimers().length, 1);
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
});

test('degradation fires without the resume delay', async () => {
  const h = harness();
  assert.deepEqual(h.recovery.request('degradation'), { scheduled: true, delayMs: DEGRADATION_DELAY_MS });
  assert.equal(h.pendingTimers()[0].ms, DEGRADATION_DELAY_MS);
  await h.fire();
  assert.deepEqual(h.calls, ['degradation']);
});

test('voice-active resume is deferred until flushPending sees voice idle', async () => {
  const h = harness();
  h.state.voiceActive = true;
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, []);
  assert.ok(h.logs.some(x => x.message === 'Full run deferred (resume)'));
  h.state.voiceActive = false;
  const r = await h.recovery.flushPending();
  assert.deepEqual(r, { ran: true, reason: 'resume' });
  assert.deepEqual(h.calls, ['resume']);
});

test('busy, VPN and manual-lock guards each skip the automatic run', async () => {
  for (const key of ['busy', 'vpnPaused', 'manualLocked']) {
    const h = harness();
    h.state[key] = true;
    h.recovery.request('resume');
    await h.fire();
    assert.deepEqual(h.calls, [], `${key} should skip`);
    assert.ok(h.logs.some(x => x.message === 'Full run skipped (resume)'));
  }
});

test('cooldown suppresses a second automatic run', async () => {
  const h = harness();
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
  h.state.nowMs = 1000;
  h.recovery.request('resume');
  await h.fire();
  assert.deepEqual(h.calls, ['resume']);
  assert.ok(h.logs.some(x => x.message === 'Full run skipped (resume)' && x.meta.cause === 'cooldown'));
});

test('trigger logs and events carry only the reason, not settings', async () => {
  const h = harness();
  h.recovery.request('resume');
  assert.ok(h.logs.some(x => x.message === 'Full run scheduled (resume)'));
  assert.ok(h.events.some(x => x.type === 'full_run_trigger' && x.reason === 'resume' && x.action === 'scheduled'));
  await h.fire();
  assert.ok(h.events.every(x => !('settings' in x) && !('tgProxy' in x)));
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd app && node --test tests/resume-full-run.test.js`  
Expected: FAIL with `Cannot find module '../src/recovery'`.

- [ ] **Step 3: Implement `app/src/recovery.js`**

Export `RecoveryTrigger`, `RESUME_DELAY_MS` and `DEGRADATION_DELAY_MS`. Implement the interface and guard order from this task. Use injected `setTimeoutFn`/`clearTimeoutFn`/`now` with the defaults from the harness. Wrap the scheduled callback so a thrown `runFullRun` error is logged as `Full run failed (${reason})` and does not become an unhandled rejection.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd app && node --test tests/resume-full-run.test.js`  
Expected: PASS, 6 tests.

- [ ] **Step 5: Run syntax check and commit**

Run: `node --check app/src/recovery.js` from repo root, then commit:

```bash
git add app/src/recovery.js app/tests/resume-full-run.test.js docs/superpowers/specs/2026-12-15-resume-full-profile-recovery-design.md docs/superpowers/plans/2026-12-15-resume-full-profile-recovery.md
git commit -m "feat: add guarded full-run recovery trigger"
```

---

### Task 2: Monitor recovery callbacks

**Files:**
- Modify: `app/src/monitor.js:183-224`, `app/src/monitor.js:580-619`
- Create: `app/tests/monitor-recovery.test.js`

**Interfaces:**
- Consumes: existing `Monitor` deps plus optional `onDegraded` and `onVoiceChecked` callbacks.
- Produces: `new Monitor({ ..., onDegraded, onVoiceChecked })`.
- After `await this.voice.check()` in `tick()`, call `await this.onVoiceChecked()` when supplied. If it returns an object with `ran === true`, return from `tick()` before its own probe.
- At `consecutiveFails >= threshold`, call `await this.onDegraded('degradation')` when supplied; otherwise keep `await this.autoSwitch('degradation')`.
- Keep `this.consecutiveFails = 0` after either path, exactly as today.

- [ ] **Step 1: Write failing tests**

Create `app/tests/monitor-recovery.test.js` with a storage stub and `probeOnce` override. Use `failThreshold: 1`, `monitorIntervalSec: 60`, `voice.isActive: () => false`.

```js
test('degradation calls onDegraded instead of autoSwitch when injected', async () => {
  const calls = [];
  const monitor = makeMonitor({
    onDegraded: async (reason) => calls.push(`degraded:${reason}`),
    probeOnce: async () => ({ overallOk: false, okCount: 0, total: 4 }),
  });
  monitor.autoSwitch = async () => calls.push('autoSwitch');
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['degraded:degradation']);
  assert.equal(monitor.consecutiveFails, 0);
});

test('legacy autoSwitch remains the fallback without onDegraded', async () => {
  const calls = [];
  const monitor = makeMonitor({ probeOnce: async () => ({ overallOk: false }) });
  monitor.autoSwitch = async (reason) => calls.push(reason);
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['degradation']);
});

test('onVoiceChecked can short-circuit the tick after a recovery run', async () => {
  const calls = [];
  const monitor = makeMonitor({
    onVoiceChecked: async () => { calls.push('flush'); return { ran: true }; },
    probeOnce: async () => { calls.push('probe'); return { overallOk: true }; },
  });
  monitor.running = true;
  await monitor.tick('interval');
  assert.deepEqual(calls, ['flush']);
});
```

`makeMonitor()` must inject a no-op `tg.ensureHealthy`, a `voice.check()` stub and a storage stub with `loadSettings`, `loadStats`, `saveStats`, `readRecentDiagnostics`, `log`, `appendEvent`, `recordDiagnostics`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd app && node --test tests/monitor-recovery.test.js`  
Expected: FAIL — callbacks are ignored / no `onDegraded` support.

- [ ] **Step 3: Implement the callbacks in `Monitor`**

Add both parameters to the constructor with `null` defaults. Insert the `onVoiceChecked` call immediately after the existing voice check block in `tick()`. Replace only the `autoSwitch('degradation')` call inside the threshold branch with the injected-callback branch.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd app && node --test tests/monitor-recovery.test.js tests/monitor-speed.test.js tests/monitor-autoswitch.test.js`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/src/monitor.js app/tests/monitor-recovery.test.js
git commit -m "feat: let monitor delegate degradation to full-run recovery"
```

---

### Task 3: Extract runFullRun and wire powerMonitor

**Files:**
- Modify: `app/main.js:1-60`, `app/main.js:167-246`, `app/main.js:414-452`, `app/main.js:577-624`
- Modify: `app/tests/main-profile-run.test.js:117-146`
- Create: `app/tests/main-recovery.test.js`

**Interfaces:**
- Consumes: `RecoveryTrigger` from Task 1, `Monitor` callbacks from Task 2, existing `applyProfileTransient`, `runFullSelection`, `vpnWatcher`, `voice`, `monitor`, `runToken`.
- Produces: `runFullRun(reason = 'manual')` in `main.js`; `recovery = new RecoveryTrigger({ ... })`; `powerMonitor.on('resume', ...)` and `powerMonitor.on('unlock-screen', ...)`.
- `runFullRun()` contains the current IPC handler body unchanged except: log `Full run requested (${reason})` after token acquisition, call `recovery.noteRun()` if recovery exists, and keep the existing `finally` block.
- IPC `runAllProfiles` becomes a thin wrapper: check `runToken`, then `return redact(await runFullRun('manual'))`.
- `RecoveryTrigger` deps in main: `storage`, `voice`, `isBusy: () => !!runToken`, `isVpnPaused: () => !!vpnWatcher.pausedByUs`, `isManualLocked: () => !!storage.loadSettings().manualProfileLock`, `runFullRun: (reason) => runFullRun(reason)`.
- `new Monitor(...)` gains `onDegraded: (reason) => recovery.request(reason)` and `onVoiceChecked: () => recovery.flushPending()`.

- [ ] **Step 1: Write failing wiring tests**

Update `app/tests/main-profile-run.test.js`: change the two tests that slice the old `registerHandler('runAllProfiles'...)` body (`full run passes the live manual lock guard`, `full run uses a dedicated probe timeout`) to slice `function runFullRun(` through the next `registerHandler('`. Keep their existing assertions.

Create `app/tests/main-recovery.test.js` with source-text assertions:

```js
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('main imports powerMonitor and subscribes to resume and unlock', () => {
  assert.match(main, /const \{[^}]*\bpowerMonitor\b[^}]*\} = require\('electron'\)/);
  assert.match(main, /powerMonitor\.on\('resume'/);
  assert.match(main, /powerMonitor\.on\('unlock-screen'/);
});

test('resume and unlock feed the same recovery trigger', () => {
  assert.match(main, /powerMonitor\.on\('resume',[\s\S]{0,160}recovery\.request\('resume'\)/);
  assert.match(main, /powerMonitor\.on\('unlock-screen',[\s\S]{0,160}recovery\.request\('resume'\)/);
});

test('monitor delegates degradation and voice flush to recovery', () => {
  assert.match(main, /new Monitor\(\{[\s\S]*onDegraded:\s*\(reason\)\s*=>\s*recovery\.request\(reason\)/);
  assert.match(main, /new Monitor\(\{[\s\S]*onVoiceChecked:\s*\(\)\s*=>\s*recovery\.flushPending\(\)/);
});

test('runFullRun is the single implementation used by IPC and recovery', () => {
  assert.match(main, /async function runFullRun\(reason = 'manual'\)/);
  assert.match(main, /registerHandler\('runAllProfiles'[\s\S]{0,240}runFullRun\('manual'\)/);
  assert.match(main, /runFullRun:\s*\(reason\)\s*=>\s*runFullRun\(reason\)/);
  assert.match(main, /Full run requested \(\$\{reason\}\)/);
  assert.match(main, /recovery\.noteRun\(\)/);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd app && node --test tests/main-recovery.test.js tests/main-profile-run.test.js`  
Expected: FAIL — no `runFullRun`, no `powerMonitor`, no recovery wiring.

- [ ] **Step 3: Implement extraction and wiring in `main.js`**

Move the full-run handler body into `runFullRun`. Keep all existing behavior: `runToken`, `monitor.pause()`, frozen settings, `probeTimeoutMs`, transient apply/probe, `isManualLocked`, `finish`, `redact`, `finally` resume/VPN/restart handling. Add `powerMonitor` to the Electron import and `const { RecoveryTrigger } = require('./src/recovery')`. Declare `let recovery = null` beside `runToken`. Instantiate recovery after `vpnWatcher` is created. Subscribe to the two power events inside `app.whenReady()` after `vpnWatcher.start()`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd app && node --test tests/main-recovery.test.js tests/main-profile-run.test.js tests/run-all-profiles.test.js tests/full-run-retry.test.js`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/main.js app/tests/main-profile-run.test.js app/tests/main-recovery.test.js
git commit -m "feat: run full profile selection after resume and degradation"
```

---

### Task 4: Full regression and invariant preservation

**Files:**
- Modify: `app/tests/full-run-retry.test.js` (add one test)
- No production changes expected

**Interfaces:**
- Consumes: `runAllProfiles`, `createRunToken`, `CRITICAL_BLOCK_MESSAGE` from `app/src/profile-matrix.js`.
- Produces: regression proof that the automatic path's underlying wrapper still preserves voice abort, one retry, warning and manual lock behavior.

- [ ] **Step 1: Add missing voice-abort regression test**

Append to `app/tests/full-run-retry.test.js`:

```js
test('runAllProfiles aborts when voice starts during the run', async () => {
  let active = false;
  const h = harness(p => (p === PROFILES[0] ? check(CRITICAL) : check([])));
  const result = await runAllProfiles({
    ...h.ctx,
    voice: { isActive: () => active },
    apply: async (p, opts) => {
      h.applyCalls.push({ p, opts });
      if (p === PROFILES[0]) active = true;
      return { ok: true };
    },
  });
  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'voice-started');
  assert.equal(result.winner, null);
  assert.equal(h.finishes.length, 0);
});
```

- [ ] **Step 2: Run the focused test to verify it passes before the full suite**

Run: `cd app && node --test tests/full-run-retry.test.js`  
Expected: PASS (this documents existing behavior; if it fails, fix production code in Task 4 Step 3 before proceeding).

- [ ] **Step 3: Run the full suite**

Run: `cd app && node --test tests/*.test.js`  
Expected: PASS, all tests green. Record the count.

- [ ] **Step 4: Syntax and secret scan**

Run from repo root:

```bash
node --check app/main.js
node --check app/src/monitor.js
node --check app/src/recovery.js
node --check app/src/profile-matrix.js
git diff --check
git diff -- . ':(exclude)docs/superpowers/plans/*' | Select-String -Pattern 'tgProxy|po_token|password|secret|BEGIN [A-Z ]*PRIVATE KEY'
```

Expected: no syntax errors, no whitespace errors, no secret matches.

- [ ] **Step 5: Commit**

```bash
git add app/tests/full-run-retry.test.js
git commit -m "test: pin voice abort and full-run invariants"
```

---

## Out of scope / release gate

Version bump, tag, GitHub release asset and replacing binaries in `F:\ZTG` require separate user approval. Do not overwrite `v1.3.2` assets. After approval, perform live verification on a scratch copy first, then on the primary install without touching `config/`, `history/`, `logs/` or `RUN_AS_ADMIN.txt`.
