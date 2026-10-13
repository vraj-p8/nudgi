'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  FocusMonitor,
  createWindowsQuery,
  windowsShell32Path,
  POLL_INTERVAL_MS,
  STALE_AFTER_MS,
} = require('../src/main/focus-monitor');

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimeout(callback, delay) {
      const timer = {
        callback: () => {
          if (timer.cleared) return;
          timer.cleared = true;
          callback();
        },
        delay,
        cleared: false,
        unref() {},
      };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    latest(delay) {
      return [...timers].reverse().find((timer) => !timer.cleared && (delay === undefined || timer.delay === delay));
    },
  };
}

describe('FocusMonitor', () => {
  it('uses an absolute shell32 path and the documented stdcall output signature', () => {
    assert.equal(windowsShell32Path('C:\\Windows'), 'C:\\Windows\\System32\\shell32.dll');
    assert.equal(windowsShell32Path('Windows'), null);

    let loadedPath;
    let signature;
    let callCount = 0;
    const koffi = {
      load: (dllPath) => {
        loadedPath = dllPath;
        return {
          func: (prototype) => {
            signature = prototype;
            return (output) => { callCount++; output[0] = 4; return 0; };
          },
        };
      },
    };
    const query = createWindowsQuery({ platform: 'win32', systemRoot: 'C:\\Windows', koffi });
    assert.equal(loadedPath, 'C:\\Windows\\System32\\shell32.dll');
    assert.equal(signature, 'long __stdcall SHQueryUserNotificationState(_Out_ int *state)');
    assert.equal(query(), 4);
    assert.equal(callCount, 1);
  });

  it('fails clearly when the native API returns a failing HRESULT', () => {
    const query = createWindowsQuery({
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      koffi: {
        load: () => ({ func: () => () => -2147467259 }),
      },
    });
    assert.throws(query, /0x80004005/);
  });

  it('reports unsupported platforms without loading Koffi', () => {
    const monitor = new FocusMonitor({
      platform: 'linux',
      loadQuery: () => { throw new Error('must not load'); },
      log: { warn() {} },
    });
    assert.deepEqual(monitor.start(), { available: false, protected: false, reason: 'unsupported' });
  });

  it('maps protected states and clears protection when notifications are accepted', () => {
    let state = 5;
    const monitor = new FocusMonitor({ platform: 'win32', query: () => state, log: { warn() {} } });
    monitor.start();
    for (const [nextState, reason] of [[2, 'busy'], [3, 'direct3d'], [4, 'presentation'], [6, 'quiet-time']]) {
      state = nextState;
      monitor.poll();
      assert.deepEqual(monitor.snapshot(), { available: true, protected: true, reason });
    }
    state = 5;
    monitor.poll();
    assert.deepEqual(monitor.snapshot(), { available: true, protected: false, reason: null });
    monitor.stop();
  });

  it('marks the exact stale boundary fresh and the next millisecond unavailable', () => {
    let now = 1000;
    const monitor = new FocusMonitor({ platform: 'win32', query: () => 4, now: () => now, log: { warn() {} } });
    monitor.start();

    now += STALE_AFTER_MS;
    assert.equal(monitor.snapshot().available, true);
    now++;
    assert.deepEqual(monitor.snapshot(), { available: false, protected: false, reason: 'stale' });
    monitor.stop();
  });

  it('polls again after API errors, deduplicates warnings, and recovers when the API responds', () => {
    const timers = fakeTimers();
    const warnings = [];
    let failure = false;
    let calls = 0;
    const monitor = new FocusMonitor({
      platform: 'win32',
      query: () => {
        calls++;
        if (failure) throw new Error('shell query failed');
        return 5;
      },
      timers,
      log: { warn: (message) => warnings.push(message) },
    });
    monitor.start();
    assert.equal(timers.latest(POLL_INTERVAL_MS).delay, POLL_INTERVAL_MS);

    failure = true;
    timers.latest(POLL_INTERVAL_MS).callback();
    assert.deepEqual(monitor.snapshot(), { available: false, protected: false, reason: 'probe-error' });
    timers.latest(POLL_INTERVAL_MS).callback();
    assert.equal(warnings.length, 1);

    failure = false;
    timers.latest(POLL_INTERVAL_MS).callback();
    assert.deepEqual(monitor.snapshot(), { available: true, protected: false, reason: null });
    assert.equal(calls, 4);
    assert.equal(warnings.length, 1);
    monitor.stop();
  });

  it('reports a native binding setup failure as unavailable', () => {
    const warnings = [];
    const monitor = new FocusMonitor({
      platform: 'win32',
      loadQuery: () => { throw new Error('native module unavailable'); },
      log: { warn: (message) => warnings.push(message) },
    });
    assert.deepEqual(monitor.start(), { available: false, protected: false, reason: 'probe-error' });
    assert.match(warnings[0], /native module unavailable/);
  });

  it('stops polling and does not query again after shutdown', () => {
    const timers = fakeTimers();
    let calls = 0;
    const monitor = new FocusMonitor({ platform: 'win32', query: () => { calls++; return 5; }, timers, log: { warn() {} } });
    monitor.start();
    const timer = timers.latest(POLL_INTERVAL_MS);
    monitor.stop();
    assert.equal(timer.cleared, true);
    timer.callback();
    assert.equal(calls, 1);
    assert.deepEqual(monitor.snapshot(), { available: false, protected: false, reason: 'stopped' });
  });
});
