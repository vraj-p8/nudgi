'use strict';

const path = require('path');

const POLL_INTERVAL_MS = 1000;
const STALE_AFTER_MS = 5000;
const FOCUS_REASONS = Object.freeze({ 2: 'busy', 3: 'direct3d', 4: 'presentation', 6: 'quiet-time' });
const NOTIFICATION_STATE_MIN = 1;
const NOTIFICATION_STATE_MAX = 7;

function windowsSystemRoot(env = process.env) {
  return env.SystemRoot || env.WINDIR || null;
}

function windowsShell32Path(systemRoot = windowsSystemRoot()) {
  if (typeof systemRoot !== 'string' || !path.win32.isAbsolute(systemRoot)) return null;
  return path.win32.join(systemRoot, 'System32', 'shell32.dll');
}

function formatHresult(value) {
  const unsigned = Number(value) >>> 0;
  return `0x${unsigned.toString(16).padStart(8, '0')}`;
}

/** Load the documented Windows shell API from the absolute system DLL path. */
function createWindowsQuery({ platform = process.platform, systemRoot, koffi } = {}) {
  if (platform !== 'win32') throw new Error('fullscreen detection is only available on Windows');
  const shell32Path = windowsShell32Path(systemRoot);
  if (!shell32Path) throw new Error('Windows system directory is unavailable');

  // Keep this lazy: other platforms and tests that inject a query never load the native dependency.
  const binding = koffi || require('koffi');
  const shell32 = binding.load(shell32Path);
  const queryState = shell32.func(
    'long __stdcall SHQueryUserNotificationState(_Out_ int *state)',
  );

  return () => {
    const output = [0];
    const hresult = queryState(output);
    if (hresult !== 0) throw new Error(`Windows notification-state query failed (${formatHresult(hresult)})`);
    return output[0];
  };
}

/** Polls the Windows shell without creating a child process. */
class FocusMonitor {
  constructor({
    platform = process.platform,
    systemRoot = windowsSystemRoot(),
    koffi,
    query = null,
    loadQuery = createWindowsQuery,
    now = Date.now,
    timers = { setTimeout, clearTimeout },
    pollIntervalMs = POLL_INTERVAL_MS,
    staleAfterMs = STALE_AFTER_MS,
    onChange = () => {},
    log = console,
  } = {}) {
    this.platform = platform;
    this.systemRoot = systemRoot;
    this.koffi = koffi;
    this.query = query;
    this.loadQuery = loadQuery;
    this.now = now;
    this.timers = timers;
    this.pollIntervalMs = pollIntervalMs;
    this.staleAfterMs = staleAfterMs;
    this.onChange = onChange;
    this.log = log;

    this.started = false;
    this.stopped = false;
    this.failure = null;
    this.lastState = null;
    this.lastSampleAt = null;
    this.lastLoggedError = null;
    this.pollTimer = null;
    this.lastPublished = null;
  }

  start() {
    if (this.started) return this.snapshot();
    this.started = true;
    if (this.platform !== 'win32') {
      this.publishStatus();
      return this.snapshot();
    }

    try {
      if (typeof this.query !== 'function') {
        this.query = this.loadQuery({ platform: this.platform, systemRoot: this.systemRoot, koffi: this.koffi });
      }
      if (typeof this.query !== 'function') throw new Error('Windows notification-state query is unavailable');
    } catch (err) {
      this.markError(err);
      return this.snapshot();
    }

    this.poll();
    return this.snapshot();
  }

  poll() {
    if (this.stopped || !this.started || typeof this.query !== 'function') return;
    try {
      const state = this.query();
      if (!Number.isInteger(state) || state < NOTIFICATION_STATE_MIN || state > NOTIFICATION_STATE_MAX) {
        throw new Error(`Windows notification-state query returned an invalid state (${String(state)})`);
      }
      this.failure = null;
      this.lastLoggedError = null;
      this.lastState = state;
      this.lastSampleAt = this.now();
      this.publishStatus();
    } catch (err) {
      this.markError(err);
    }
    this.schedulePoll();
  }

  schedulePoll() {
    if (this.stopped || this.pollTimer !== null || typeof this.query !== 'function') return;
    this.pollTimer = this.timers.setTimeout(() => {
      this.pollTimer = null;
      this.poll();
    }, this.pollIntervalMs);
    if (this.pollTimer && typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
  }

  markError(error) {
    const clean = String((error && error.message) || error || 'focus monitor failed')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 300);
    this.failure = 'probe-error';
    this.lastState = null;
    this.lastSampleAt = null;
    if (clean !== this.lastLoggedError) {
      this.lastLoggedError = clean;
      if (this.log && typeof this.log.warn === 'function') this.log.warn(`[focus monitor] ${clean}`);
    }
    this.publishStatus();
  }

  snapshot() {
    if (this.platform !== 'win32') return { available: false, protected: false, reason: 'unsupported' };
    if (this.stopped) return { available: false, protected: false, reason: 'stopped' };
    if (!this.started) return { available: false, protected: false, reason: 'starting' };
    if (this.failure) return { available: false, protected: false, reason: this.failure };
    if (this.lastSampleAt === null || this.lastState === null) {
      return { available: false, protected: false, reason: 'starting' };
    }
    const age = this.now() - this.lastSampleAt;
    if (!Number.isFinite(age) || age < 0 || age > this.staleAfterMs) {
      return { available: false, protected: false, reason: 'stale' };
    }
    const reason = FOCUS_REASONS[this.lastState] || null;
    return { available: true, protected: reason !== null, reason };
  }

  publishStatus() {
    const status = this.snapshot();
    const signature = JSON.stringify(status);
    if (signature === this.lastPublished) return;
    this.lastPublished = signature;
    try {
      this.onChange(status);
    } catch (err) {
      if (this.log && typeof this.log.warn === 'function') this.log.warn(`[focus monitor] status listener failed: ${err.message}`);
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.pollTimer !== null) this.timers.clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }
}

module.exports = {
  FocusMonitor,
  createWindowsQuery,
  windowsShell32Path,
  POLL_INTERVAL_MS,
  STALE_AFTER_MS,
};
