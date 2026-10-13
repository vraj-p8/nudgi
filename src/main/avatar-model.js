'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_MODEL_BYTES = 25 * 1024 * 1024;
const REQUIRED_BONES = [
  'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand',
  'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'LeftToeBase',
  'RightUpLeg', 'RightLeg', 'RightFoot', 'RightToeBase',
];
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

const invalid = () => { throw new Error('This GLB contains invalid model data. Export a fresh GLB from Avaturn and try again.'); };
const isIndex = (value, values) => Number.isInteger(value) && value >= 0 && value < values.length;
const isUInt = (value) => Number.isInteger(value) && value >= 0;
const array = (doc, key) => {
  if (doc[key] !== undefined && !Array.isArray(doc[key])) invalid();
  return doc[key] || [];
};

function validateModel(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length > MAX_MODEL_BYTES) throw new Error('Choose a GLB model under 25 MB.');
  if (buffer.length < 20 || buffer.readUInt32LE(0) !== 0x46546c67 || buffer.readUInt32LE(4) !== 2 || buffer.readUInt32LE(8) !== buffer.length) {
    throw new Error('This is not a valid GLB 2.0 file.');
  }

  const chunks = [];
  for (let offset = 12; offset < buffer.length;) {
    if (offset + 8 > buffer.length) invalid();
    const length = buffer.readUInt32LE(offset);
    const type = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (length % 4 || end > buffer.length || end < start) invalid();
    chunks.push({ type, start, end, length });
    offset = end;
  }
  if (!chunks.length || chunks[0].type !== JSON_CHUNK || chunks.length > 2 || (chunks[1] && chunks[1].type !== BIN_CHUNK)) {
    throw new Error('Export a self-contained Avaturn GLB with embedded textures.');
  }
  if (chunks.length !== 2) invalid();

  let doc;
  try { doc = JSON.parse(buffer.subarray(chunks[0].start, chunks[0].end).toString('utf8')); }
  catch { throw new Error('The GLB metadata is unreadable.'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.asset?.version !== '2.0') invalid();

  const buffers = array(doc, 'buffers');
  const views = array(doc, 'bufferViews');
  const accessors = array(doc, 'accessors');
  const nodes = array(doc, 'nodes');
  const meshes = array(doc, 'meshes');
  const skins = array(doc, 'skins');
  const scenes = array(doc, 'scenes');
  const images = array(doc, 'images');
  const textures = array(doc, 'textures');
  const samplers = array(doc, 'samplers');
  const materials = array(doc, 'materials');
  const requiredExtensions = array(doc, 'extensionsRequired');
  if (requiredExtensions.length) throw new Error('Export without compression or required extensions.');
  if ([...buffers, ...images].some((entry) => entry && entry.uri)) {
    throw new Error('Export a self-contained GLB with embedded textures.');
  }

  const binary = chunks[1];
  if (buffers.length !== 1 || !isUInt(buffers[0]?.byteLength) || buffers[0].byteLength < 1 ||
    binary.length < buffers[0].byteLength || binary.length > buffers[0].byteLength + 3) invalid();
  const binaryLength = buffers[0].byteLength;
  validateAccessors(accessors, views, binaryLength);

  for (const mesh of meshes) {
    if (!mesh || !Array.isArray(mesh.primitives) || !mesh.primitives.length) invalid();
    for (const primitive of mesh.primitives) {
      const attrs = primitive?.attributes;
      if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs) || !Object.keys(attrs).length ||
        Object.values(attrs).some((index) => !isIndex(index, accessors))) invalid();
      if (primitive.indices !== undefined && !isIndex(primitive.indices, accessors)) invalid();
      if (primitive.material !== undefined && !isIndex(primitive.material, materials)) invalid();
    }
  }

  if (!nodes.length || !skins.length || !scenes.length) invalid();
  const parents = new Array(nodes.length).fill(-1);
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node || typeof node !== 'object' || Array.isArray(node)) invalid();
    for (const [key, size] of [['translation', 3], ['rotation', 4], ['scale', 3], ['matrix', 16]]) {
      if (node[key] !== undefined && (!Array.isArray(node[key]) || node[key].length !== size || node[key].some((n) => !Number.isFinite(n)))) invalid();
    }
    if (node.matrix && (node.translation || node.rotation || node.scale)) invalid();
    if (node.mesh !== undefined && !isIndex(node.mesh, meshes)) invalid();
    if (node.skin !== undefined && (!isIndex(node.skin, skins) || node.mesh === undefined)) invalid();
    if (node.children !== undefined && !Array.isArray(node.children)) invalid();
    for (const child of node.children || []) {
      if (!isIndex(child, nodes) || parents[child] !== -1) invalid();
      parents[child] = i;
    }
  }

  for (const skin of skins) {
    if (!skin || !Array.isArray(skin.joints) || !skin.joints.length ||
      skin.joints.some((joint) => !isIndex(joint, nodes)) || new Set(skin.joints).size !== skin.joints.length) invalid();
    if (skin.skeleton !== undefined && !isIndex(skin.skeleton, nodes)) invalid();
    if (skin.inverseBindMatrices !== undefined) {
      if (!isIndex(skin.inverseBindMatrices, accessors)) invalid();
      const accessor = accessors[skin.inverseBindMatrices];
      if (accessor.type !== 'MAT4' ||
        accessor.componentType !== 5126 || accessor.count !== skin.joints.length) invalid();
    }
  }

  const sceneIndex = doc.scene === undefined ? 0 : doc.scene;
  if (!isIndex(sceneIndex, scenes)) invalid();
  const roots = scenes[sceneIndex]?.nodes;
  if (!Array.isArray(roots) || !roots.length || new Set(roots).size !== roots.length ||
    roots.some((index) => !isIndex(index, nodes) || parents[index] !== -1)) invalid();
  const reachable = new Set();
  const pending = [...roots];
  while (pending.length) {
    const index = pending.pop();
    if (reachable.has(index)) continue;
    reachable.add(index);
    pending.push(...(nodes[index].children || []));
  }
  if (![...reachable].some((index) => nodes[index].mesh !== undefined)) invalid();

  validateRig(nodes, skins, parents, reachable);
  for (const image of images) {
    if (!image || !isIndex(image.bufferView, views) || !['image/png', 'image/jpeg'].includes(image.mimeType)) invalid();
  }
  for (const texture of textures) {
    if (!texture || !isIndex(texture.source, images) ||
      (texture.sampler !== undefined && !isIndex(texture.sampler, samplers))) invalid();
  }
  return doc;
}

function validateAccessors(accessors, views, bufferLength) {
  for (const view of views) {
    if (!view || view.buffer !== 0 || !isUInt(view.byteOffset ?? 0) || !isUInt(view.byteLength) || view.byteLength < 1 ||
      (view.byteOffset ?? 0) + view.byteLength > bufferLength ||
      (view.byteStride !== undefined && (!Number.isInteger(view.byteStride) || view.byteStride < 4 || view.byteStride > 252 || view.byteStride % 4))) invalid();
  }

  for (const accessor of accessors) {
    if (!accessor || !isUInt(accessor.count) || accessor.count < 1 ||
      !COMPONENT_BYTES[accessor.componentType] || !COMPONENTS[accessor.type]) invalid();
    const componentBytes = COMPONENT_BYTES[accessor.componentType];
    const elementBytes = accessorElementBytes(accessor.type, componentBytes);
    const offset = accessor.byteOffset ?? 0;
    if (!isUInt(offset) || offset % componentBytes) invalid();
    if (accessor.min !== undefined || accessor.max !== undefined) {
      const size = COMPONENTS[accessor.type];
      for (const bounds of [accessor.min, accessor.max]) {
        if (bounds !== undefined && (!Array.isArray(bounds) || bounds.length !== size || bounds.some((n) => !Number.isFinite(n)))) invalid();
      }
      if (accessor.min && accessor.max && accessor.min.some((n, i) => n > accessor.max[i])) invalid();
    }

    if (accessor.bufferView !== undefined) {
      if (!isIndex(accessor.bufferView, views)) invalid();
      const view = views[accessor.bufferView];
      const stride = view.byteStride ?? elementBytes;
      const viewOffset = view.byteOffset ?? 0;
      if (view.buffer !== 0 || !isUInt(viewOffset) || !isUInt(view.byteLength) || view.byteLength < 1 ||
        viewOffset + view.byteLength > bufferLength || stride < elementBytes || stride % componentBytes ||
        (viewOffset + offset) % componentBytes || offset + (accessor.count - 1) * stride + elementBytes > view.byteLength) invalid();
    } else if (!accessor.sparse) invalid();

    if (accessor.sparse) validateSparse(accessor.sparse, accessor, views, componentBytes, elementBytes, bufferLength);
  }

}

function accessorElementBytes(type, componentBytes) {
  if (!type.startsWith('MAT')) return COMPONENTS[type] * componentBytes;
  const side = Number(type.slice(3));
  const columnBytes = side * componentBytes;
  return side * (componentBytes < 4 ? Math.ceil(columnBytes / 4) * 4 : columnBytes);
}

function validateSparse(sparse, accessor, views, componentBytes, elementBytes, bufferLength) {
  const { count, indices, values } = sparse;
  if (!isUInt(count) || count < 1 || count > accessor.count || !indices || !values ||
    ![5121, 5123, 5125].includes(indices.componentType) || !isIndex(indices.bufferView, views) || !isIndex(values.bufferView, views)) invalid();
  const indexBytes = COMPONENT_BYTES[indices.componentType];
  for (const [part, bytes] of [[indices, indexBytes], [values, elementBytes]]) {
    const view = views[part.bufferView];
    const offset = part.byteOffset ?? 0;
    if (view.buffer !== 0 || !isUInt(view.byteOffset ?? 0) || !isUInt(view.byteLength) ||
      (view.byteOffset ?? 0) + view.byteLength > bufferLength || !isUInt(offset) ||
      offset % (part === indices ? indexBytes : componentBytes) || offset + count * bytes > view.byteLength) invalid();
  }
}

function validateRig(nodes, skins, parents, reachable) {
  const skin = skins.find((candidate) => REQUIRED_BONES.every((name) =>
    candidate.joints.some((index) => reachable.has(index) && nodes[index].name === name)));
  if (!skin) rigError();
  const jointSet = new Set(skin.joints);
  const result = {};
  for (const name of REQUIRED_BONES) {
    const matches = skin.joints.filter((index) => reachable.has(index) && nodes[index].name === name);
    if (matches.length !== 1) rigError();
    result[name] = matches[0];
  }
  for (const index of Object.values(result)) {
    let current = index;
    while (current !== result.Hips && current >= 0) {
      if (!jointSet.has(current)) rigError();
      current = parents[current];
    }
    if (current !== result.Hips) rigError();
  }
  const hasRenderedSkin = [...reachable].some((index) => nodes[index].skin !== undefined && nodes[index].skin < skins.length &&
    skins[nodes[index].skin].joints.includes(result.Hips) && REQUIRED_BONES.every((name) => skins[nodes[index].skin].joints.includes(result[name])));
  if (!hasRenderedSkin) rigError();
}

function rigError() {
  throw new Error('Use an Avaturn T-pose humanoid with the standard, unprefixed rig bones, including Spine1/Spine2, shoulders, and toes.');
}

async function readModelFile(source) {
  if (path.extname(source).toLowerCase() !== '.glb') throw new Error('Choose a GLB model under 25 MB.');
  const chunks = [];
  let size = 0;
  for await (const chunk of fs.createReadStream(source, { highWaterMark: 256 * 1024 })) {
    size += chunk.length;
    if (size > MAX_MODEL_BYTES) throw new Error('Choose a GLB model under 25 MB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

const installs = new Map();
async function installModelFile(source, directory, { review = false } = {}) {
  const dest = path.join(directory, 'avatar.glb');
  if (installs.has(dest)) return installs.get(dest);
  const promise = replaceModelFile(source, directory, dest, review).finally(() => installs.delete(dest));
  installs.set(dest, promise);
  return promise;
}

async function replaceModelFile(source, directory, dest, review) {
  const bytes = await readModelFile(source);
  validateModel(bytes);
  await fs.promises.mkdir(directory, { recursive: true });

  const suffix = randomUUID();
  const pending = `${dest}.${suffix}.pending`;
  const rollback = `${dest}.${suffix}.rollback`;
  const reviewFile = `${dest}.review`;
  const reviewPending = `${dest}.${suffix}.review-pending`;
  let handle;
  let hadPrevious = false;
  let preserveRollback = false;
  let preserveReview = false;
  let wroteReview = false;
  try {
    handle = await fs.promises.open(pending, 'wx');
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;

    try {
      const stat = await fs.promises.stat(dest);
      if (!stat.isFile()) throw new Error('The saved avatar path is not a file.');
      hadPrevious = true;
      await fs.promises.copyFile(dest, `${dest}.previous`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    if (review) {
      try { await fs.promises.access(reviewFile); throw new Error('A previous avatar import needs recovery before another import.'); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      const journal = await fs.promises.open(reviewPending, 'wx');
      try { await journal.writeFile(hadPrevious ? '1' : '0'); await journal.sync(); }
      finally { await journal.close(); }
      await fs.promises.rename(reviewPending, reviewFile);
      wroteReview = true;
    }

    try {
      await fs.promises.rename(pending, dest);
    } catch (replaceError) {
      if (!hadPrevious) throw replaceError;
      await fs.promises.rename(dest, rollback);
      try {
        await fs.promises.rename(pending, dest);
      } catch (installError) {
        try { await fs.promises.rename(rollback, dest); }
        catch {
          try { await fs.promises.copyFile(rollback, dest); }
          catch (restoreError) {
            preserveRollback = true;
            preserveReview = review;
            throw new Error(`Avatar import failed and the previous model could not be restored. Recovery copy kept at ${path.basename(rollback)}. ${restoreError.message}`);
          }
        }
        throw installError;
      }
      await fs.promises.rm(rollback, { force: true }).catch(() => {});
    }
    preserveReview = review;
    return { path: dest, revision: suffix, hadPrevious };
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.rm(pending, { force: true }).catch(() => {});
    await fs.promises.rm(reviewPending, { force: true }).catch(() => {});
    if (!preserveRollback) await fs.promises.rm(rollback, { force: true }).catch(() => {});
    if (wroteReview && !preserveReview) await fs.promises.rm(reviewFile, { force: true }).catch(() => {});
  }
}

async function clearReviewJournal(directory) {
  await fs.promises.rm(path.join(directory, 'avatar.glb.review'), { force: true });
}

function recoverInterruptedImport(directory) {
  const dest = path.join(directory, 'avatar.glb');
  const review = `${dest}.review`;
  if (!fs.existsSync(directory)) return false;
  let journal;
  try { journal = fs.readFileSync(review, 'utf8'); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (journal !== undefined) {
    const previous = `${dest}.previous`;
    const hadPrevious = journal === '1' || (journal !== '0' && fs.existsSync(previous));
    if (hadPrevious) {
      if (!fs.existsSync(previous)) throw new Error('The interrupted avatar import has no previous-model backup.');
      const staged = `${dest}.${randomUUID()}.restore`;
      try {
        fs.copyFileSync(previous, staged);
        try { fs.renameSync(staged, dest); }
        catch { fs.copyFileSync(staged, dest); }
      } finally { fs.rmSync(staged, { force: true }); }
    } else {
      fs.rmSync(dest, { force: true });
    }
    fs.rmSync(review, { force: true });
  }

  for (const name of fs.readdirSync(directory)) {
    if (/^avatar\.glb\..+\.(?:pending|rollback|restore|displaced|review-pending)$/i.test(name)) {
      fs.rmSync(path.join(directory, name), { force: true });
    }
  }
  return journal !== undefined;
}

module.exports = { MAX_MODEL_BYTES, REQUIRED_BONES, clearReviewJournal, installModelFile, recoverInterruptedImport, validateModel };
