// Verify that a real Electron quit rolls back an unconfirmed avatar import.
// Uses only a task-owned profile; NUDGE_TEST_MODEL is read, never modified.
const { app, BrowserWindow, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { sanitizeConfig } = require('../src/main/store');
const { validateModel } = require('../src/main/avatar-model');
const source = process.env.NUDGE_TEST_MODEL;
if (!source || !path.isAbsolute(source)) throw new Error('Set NUDGE_TEST_MODEL to a local GLB.');
const out = path.resolve(__dirname, '../output/import-quit');
const profile = path.join(out, `profile-${Date.now()}`);
const avatars = path.join(profile, 'avatars');
fs.mkdirSync(avatars, { recursive: true });
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const originalHash = hash(source);
const dest = path.join(avatars, 'avatar.glb');
fs.copyFileSync(source, dest);
// Change only metadata to distinguish the staged candidate from the previous model.
const bytes = fs.readFileSync(source);
const jsonEnd = 20 + bytes.readUInt32LE(12);
const json = JSON.parse(bytes.subarray(20, jsonEnd).toString('utf8'));
json.asset.generator = 'Nudgi isolated import-quit verification';
const encoded = Buffer.from(JSON.stringify(json));
const padded = Buffer.alloc(Math.ceil(encoded.length / 4) * 4, 0x20);
encoded.copy(padded);
const header = Buffer.from(bytes.subarray(0, 20));
header.writeUInt32LE(20 + padded.length + bytes.length - jsonEnd, 8);
header.writeUInt32LE(padded.length, 12);
const candidate = path.join(profile, 'candidate.glb');
const candidateBytes = Buffer.concat([header, padded, bytes.subarray(jsonEnd)]);
validateModel(candidateBytes);
fs.writeFileSync(candidate, candidateBytes);
fs.writeFileSync(path.join(profile, 'config.json'), JSON.stringify(sanitizeConfig({
  settings: { avatarId: 'me3d', launchAtLogin: false, hotkey: '', sound: false },
  runtime: { onboarded: true },
})));
process.env.NUDGE_USER_DATA = profile;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [candidate] });
require('../src/main/main');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let staged = false;
app.on('will-quit', () => {
  try {
    assert.ok(staged, 'candidate was staged before quit');
    assert.equal(hash(dest), originalHash, 'quit restored the previous avatar');
    assert.equal(hash(source), originalHash, 'original source remained untouched');
    assert.ok(!fs.existsSync(`${dest}.review`), 'quit completed the review journal');
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'config.json'))).settings.avatarId, 'me3d');
    fs.writeFileSync(path.join(out, 'verification.json'), JSON.stringify({ result: 'PASS', previousAvatarRestored: true, sourceUnchanged: true }, null, 2));
    console.log('PENDING IMPORT QUIT PASS: previous model and selection restored');
  } catch (err) { console.error(err); process.exitCode = 1; }
});
app.whenReady().then(async () => {
  try {
    let win;
    for (let i = 0; i < 150; i++) {
      win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('/settings/'));
      if (win && await win.webContents.executeJavaScript('!!window.nudge')) break;
      await pause(100);
    }
    assert.ok(win, 'settings IPC is available');
    const state = await win.webContents.executeJavaScript('nudge.pickAvatarModel()');
    assert.ok(state.meta.avatarModelUrl, 'staged candidate has a URL');
    assert.notEqual(hash(dest), originalHash, 'candidate differs from the previous model');
    assert.ok(fs.existsSync(`${dest}.review`), 'pending review has durable recovery');
    staged = true;
    app.quit();
  } catch (err) { console.error(err); process.exitCode = 1; app.quit(); }
});
