const RESUME_DELAY_MS = 20000;
const DEGRADATION_DELAY_MS = 0;
// A full run restarts winws for every profile, so a provider that stays degraded
// must not put the app into a permanent "check all profiles" carousel. Resume
// recovery still uses the normal settings cooldown.
const DEGRADATION_COOLDOWN_MS = 30 * 60 * 1000;
const VALID_REASONS = new Set(['resume', 'degradation']);
// runFullSelection can abort on a voice transition after RecoveryTrigger's own
// guard has already passed. Both early and mid-run aborts must keep the
// recovery pending instead of being logged as a completed non-ok run.
const VOICE_ABORT_REASONS = new Set(['voice-active', 'voice-started']);

class RecoveryTrigger {
  constructor({
    storage = {},
    voice = { isActive: () => false },
    isBusy = () => false,
    isVpnPaused = () => false,
    isManualLocked = () => false,
    runFullRun = async () => ({ ok: false }),
    delayMs = RESUME_DELAY_MS,
    degradationDelayMs = DEGRADATION_DELAY_MS,
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
  } = {}) {
    this.storage = storage;
    this.voice = voice;
    this.isBusy = isBusy;
    this.isVpnPaused = isVpnPaused;
    this.isManualLocked = isManualLocked;
    this.runFullRun = runFullRun;
    this.delayMs = delayMs;
    this.degradationDelayMs = degradationDelayMs;
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this.pendingReason = null;
    this.lastRunAt = -Infinity;
    this.lastDegradationRunAt = -Infinity;
  }

  log(level, message, meta) {
    if (this.storage && typeof this.storage.log === 'function') this.storage.log(level, message, meta);
  }

  event(action, reason, extra = {}) {
    if (this.storage && typeof this.storage.appendEvent === 'function') {
      this.storage.appendEvent({ type: 'full_run_trigger', reason, action, ...extra });
    }
  }

  request(reason) {
    if (!VALID_REASONS.has(reason)) return { scheduled: false, reason: 'invalid-reason' };
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.pendingReason = reason;
    const delayMs = reason === 'resume' ? this.delayMs : this.degradationDelayMs;
    this.log('info', `Full run scheduled (${reason})`, { reason, delayMs });
    this.event('scheduled', reason, { delayMs });
    this.timer = this.setTimeoutFn(() => {
      this._fire().catch(e => {
        this.log('error', `Full run failed (${reason})`, { reason, error: e && e.message ? e.message : String(e) });
      });
    }, delayMs);
    return { scheduled: true, delayMs };
  }

  async flushPending() {
    if (!this.pendingReason) return { ran: false, reason: 'no-pending' };
    if (this.timer) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    return this._fire();
  }

  noteRun() {
    this.lastRunAt = this.now();
  }

  dispose() {
    if (this.timer) this.clearTimeoutFn(this.timer);
    this.timer = null;
    this.pendingReason = null;
  }

  skip(reason, cause) {
    this.log('info', `Full run skipped (${reason})`, { reason, cause });
    this.event('skipped', reason, { cause });
    return { ran: false, reason: cause };
  }

  defer(reason) {
    this.pendingReason = reason;
    this.log('info', `Full run deferred (${reason})`, { reason, cause: 'discord-voice-active' });
    this.event('deferred', reason, { cause: 'discord-voice-active' });
    return { ran: false, reason: 'discord-voice-active' };
  }

  async _fire() {
    this.timer = null;
    const reason = this.pendingReason;
    this.pendingReason = null;
    if (!reason) return { ran: false, reason: 'no-pending' };

    if (this.isBusy()) return this.skip(reason, 'busy');

    let voiceActive = false;
    try {
      voiceActive = !!(this.voice && typeof this.voice.isActive === 'function' && this.voice.isActive());
    } catch {}
    if (voiceActive) return this.defer(reason);

    if (this.isVpnPaused()) return this.skip(reason, 'vpn-paused');
    if (this.isManualLocked()) return this.skip(reason, 'manual-lock');

    const settings = this.storage && typeof this.storage.loadSettings === 'function'
      ? this.storage.loadSettings()
      : {};
    const cooldownMs = Math.max(60, Number(settings.cooldownSec) || 600) * 1000;
    if (this.now() - this.lastRunAt < cooldownMs) return this.skip(reason, 'cooldown');
    if (reason === 'degradation' && this.now() - this.lastDegradationRunAt < DEGRADATION_COOLDOWN_MS) {
      return this.skip(reason, 'degradation-cooldown');
    }

    const previousLastRunAt = this.lastRunAt;
    const previousDegradationRunAt = this.lastDegradationRunAt;
    this.noteRun();
    if (reason === 'degradation') this.lastDegradationRunAt = this.now();
    try {
      const result = await this.runFullRun(reason);
      // The run itself can hit a voice transition after our pre-flight guard:
      // no winner is applied in that case, so keep the request deferred and
      // undo the cooldown anchor as no full run actually completed.
      if (result && VOICE_ABORT_REASONS.has(result.reason)) {
        this.lastRunAt = previousLastRunAt;
        this.lastDegradationRunAt = previousDegradationRunAt;
        return this.defer(reason);
      }
      const ok = !!(result && result.ok);
      this.log('info', `Full run completed (${reason})`, { reason, ok });
      this.event('completed', reason, { ok });
      return { ran: true, reason };
    } catch (e) {
      const error = e && e.message ? e.message : String(e);
      this.log('error', `Full run failed (${reason})`, { reason, error });
      this.event('failed', reason, { error });
      return { ran: true, reason };
    }
  }
}

module.exports = { RecoveryTrigger, RESUME_DELAY_MS, DEGRADATION_DELAY_MS, DEGRADATION_COOLDOWN_MS };
