// Electron integration verification for the Home section. Uses the real main process and an isolated user-data profile.
// Run: electron scripts/verify-home.cjs
// Set NUDGE_HOME_HOLD=1 to leave the uniquely titled verification window open for 30 seconds after capture.
const { app, BrowserWindow, ipcMain, nativeTheme } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { sanitizeConfig } = require('../src/main/store');

const out = path.resolve(__dirname, '../output/home');
const dataDir = path.join(out, `profile-${Date.now()}`);
fs.mkdirSync(out, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(sanitizeConfig({
  settings: { userName: 'friend', launchAtLogin: false, hotkey: '', sound: false, respectFullscreen: false },
  runtime: { onboarded: true },
})));
process.env.NUDGE_USER_DATA = dataDir;
process.argv.push('--settings');
nativeTheme.themeSource = 'light';

const errors = [];
let inlineDiagnostic = null;
const overlayResponses = [];
const overlayDone = [];
ipcMain.on('overlay:respond', (_e, value) => overlayResponses.push(value));
ipcMain.on('overlay:done', (_e, value) => overlayDone.push(value));
app.on('browser-window-created', (_e, win) => {
  win.webContents.on('console-message', (event) => {
    const level = String(event.level).toLowerCase();
    if (level === 'error' || level === '3') errors.push(`${level}: ${event.message}`);
  });
  win.webContents.on('render-process-gone', (_event, details) => errors.push(`renderer exited: ${details.reason}`));
});
require('../src/main/main');

const results = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (win, code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);
const check = (name, pass, detail = '') => {
  results.push({ name, pass: !!pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
};
async function until(fn, name, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try { if (await fn()) return true; } catch { /* renderer may still be loading */ }
    await pause(120);
  }
  check(name, false, `timed out after ${timeout} ms`);
  return false;
}
const settingsWin = () => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('settings.html'));
const overlayWin = () => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes('overlay.html'));
const stateOf = (win) => run(win, 'return await nudge.getState()');
const readConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
async function waitForState(win, predicate, name, timeout = 6000) {
  return until(async () => predicate(await stateOf(win)), name, timeout);
}

app.whenReady().then(async () => {
  try {
    if (!(await until(() => !!settingsWin(), 'settings window created'))) throw new Error('Settings window was not created');
    const win = settingsWin();
    win.setTitle('Nudgi - Home verification');
    if (!(await until(() => run(win, `return location.hash === '#home' && !document.querySelector('#sec-home').hidden && !!document.querySelector('#home-stage > .stage-floor')`), 'Home opens by default'))) {
      throw new Error('Home did not become the default visible section');
    }
    win.show();
    win.focus();
    await until(() => win.isVisible() && run(win, `return document.visibilityState === 'visible'`), 'Home is visible before animation checks');
    const homePreviewReady = await until(() => run(win, `return (() => {
      const avatar=document.querySelector('#home-stage .nb-avatar'), bubble=document.querySelector('#home-stage .nbb-bubble[data-state="asking"]');
      const buttons=[...document.querySelectorAll('#home-stage .nbb-btn[data-outcome="yes"], #home-stage .nbb-btn[data-outcome="later"]')];
      const avatarBox=avatar?.getBoundingClientRect(), canvas=avatar?.querySelector('canvas'), svg=avatar?.querySelector('svg');
      const avatarReady=canvas ? Number(getComputedStyle(canvas).opacity)>0.99 : !!svg && svg.children.length>0 && Number(getComputedStyle(avatar).opacity)>0.9;
      return !!avatar && avatarReady && avatarBox?.width>0 && avatarBox?.height>0 && !!bubble && buttons.length===2 && buttons.every(b=>{
        const r=b.getBoundingClientRect(); return r.width>0 && r.height>0 && Number(getComputedStyle(b).opacity)>0.9 && getComputedStyle(b).visibility!=='hidden';
      });
    })()`), 'real Home preview question and answer buttons are ready', 12000);
    if (!homePreviewReady) throw new Error('Home screenshot capture was skipped because the preview did not finish painting');
    await pause(500);
    check('Home mounts one real preview layer and avatar renderer', await run(win, `return (() => {
      const stage=document.querySelector('#home-stage'), avatarCount=stage.querySelectorAll('.nb-avatar').length;
      const canvasCount=stage.querySelectorAll('.nb-avatar canvas').length, svgCount=stage.querySelectorAll('.nb-avatar svg').length;
      return stage.querySelectorAll(':scope > .stage-floor').length===1 && avatarCount===1 &&
        (canvasCount===1 || (canvasCount===0 && svgCount===1));
    })()`));

    // Capture the two requested themes first so the parent can inspect the current visual implementation promptly.
    win.setSize(1100, 760);
    await pause(500);
    const metrics1100 = await run(win, `return (() => {
      const main = document.querySelector('#main'), home = document.querySelector('#sec-home'), stage = document.querySelector('#home-stage');
      return { width: innerWidth, mainWidth: main.clientWidth, mainScrollWidth: main.scrollWidth, homeWidth: home.clientWidth,
        homeScrollWidth: home.scrollWidth, stageHeight: Math.round(stage.getBoundingClientRect().height),
        floors: stage.querySelectorAll(':scope > .stage-floor').length, avatars: stage.querySelectorAll('.nb-avatar').length,
        canvases: stage.querySelectorAll('.nb-avatar canvas').length, svgs: stage.querySelectorAll('.nb-avatar svg').length };
    })()`);
    const oneRenderer = (m) => m.avatars === 1 && (m.canvases === 1 || (m.canvases === 0 && m.svgs === 1));
    check('1100 px Home has no horizontal overflow and one avatar renderer', metrics1100.mainScrollWidth <= metrics1100.mainWidth + 1 && metrics1100.homeScrollWidth <= metrics1100.homeWidth + 1 && oneRenderer(metrics1100), JSON.stringify(metrics1100));
    fs.writeFileSync(path.join(out, 'home-light.png'), (await win.webContents.capturePage()).toPNG());

    nativeTheme.themeSource = 'dark';
    const darkReady = await until(() => run(win, `return matchMedia('(prefers-color-scheme: dark)').matches`), 'dark theme applied');
    await pause(350);
    fs.writeFileSync(path.join(out, 'home-dark.png'), (await win.webContents.capturePage()).toPNG());
    check('light and dark screenshots captured', fs.statSync(path.join(out, 'home-light.png')).size > 1000 && fs.statSync(path.join(out, 'home-dark.png')).size > 1000, `${darkReady ? 'dark theme active' : 'dark theme unavailable'}`);
    nativeTheme.themeSource = 'light';
    await until(() => run(win, `return !matchMedia('(prefers-color-scheme: dark)').matches`), 'light theme restored');

    await run(win, `const main=document.querySelector('#main'), rhythm=document.querySelector('#home-rhythm-title').closest('.home-rhythm');
      main.scrollTop=Math.max(0,rhythm.getBoundingClientRect().top-main.getBoundingClientRect().top-28)`);
    await pause(300);
    fs.writeFileSync(path.join(out, 'home-setup.png'), (await win.webContents.capturePage()).toPNG());
    await run(win, `document.querySelector('#main').scrollTop=0`);
    await pause(150);

    win.setSize(900, 760);
    await pause(400);
    const metrics900 = await run(win, `return (() => {
      const main = document.querySelector('#main'), home = document.querySelector('#sec-home'), stage = document.querySelector('#home-stage');
      const bounds = [...home.querySelectorAll('.home-hero, .home-pulse, .home-rhythm, .home-footer')].map(el => {
        const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right) };
      });
      return { width: innerWidth, mainWidth: main.clientWidth, mainScrollWidth: main.scrollWidth, homeWidth: home.clientWidth,
        homeScrollWidth: home.scrollWidth, stageHeight: Math.round(stage.getBoundingClientRect().height), bounds,
        floors: stage.querySelectorAll(':scope > .stage-floor').length, avatars: stage.querySelectorAll('.nb-avatar').length,
        canvases: stage.querySelectorAll('.nb-avatar canvas').length, svgs: stage.querySelectorAll('.nb-avatar svg').length };
    })()`);
    check('900 px Home has no horizontal overflow and one avatar renderer', metrics900.mainScrollWidth <= metrics900.mainWidth + 1 && metrics900.homeScrollWidth <= metrics900.homeWidth + 1 && metrics900.bounds.every((b) => b.left >= 0 && b.right <= metrics900.width + 1) && oneRenderer(metrics900), JSON.stringify(metrics900));
    win.setSize(1100, 760);
    await pause(250);

    const initial = await stateOf(win);
    const seed = JSON.parse(JSON.stringify(initial.reminders[0]));
    if (!seed) throw new Error('Isolated profile did not contain the default reminder');
    const reminderId = seed.id;
    const originalDays = [...seed.schedule.days];
    const textFields = ['title', 'emoji', 'prop', 'action', 'greeting', 'question', 'yesLabel', 'laterLabel', 'yesReply', 'laterReply', 'snooze', 'goal', 'enabled', 'avatarId'];

    // Name validation happens on blur and accepted names reach both IPC state and config.json.
    await run(win, `const input = document.querySelector('#home-name'); input.focus(); input.value = 'abcdefghijklmnopqrstuvwxyz'; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur()`);
    await pause(250);
    let after = await stateOf(win);
    const invalidName = await run(win, `return { invalid: document.querySelector('#home-name').getAttribute('aria-invalid'), error: document.querySelector('#home-name-error').textContent }`);
    check('overlong Home name is rejected on blur', invalidName.invalid === 'true' && !!invalidName.error && after.settings.userName === initial.settings.userName, JSON.stringify(invalidName));
    await run(win, `const input = document.querySelector('#home-name'); input.focus(); input.value = 'Sample User'; input.dispatchEvent(new Event('input', { bubbles: true })); input.blur()`);
    await waitForState(win, (s) => s.settings.userName === 'Sample User', 'valid Home name saved through IPC');
    await until(() => readConfig().settings.userName === 'Sample User', 'valid Home name persisted to disk');
    check('valid Home name is saved on blur', (await stateOf(win)).settings.userName === 'Sample User' && readConfig().settings.userName === 'Sample User');

    // The Home fullscreen control is wired to the existing settings bridge and disk config.
    await run(win, `document.querySelector('#sec-home [data-setting="respectFullscreen"]').click()`);
    await waitForState(win, (s) => s.settings.respectFullscreen === true, 'Home fullscreen preference enabled');
    await until(() => readConfig().settings.respectFullscreen === true, 'Home fullscreen preference persisted');
    check('Home fullscreen preference updates through IPC', (await stateOf(win)).settings.respectFullscreen === true && readConfig().settings.respectFullscreen === true);
    await run(win, `document.querySelector('#sec-home [data-setting="respectFullscreen"]').click()`);
    await waitForState(win, (s) => s.settings.respectFullscreen === false, 'Home fullscreen preference reset');

    // The Home cadence preset may update only the interval, leaving reminder wording, other properties, weekdays and stats intact.
    const beforePreset = await stateOf(win);
    const beforeReminder = beforePreset.reminders.find((r) => r.id === reminderId);
    await run(win, `document.querySelector('#home-cadence [data-value="60"]').click()`);
    await waitForState(win, (s) => s.reminders.find((r) => r.id === reminderId)?.schedule.every === 60, 'Home cadence preset saved');
    await until(() => readConfig().reminders.find((r) => r.id === reminderId)?.schedule.every === 60, 'cadence preset persisted to disk');
    after = await stateOf(win);
    const afterPresetReminder = after.reminders.find((r) => r.id === reminderId);
    check('cadence preset preserves reminder text, settings, weekdays and stats', textFields.every((key) => afterPresetReminder[key] === beforeReminder[key]) &&
      JSON.stringify(afterPresetReminder.schedule.days) === JSON.stringify(beforeReminder.schedule.days) &&
      JSON.stringify(after.stats) === JSON.stringify(beforePreset.stats), JSON.stringify({ every: afterPresetReminder.schedule.every, days: afterPresetReminder.schedule.days }));

    // Overnight and equal endpoints are both valid schedule windows.
    const saveHours = async (from, to, expectedText, label) => {
      await run(win, `const f=document.querySelector('#home-from'),t=document.querySelector('#home-to'); f.value=${JSON.stringify(from)}; f.dispatchEvent(new Event('input',{bubbles:true})); t.value=${JSON.stringify(to)}; t.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#home-save-hours').click()`);
      await waitForState(win, (s) => { const r=s.reminders.find((q)=>q.id===reminderId); return r?.schedule.from===from && r?.schedule.to===to; }, `${label} hours saved`);
      await until(() => { const r=readConfig().reminders.find((q)=>q.id===reminderId); return r?.schedule.from===from && r?.schedule.to===to; }, `${label} hours persisted`);
      const hint = await run(win, `return document.querySelector('#home-hours-hint').textContent`);
      check(label, hint.includes(expectedText), hint);
    };
    await saveHours('22:00', '06:00', 'past midnight', 'overnight Home hours are valid');
    await saveHours('09:00', '09:00', 'all day', 'equal Home hours are valid');

    // Selecting an inactive reminder never silently turns it back on.
    const inactive = { ...seed, id: 'home-inactive', title: 'Inactive check', enabled: false };
    await run(win, `return await nudge.saveReminder(${JSON.stringify(inactive)})`);
    await waitForState(win, (s) => s.reminders.some((r) => r.id === 'home-inactive'), 'inactive reminder created');
    await run(win, `const p=document.querySelector('#home-reminder'); p.value='home-inactive'; p.dispatchEvent(new Event('change',{bubbles:true}))`);
    await pause(200);
    after = await stateOf(win);
    check('selecting a disabled reminder does not enable it', after.reminders.find((r) => r.id === 'home-inactive')?.enabled === false && after.runtime.next['home-inactive'] == null,
      JSON.stringify({ enabled: after.reminders.find((r) => r.id === 'home-inactive')?.enabled, next: after.runtime.next['home-inactive'] }));
    await run(win, `const p=document.querySelector('#home-reminder'); p.value=${JSON.stringify(reminderId)}; p.dispatchEvent(new Event('change',{bubbles:true}))`);
    await run(win, `return await nudge.deleteReminder('home-inactive')`);
    await waitForState(win, (s) => !s.reminders.some((r) => r.id === 'home-inactive'), 'inactive reminder removed');

    // Fixed-time reminders keep their mode and times when Home presets are attempted.
    let currentReminder = (await stateOf(win)).reminders.find((r) => r.id === reminderId);
    const fixedSchedule = { ...currentReminder.schedule, mode: 'times', every: 37, times: ['09:30', '16:45'], days: [1, 3, 5] };
    await run(win, `const s=await nudge.getState(), r=s.reminders.find(q=>q.id===${JSON.stringify(reminderId)}); return await nudge.saveReminder({...r,schedule:${JSON.stringify(fixedSchedule)}})`);
    await waitForState(win, (s) => s.reminders.find((r) => r.id === reminderId)?.schedule.mode === 'times', 'fixed-time reminder saved');
    const fixedBefore = (await stateOf(win)).reminders.find((r) => r.id === reminderId);
    const fixedButtons = await run(win, `return [...document.querySelectorAll('#home-cadence [data-value]')].map(b=>({disabled:b.disabled,tabIndex:b.tabIndex}))`);
    await run(win, `document.querySelector('#home-cadence [data-value="60"]').click()`);
    await pause(300);
    after = await stateOf(win);
    const fixedAfter = after.reminders.find((r) => r.id === reminderId);
    check('Home presets cannot overwrite fixed-time schedules', fixedButtons.every((b) => b.disabled) && fixedAfter.schedule.mode === 'times' &&
      JSON.stringify(fixedAfter.schedule.times) === JSON.stringify(fixedBefore.schedule.times) && JSON.stringify(fixedAfter.schedule.days) === JSON.stringify(fixedBefore.schedule.days), JSON.stringify(fixedButtons));

    // A non-preset interval must still be reachable with radio-group keyboard navigation.
    const customSchedule = { ...fixedBefore.schedule, mode: 'interval', every: 37 };
    await run(win, `const s=await nudge.getState(), r=s.reminders.find(q=>q.id===${JSON.stringify(reminderId)}); return await nudge.saveReminder({...r,schedule:${JSON.stringify(customSchedule)}})`);
    await waitForState(win, (s) => s.reminders.find((r) => r.id === reminderId)?.schedule.every === 37 && s.reminders.find((r) => r.id === reminderId)?.schedule.mode === 'interval', 'custom interval restored');
    const keyboardSetup = await run(win, `const g=document.querySelector('#home-cadence'), b=g.querySelector('button[tabindex="0"]'); return { found:!!b, value:b?.dataset.value, disabled:b?.disabled, count:g.querySelectorAll('button[tabindex="0"]').length }`);
    await run(win, `const g=document.querySelector('#home-cadence'), b=g.querySelector('button[tabindex="0"]'); b?.focus(); b?.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))`);
    await waitForState(win, (s) => s.reminders.find((r) => r.id === reminderId)?.schedule.every === 45, 'keyboard cadence selection saved');
    const afterKeyboard = await stateOf(win);
    const keyboardReminder = afterKeyboard.reminders.find((r) => r.id === reminderId);
    check('custom intervals retain keyboard access', keyboardSetup.found && keyboardSetup.value === '30' && keyboardSetup.count === 1 && !keyboardSetup.disabled &&
      keyboardReminder.schedule.every === 45 && JSON.stringify(keyboardReminder.schedule.days) === JSON.stringify(customSchedule.days), JSON.stringify(keyboardSetup));

    // The Home desktop demo uses the real overlay bubble; actual YES and Later answers must remain previews.
    const demoBaseline = await stateOf(win);
    const runDesktopDemo = async (outcome) => {
      const oldResponds = overlayResponses.length;
      const oldDone = overlayDone.length;
      await run(win, `document.querySelector('#home-desktop').click()`);
      const overlayReady = await until(() => !!overlayWin() && run(overlayWin(), `return !!document.querySelector('.nbb-bubble[data-state="asking"]')`), `desktop demo shows ${outcome} bubble`, 20000);
      if (!overlayReady) return false;
      await run(overlayWin(), `document.querySelector('.nbb-bubble [data-outcome=${JSON.stringify(outcome)}]')?.click()`);
      const responded = await until(() => overlayResponses.length > oldResponds && overlayResponses[overlayResponses.length - 1]?.outcome === outcome, `${outcome} answer reaches main process`, 8000);
      const finished = await until(() => overlayDone.length > oldDone, `${outcome} demo finishes`, 15000);
      check(`desktop demo ${outcome} answer reaches the main process`, responded, JSON.stringify(overlayResponses[overlayResponses.length - 1]));
      return finished;
    };
    const yesDone = await runDesktopDemo('yes');
    const laterDone = await runDesktopDemo('later');
    after = await stateOf(win);
    check('desktop demo answers leave stats and next runs unchanged', yesDone && laterDone && JSON.stringify(after.stats) === JSON.stringify(demoBaseline.stats) &&
      JSON.stringify(after.runtime.next) === JSON.stringify(demoBaseline.runtime.next), JSON.stringify({ yesDone, laterDone, next: after.runtime.next }));

    // Observe inline replay timing with the real settings window focused and visible, including animation cadence.
    await run(win, `const main=document.querySelector('#main'); main.scrollTop=0; document.activeElement?.blur()`);
    await pause(250);
    win.show();
    win.focus();
    await until(() => win.isVisible() && win.isFocused() && run(win, `return document.visibilityState === 'visible' && document.hasFocus() && document.querySelector('#main').scrollTop===0`), 'Home window visible and focused at top', 6000);
    const focusState = await run(win, `return (() => { const main=document.querySelector('#main'), stage=document.querySelector('#home-stage').getBoundingClientRect(), view=main.getBoundingClientRect();
      return { visibility:document.visibilityState, focused:document.hasFocus(), hash:location.hash, scrollTop:main.scrollTop,
        stageVisible:stage.bottom>view.top&&stage.top<view.bottom, stageTop:Math.round(stage.top), stageBottom:Math.round(stage.bottom) };
    })()`);
    check('inline preview is tested in the visible focused Home window', win.isVisible() && win.isFocused() && focusState.visibility === 'visible' && focusState.focused && focusState.scrollTop === 0 && focusState.stageVisible, JSON.stringify(focusState));
    await run(win, `window.__homeVerifyRaf={count:0,last:performance.now(),handle:0};
      const tick=()=>{window.__homeVerifyRaf.count++;window.__homeVerifyRaf.last=performance.now();window.__homeVerifyRaf.handle=requestAnimationFrame(tick)};
      window.__homeVerifyRaf.handle=requestAnimationFrame(tick)`);

    // Answer the actual Home bubble. Do not replay until the natural reset window has been measured.
    const inlineBaseline = await stateOf(win);
    const clickInlineAnswer = async (outcome) => {
      const clicked = await run(win, `const b=document.querySelector('#home-stage .nbb-bubble[data-state="asking"] [data-outcome=${JSON.stringify(outcome)}]'); if(!b) return false; b.click(); return true`);
      if (!clicked) return false;
      return until(() => run(win, `return document.querySelector('#home-stage .nbb-bubble')?.dataset.state === 'reply'`), `inline ${outcome} reply appears`, 5000);
    };
    const inlineYes = await clickInlineAnswer('yes');
    const inlineTrace = [];
    let inlineAskReturnedAt = null;
    let foregroundSecond = 0;
    let wallSecond = 0;
    let focusRecoveryAttempted = false;
    let focusRecovered = false;
    let focusLostAtWallSecond = null;
    let backgroundCapture = null;
    const sampleInlinePreview = () => run(win, `return (() => {
      const bubble=document.querySelector('#home-stage .nbb-bubble'), buttons=[...document.querySelectorAll('#home-stage .nbb-bubble[data-state="asking"] .nbb-btn[data-outcome]')];
      const frame=window.__homeVerifyRaf;
      return { state:bubble?.dataset.state||'missing', askingButtons:buttons.length, buttonsVisible:buttons.length>=2&&buttons.every(b=>b.getBoundingClientRect().width>0&&Number(getComputedStyle(b).opacity)>0.9),
        visibility:document.visibilityState, focused:document.hasFocus(), frames:frame?.count||0, frameAgeMs:frame?Math.round(performance.now()-frame.last):null };
    })()`);
    const isForeground = (sample) => win.isVisible() && win.isFocused() && sample.visibility === 'visible' && sample.focused;
    if (inlineYes) {
      // Count only seconds observed in the foreground. A backgrounded Electron window pauses
      // requestAnimationFrame by design, so losing focus must not consume the preview timeout.
      const observationDeadline = Date.now() + 35000;
      while (foregroundSecond < 20 && Date.now() < observationDeadline) {
        await pause(1000);
        wallSecond++;
        const sample = await sampleInlinePreview();
        const foreground = isForeground(sample);
        if (foreground) foregroundSecond++;
        inlineTrace.push({ wallSecond, foregroundSecond, foreground, ...sample });

        if (!foreground) {
          if (focusLostAtWallSecond === null) focusLostAtWallSecond = wallSecond;
          if (!backgroundCapture) {
            backgroundCapture = 'home-inline-yes-background.png';
            fs.writeFileSync(path.join(out, backgroundCapture), (await win.webContents.capturePage()).toPNG());
          }
          if (focusRecoveryAttempted) break;

          // Preserve the hidden state, then reacquire once; do not keep stealing focus from other work.
          focusRecoveryAttempted = true;
          win.show();
          win.focus();
          focusRecovered = await until(() => win.isVisible() && win.isFocused() &&
            run(win, `return document.visibilityState === 'visible' && document.hasFocus()`),
          'Home window regains focus after backgrounding', 6000);
          if (!focusRecovered) break;
          const resumed = await sampleInlinePreview();
          const resumedForeground = isForeground(resumed);
          inlineTrace.push({ wallSecond, foregroundSecond, foreground:resumedForeground, resumed:true, ...resumed });
          if (!resumedForeground) break;
          if (resumed.state === 'asking' && resumed.buttonsVisible && inlineAskReturnedAt === null) inlineAskReturnedAt = foregroundSecond;
          continue;
        }

        if (sample.state === 'asking' && sample.buttonsVisible && inlineAskReturnedAt === null) inlineAskReturnedAt = foregroundSecond;
        if (foregroundSecond === 3 || foregroundSecond === 6) {
          fs.writeFileSync(path.join(out, `home-inline-yes-${foregroundSecond}s.png`), (await win.webContents.capturePage()).toPNG());
        }
        if (inlineAskReturnedAt !== null && foregroundSecond >= 6) break;
      }
    }
    await run(win, `if(window.__homeVerifyRaf?.handle) cancelAnimationFrame(window.__homeVerifyRaf.handle); delete window.__homeVerifyRaf`);
    const foregroundSamples = inlineTrace.filter((sample) => sample.foreground);
    const backgroundSamples = inlineTrace.filter((sample) => !sample.foreground);
    const finalInlineSample = foregroundSamples[foregroundSamples.length - 1] || inlineTrace[inlineTrace.length - 1] || {};
    const frameSampleBeforeBackground = backgroundSamples.length
      ? [...inlineTrace.slice(0, inlineTrace.indexOf(backgroundSamples[0]))].reverse().find((sample) => sample.foreground)
      : null;
    const backgroundRafStalled = !!frameSampleBeforeBackground && backgroundSamples[0].frames === frameSampleBeforeBackground.frames && backgroundSamples[0].frameAgeMs > 250;
    inlineDiagnostic = { windowVisible:win.isVisible(), windowFocused:win.isFocused(), ...focusState, inlineYes,
      inlineAskReturnedAtForegroundSec:inlineAskReturnedAt, foregroundSeconds:foregroundSecond, wallSeconds:wallSecond,
      focusRecoveryAttempted, focusRecovered, focusLostAtWallSecond, backgroundRafStalled, trace:inlineTrace };
    const hadFocusLoss = backgroundSamples.length > 0;
    check('inline YES naturally returns to asking within 20 foreground seconds', inlineYes &&
      (!hadFocusLoss || focusRecovered) && inlineAskReturnedAt !== null && foregroundSecond >= 6,
      JSON.stringify({ visibleSeconds:foregroundSecond, returnedAtForegroundSec:inlineAskReturnedAt, focusRecoveryAttempted, focusRecovered, trace:inlineTrace.slice(-4) }));
    check('Home remains visible or successfully regains focus after backgrounding', inlineTrace.length > 0 && (!hadFocusLoss || focusRecovered),
      JSON.stringify({ focusRecoveryAttempted, focusRecovered, lostAtWallSecond:focusLostAtWallSecond, backgroundRafStalled }));
    check('Home preview animation frames stay active during foreground observation', foregroundSamples.length >= 6 && finalInlineSample.frames > 100 && finalInlineSample.frameAgeMs < 100,
      JSON.stringify({ foregroundSamples:foregroundSamples.length, visibleSeconds:foregroundSecond, frames:finalInlineSample.frames, lastFrameAgeMs:finalInlineSample.frameAgeMs }));
    check('renderer frames advance while Home is foregrounded', foregroundSamples.some((sample) => sample.frames > 0 && sample.frameAgeMs < 100),
      JSON.stringify(foregroundSamples.slice(0, 2)));

    // Preserve the natural-reset result above. Replay only lets the independent Later-answer check continue.
    if (inlineAskReturnedAt === null) {
      await run(win, `document.querySelector('#home-replay').click()`);
      await until(() => run(win, `return document.querySelector('#home-stage .nbb-bubble[data-state="asking"] .nbb-btn[data-outcome="later"]')`), 'Replay restores Home question after timing capture', 6000);
    }
    const inlineLater = await clickInlineAnswer('later');
    after = await stateOf(win);
    check('inline bubble answers leave stats and next runs unchanged', inlineYes && inlineLater && JSON.stringify(after.stats) === JSON.stringify(inlineBaseline.stats) &&
      JSON.stringify(after.runtime.next) === JSON.stringify(inlineBaseline.runtime.next), JSON.stringify({ inlineYes, inlineLater }));

    // With no saved reminders, Home stays usable and keeps its template-backed preview.
    for (const item of [...(await stateOf(win)).reminders]) await run(win, `return await nudge.deleteReminder(${JSON.stringify(item.id)})`);
    await waitForState(win, (s) => s.reminders.length === 0, 'all reminders removed for fallback preview');
    const fallback = await run(win, `return { disabled:document.querySelector('#home-reminder').disabled, value:document.querySelector('#home-reminder').value,
      optionCount:document.querySelectorAll('#home-reminder option').length, floorCount:document.querySelectorAll('#home-stage > .stage-floor').length,
      avatarCount:document.querySelectorAll('#home-stage .nb-avatar').length, count:document.querySelector('#home-count').textContent,
      canvasCount:document.querySelectorAll('#home-stage .nb-avatar canvas').length, svgCount:document.querySelectorAll('#home-stage .nb-avatar svg').length,
      cadenceDisabled:[...document.querySelectorAll('#home-cadence button')].every(b=>b.disabled) }`);
    check('Home falls back to a usable preview without saved reminders', fallback.disabled && fallback.value === '' && fallback.optionCount === 1 &&
      fallback.floorCount === 1 && fallback.avatarCount === 1 && (fallback.canvasCount === 1 || (fallback.canvasCount === 0 && fallback.svgCount === 1)) &&
      fallback.cadenceDisabled && /first check-in/i.test(fallback.count), JSON.stringify(fallback));
    await run(win, `return await nudge.saveReminder(${JSON.stringify(seed)})`);
    await waitForState(win, (s) => s.reminders.some((r) => r.id === reminderId), 'seed reminder restored after fallback check');

    // Leaving Home must destroy its avatar layer; re-entering should create exactly one fresh preview.
    await run(win, `document.querySelector('.nav-item[data-section="reminders"]').click()`);
    const leftHome = await until(() => run(win, `return !document.querySelector('#sec-reminders').hidden && document.querySelectorAll('#home-stage > .stage-floor').length === 0 && document.querySelectorAll('#home-stage .nb-avatar').length === 0`), 'Home preview destroyed when leaving');
    await run(win, `document.querySelector('.nav-item[data-section="home"]').click()`);
    const reentered = await until(() => run(win, `return (() => {
      const stage=document.querySelector('#home-stage'), avatars=stage.querySelectorAll('.nb-avatar').length;
      const canvases=stage.querySelectorAll('.nb-avatar canvas').length, svgs=stage.querySelectorAll('.nb-avatar svg').length;
      return location.hash==='#home' && stage.querySelectorAll(':scope > .stage-floor').length===1 && avatars===1 &&
        (canvases===1 || (canvases===0 && svgs===1));
    })()`), 'Home preview re-enters once');
    check('navigation re-entry leaves one preview with no stage-floor leak', leftHome && reentered, JSON.stringify({ leftHome, reentered }));
    check('no renderer errors', errors.length === 0, errors.slice(0, 6).join(' || '));
    check('Home preview was ready for integration checks', homePreviewReady);
  } catch (err) {
    check('Home verification completed without a crash', false, String(err && err.stack || err));
  }

  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ result: results.every((item) => item.pass) ? 'PASS' : 'FAIL', results, errors,
    diagnostics: inlineDiagnostic || null,
    screenshots: ['home-light.png', 'home-dark.png', 'home-setup.png', 'home-inline-yes-3s.png', 'home-inline-yes-6s.png', 'home-inline-yes-background.png'].filter((name) => fs.existsSync(path.join(out, name))),
    profile: dataDir }, null, 2));
  const failures = results.filter((item) => !item.pass).length;
  console.log(`HOME VERIFY ${failures ? `FAILED (${failures})` : 'PASS'}`);
  if (process.env.NUDGE_HOME_HOLD === '1') await pause(30000);
  app.exit(failures ? 1 : 0);
});
