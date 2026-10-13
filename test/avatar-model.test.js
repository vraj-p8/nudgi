'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { REQUIRED_BONES, installModelFile, recoverInterruptedImport, validateModel } = require('../src/main/avatar-model');

function rigDoc() {
  const nodes = [{ name: 'Armature', children: [] }];
  const indices = {};
  const add = (name, parent) => {
    const index = nodes.length;
    nodes.push({ name, children: [] });
    indices[name] = index;
    nodes[parent].children.push(index);
    return index;
  };

  const hips = add('Hips', 0);
  const spine = add('Spine', hips);
  const spine1 = add('Spine1', spine);
  const spine2 = add('Spine2', spine1);
  const neck = add('Neck', spine2);
  add('Head', neck);
  for (const side of ['Left', 'Right']) {
    let parent = add(`${side}Shoulder`, spine2);
    parent = add(`${side}Arm`, parent);
    parent = add(`${side}ForeArm`, parent);
    add(`${side}Hand`, parent);
    parent = add(`${side}UpLeg`, hips);
    parent = add(`${side}Leg`, parent);
    parent = add(`${side}Foot`, parent);
    add(`${side}ToeBase`, parent);
  }

  const meshNode = nodes.length;
  nodes.push({ name: 'AvatarMesh', mesh: 0, skin: 0 });
  const joints = REQUIRED_BONES.map((name) => indices[name]);
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, meshNode] }],
    nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    skins: [{ skeleton: 0, joints }],
    buffers: [{ byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] }],
  };
}

function glb(doc = rigDoc(), bin = Buffer.alloc(36), { includeBin = true } = {}) {
  const json = Buffer.from(JSON.stringify(doc));
  const jsonChunk = Buffer.alloc((json.length + 3) & ~3, 0x20);
  json.copy(jsonChunk);
  const binChunk = Buffer.alloc((bin.length + 3) & ~3);
  bin.copy(binChunk);
  const chunks = [jsonChunk, ...(includeBin ? [binChunk] : [])];
  const chunkTypes = [0x4e4f534a, 0x004e4942];
  const length = 12 + chunks.reduce((sum, chunk) => sum + 8 + chunk.length, 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(length, 8);
  const chunkHeaders = chunks.map((chunk, index) => {
    const out = Buffer.alloc(8);
    out.writeUInt32LE(chunk.length, 0);
    out.writeUInt32LE(chunkTypes[index], 4);
    return out;
  });
  return Buffer.concat([header, ...chunks.flatMap((chunk, i) => [chunkHeaders[i], chunk])]);
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nudgi-avatar-model-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('accepts a self-contained GLB with the full renderer rig and in-bounds mesh data', () => {
  const doc = validateModel(glb());
  assert.equal(doc.skins[0].joints.length, REQUIRED_BONES.length);
  assert.equal(REQUIRED_BONES.includes('Spine2'), true);
  assert.equal(REQUIRED_BONES.includes('RightToeBase'), true);
});

test('rejects unsupported rig bones, external assets, and required compression extensions', () => {
  const missingToe = rigDoc();
  missingToe.skins[0].joints = missingToe.skins[0].joints.filter((i) => missingToe.nodes[i].name !== 'LeftToeBase');
  assert.throws(() => validateModel(glb(missingToe)), /Avaturn T-pose/);

  const external = rigDoc();
  external.images = [{ uri: 'https://example.com/avatar.png' }];
  assert.throws(() => validateModel(glb(external)), /self-contained/);

  const compressed = rigDoc();
  compressed.extensionsRequired = ['KHR_draco_mesh_compression'];
  assert.throws(() => validateModel(glb(compressed)), /compression/);
});

test('rejects broken GLB chunks, invalid graph references, and buffer or accessor overrun', () => {
  const truncated = glb();
  truncated.writeUInt32LE(truncated.length + 4, 8);
  assert.throws(() => validateModel(truncated), /GLB 2\.0/);

  const badChild = rigDoc();
  badChild.nodes[0].children.push(9999);
  assert.throws(() => validateModel(glb(badChild)), /invalid model data/);

  const badView = rigDoc();
  badView.bufferViews[0].byteLength = 40;
  assert.throws(() => validateModel(glb(badView)), /invalid model data/);

  const badAccessor = rigDoc();
  badAccessor.accessors[0].count = 100;
  assert.throws(() => validateModel(glb(badAccessor)), /invalid model data/);

  assert.throws(() => validateModel(glb(rigDoc(), Buffer.alloc(36), { includeBin: false })), /invalid model data/);
});

test('malformed optional arrays, transforms, and skin accessors fail as friendly GLB errors', () => {
  const badMatrix = rigDoc();
  badMatrix.nodes[0].matrix = { values: 'not a matrix' };
  assert.throws(() => validateModel(glb(badMatrix)), /invalid model data/);

  const badAccessors = rigDoc();
  badAccessors.accessors = {};
  assert.throws(() => validateModel(glb(badAccessors)), /invalid model data/);

  const missingInverseBindAccessor = rigDoc();
  delete missingInverseBindAccessor.accessors;
  missingInverseBindAccessor.skins[0].inverseBindMatrices = 0;
  assert.throws(() => validateModel(glb(missingInverseBindAccessor)), /invalid model data/);
});

test('invalid imports leave the saved model and rollback copy untouched', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const dest = path.join(profile, 'avatar.glb');
  const source = path.join(dir, 'invalid.glb');
  const current = Buffer.from('currently selected avatar');
  const previous = Buffer.from('older rollback copy');
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(dest, current);
  await fs.writeFile(`${dest}.previous`, previous);
  await fs.writeFile(source, Buffer.from('not a GLB'));

  await assert.rejects(installModelFile(source, profile), /GLB 2\.0/);
  assert.deepEqual(await fs.readFile(dest), current);
  assert.deepEqual(await fs.readFile(`${dest}.previous`), previous);
  assert.deepEqual((await fs.readdir(profile)).sort(), ['avatar.glb', 'avatar.glb.previous']);
});

test('valid imports stage asynchronously, preserve the prior model, and issue a fresh URL revision', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const source = path.join(dir, 'avatar.glb');
  const dest = path.join(profile, 'avatar.glb');
  const data = glb();
  const current = Buffer.from('previously selected avatar');
  await fs.writeFile(source, data);
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(dest, current);

  const first = await installModelFile(source, profile);
  assert.deepEqual(await fs.readFile(dest), data);
  assert.deepEqual(await fs.readFile(`${dest}.previous`), current);

  const second = await installModelFile(source, profile);
  assert.notEqual(second.revision, first.revision);
  assert.deepEqual(await fs.readFile(dest), data);
  assert.deepEqual(await fs.readFile(`${dest}.previous`), data);
  assert.deepEqual((await fs.readdir(profile)).sort(), ['avatar.glb', 'avatar.glb.previous']);
});

test('keeps the rollback file if Windows replacement and both restore paths fail', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const source = path.join(dir, 'avatar.glb');
  const dest = path.join(profile, 'avatar.glb');
  const original = Buffer.from('previously selected avatar');
  await fs.writeFile(source, glb());
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(dest, original);

  const rename = fs.rename;
  const copyFile = fs.copyFile;
  let installAttempts = 0;
  fs.rename = async (from, to) => {
    if (to === dest && from.endsWith('.pending')) {
      installAttempts++;
      const err = new Error('simulated Windows sharing violation');
      err.code = 'EPERM';
      throw err;
    }
    if (to === dest && from.endsWith('.rollback')) {
      const err = new Error('simulated locked destination');
      err.code = 'EPERM';
      throw err;
    }
    return rename(from, to);
  };
  fs.copyFile = async (from, to, ...args) => {
    if (from.endsWith('.rollback') && to === dest) throw new Error('simulated copy failure');
    return copyFile(from, to, ...args);
  };
  try {
    await assert.rejects(installModelFile(source, profile), /Recovery copy kept at avatar\.glb\..+\.rollback/);
  } finally {
    fs.rename = rename;
    fs.copyFile = copyFile;
  }

  assert.equal(installAttempts, 2);
  const names = await fs.readdir(profile);
  const recovery = names.find((name) => name.endsWith('.rollback'));
  assert.ok(recovery, 'rollback copy remains available for recovery');
  assert.deepEqual(await fs.readFile(path.join(profile, recovery)), original);
  assert.deepEqual(await fs.readFile(`${dest}.previous`), original);
  assert.ok(!names.some((name) => name.endsWith('.pending')));
});

test('concurrent model writes to one profile share a single staged install', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const source = path.join(dir, 'avatar.glb');
  const data = glb();
  await fs.writeFile(source, data);

  const [first, second] = await Promise.all([installModelFile(source, profile), installModelFile(source, profile)]);
  assert.equal(first.revision, second.revision);
  assert.deepEqual(await fs.readFile(path.join(profile, 'avatar.glb')), data);
});

test('startup recovery restores the previous model after an interrupted preview and keeps its backup', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const source = path.join(dir, 'candidate.glb');
  const dest = path.join(profile, 'avatar.glb');
  const original = Buffer.from('previously selected avatar');
  await fs.writeFile(source, glb());
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(dest, original);

  await installModelFile(source, profile, { review: true });
  assert.ok((await fs.readFile(dest)).length > original.length);
  assert.equal(recoverInterruptedImport(profile), true);
  assert.deepEqual(await fs.readFile(dest), original);
  assert.deepEqual(await fs.readFile(`${dest}.previous`), original);
  assert.ok(!(await fs.readdir(profile)).includes('avatar.glb.review'));
});

test('startup recovery removes an interrupted first import and tolerates a missing avatar directory', async (t) => {
  const dir = await tempDir(t);
  const profile = path.join(dir, 'avatars');
  const source = path.join(dir, 'candidate.glb');
  const dest = path.join(profile, 'avatar.glb');
  await fs.writeFile(source, glb());

  assert.equal(recoverInterruptedImport(profile), false);
  await installModelFile(source, profile, { review: true });
  assert.equal(recoverInterruptedImport(profile), true);
  await assert.rejects(fs.stat(dest), { code: 'ENOENT' });
  assert.ok(!(await fs.readdir(profile)).some((name) => /\.(?:pending|rollback|restore|displaced|review-pending)$/.test(name)));
});
