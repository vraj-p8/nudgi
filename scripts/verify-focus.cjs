// Check the native Windows notification-state query against a task-owned fullscreen window.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { FocusMonitor } = require('../src/main/focus-monitor');
const out = path.resolve(__dirname, '../output/focus');
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(out, `profile-${Date.now()}`));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
app.on('window-all-closed', () => {}); // keep the probe alive long enough to verify the release transition
app.whenReady().then(async () => {
  const monitor = new FocusMonitor();
  let win;
  try {
    monitor.start();
    assert.equal(monitor.snapshot().available, true, 'Native probe must load');
    const before = monitor.snapshot();
    win = new BrowserWindow({ width: 600, height: 400, title: 'Nudgi focus verification', backgroundColor: '#10213A', webPreferences: { sandbox: true } });
    await win.loadURL('data:text/html,<body style="background:%2310213A;color:white;font:24px system-ui;display:grid;place-items:center;height:90vh">Checking fullscreen protection. This window closes automatically.</body>');
    win.setFullScreen(true);
    win.focus();
    let protectedState;
    for (let i = 0; i < 70; i++) {
      protectedState = monitor.snapshot();
      if (protectedState.protected) break;
      await wait(100);
    }
    assert.equal(protectedState.protected, true, 'Windows should hold reminders during the fullscreen test');
    win.setFullScreen(false);
    win.close();
    win = null;
    let after;
    for (let i = 0; i < 70; i++) {
      after = monitor.snapshot();
      if (after.available && !after.protected) break;
      await wait(100);
    }
    assert.equal(after.available && !after.protected, true, 'Protection should clear after fullscreen ends');
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ result: 'PASS', before, fullscreen: protectedState, after }, null, 2));
    console.log('FOCUS PASS: actual fullscreen protected, then automatically released');
    monitor.stop();
    app.quit();
  } catch (error) {
    console.error(error);
    monitor.stop();
    if (win && !win.isDestroyed()) win.destroy();
    app.exit(1);
  }
});
