// Isolated IPC/UI proof for avatar cancel, validation failure, renderer failure, and same-session reimport.
const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { sanitizeConfig } = require('../src/main/store');

const source = process.env.NUDGE_TEST_MODEL;
if (!source || !path.isAbsolute(source) || !fs.existsSync(source)) throw new Error('Set NUDGE_TEST_MODEL to a local Avaturn GLB.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nudgi-import-e2e-'));
if (path.dirname(root) !== os.tmpdir()) throw new Error('The isolated test profile must stay under the OS temp directory.');
const profile = path.join(root, 'profile');
const fixtures = path.join(root, 'fixtures');
fs.mkdirSync(profile, { recursive: true });
fs.mkdirSync(fixtures, { recursive: true });
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(sanitizeConfig({
  settings: { avatarId: 'nova', launchAtLogin: false, hotkey: '', sound: false },
  runtime: { onboarded: true },
})));
process.env.NUDGE_USER_DATA = profile;

const selectionQueue = [];
dialog.showOpenDialog = async () => selectionQueue.shift() || { canceled: true, filePaths: [] };
require('../src/main/main');

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (win, code) => win.webContents.executeJavaScript(`(async()=>{${code}})()`);
async function until(check, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await pause(100);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}
const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const avatarFile = path.join(profile, 'avatars', 'avatar.glb');

function queueFile(file) { selectionQueue.push({ canceled: false, filePaths: [file] }); }
function queueCancel() { selectionQueue.push({ canceled: true, filePaths: [] }); }
async function clickImport(win) { await run(win, 'document.querySelector("#avatar-import").click()'); }
async function statusHas(win, text) {
  return run(win, `return document.querySelector("#avatar-guide [role=status]")?.textContent.includes(${JSON.stringify(text)})`);
}
async function waitCanvas(win) {
  await until(() => run(win, 'return document.querySelector(".buddy-card[data-id=me3d] canvas")?.style.opacity === "1"'), 'rendered 3D avatar', 45_000);
}

let cleaned = false;
app.on('will-quit', () => {
  if (cleaned) return;
  cleaned = true;
  try { fs.rmSync(root, { recursive: true, force: true }); }
  catch (err) { console.error(`Could not clean isolated avatar test profile: ${err.message}`); }
});

app.whenReady().then(async () => {
  try {
    await until(() => BrowserWindow.getAllWindows().some((win) => win.webContents.getURL().includes('/settings/')), 'settings window');
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().includes('/settings/'));
    await until(() => run(win, 'return !!document.querySelector("#avatar-import")'), 'avatar import controls');
    await run(win, 'document.querySelector("[data-section=buddy]").click();document.querySelector("#avatar-guide-toggle").click()');
    const sourceHash = digest(source);
    const initial = await run(win, 'return await nudge.getState()');
    assert.equal(initial.settings.avatarId, 'nova');

    queueCancel();
    await clickImport(win);
    await until(() => statusHas(win, 'No change'), 'cancel feedback');
    assert.equal((await run(win, 'return await nudge.getState()')).settings.avatarId, 'nova');

    const invalid = path.join(fixtures, 'invalid.glb');
    fs.writeFileSync(invalid, Buffer.from('not a GLB'));
    queueFile(invalid);
    await clickImport(win);
    await until(() => statusHas(win, 'import did not finish'), 'invalid model feedback');
    assert.equal((await run(win, 'return await nudge.getState()')).meta.avatarModelUrl, null);
    assert.ok(!fs.existsSync(avatarFile), 'invalid model leaves the profile empty');

    queueFile(path.resolve(source));
    await clickImport(win);
    await until(() => statusHas(win, 'Your new buddy is ready'), 'first model render and commit', 60_000);
    let state = await run(win, 'return await nudge.getState()');
    assert.equal(state.settings.avatarId, 'me3d');
    const firstUrl = state.meta.avatarModelUrl;
    assert.ok(firstUrl?.startsWith('file:'));
    assert.equal(digest(avatarFile), sourceHash);
    await waitCanvas(win);

    const beforeFailedPreview = digest(avatarFile);
    queueFile(path.resolve(source));
    const candidate = await run(win, 'return await nudge.pickAvatarModel()');
    const candidateUrl = candidate.meta.avatarModelUrl;
    assert.notEqual(candidateUrl, firstUrl, 'same-path import receives a distinct review URL');
    const candidateRevision = new URL(candidateUrl).searchParams.get('v');
    const rolledBack = await run(win, `return await nudge.rollbackAvatarModelImport(${JSON.stringify(candidateRevision)})`);
    assert.ok(rolledBack?.settings, 'preview rejection rolls back through the settings IPC');
    state = await run(win, 'return await nudge.getState()');
    assert.equal(state.settings.avatarId, 'me3d');
    assert.notEqual(state.meta.avatarModelUrl, candidateUrl, 'rollback issues a fresh URL for the restored model');
    assert.equal(digest(avatarFile), beforeFailedPreview);
    await waitCanvas(win);

    const restoredUrl = state.meta.avatarModelUrl;
    queueFile(path.resolve(source));
    await clickImport(win);
    await until(() => statusHas(win, 'Your new buddy is ready'), 'same-session reimport', 60_000);
    state = await run(win, 'return await nudge.getState()');
    assert.equal(state.settings.avatarId, 'me3d');
    assert.notEqual(state.meta.avatarModelUrl, restoredUrl, 'reimport bypasses the previous parsed model URL');
    assert.equal(digest(avatarFile), sourceHash);
    assert.equal(digest(`${avatarFile}.previous`), sourceHash, 'documented previous-avatar backup remains available');
    assert.equal(digest(source), sourceHash, 'source GLB was never changed');
    await waitCanvas(win);

    queueCancel();
    const finalUrl = state.meta.avatarModelUrl;
    await clickImport(win);
    await until(() => statusHas(win, 'No change'), 'cancel after successful import');
    state = await run(win, 'return await nudge.getState()');
    assert.equal(state.settings.avatarId, 'me3d');
    assert.equal(state.meta.avatarModelUrl, finalUrl);
    console.log('AVATAR IMPORT IPC / VALIDATION / REVIEW ROLLBACK / SAME-SESSION REIMPORT PASS');
    app.quit();
  } catch (err) {
    console.error(err.stack || err);
    process.exitCode = 1;
    app.quit();
  }
});
