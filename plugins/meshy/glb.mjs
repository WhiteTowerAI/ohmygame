// Pure-JS GLB 2.0 animation-clip merger: folds clips from animated GLBs sharing one skeleton into the first file.
// Zero external dependencies so the plugin stays self-contained inside Node's permission sandbox.

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COUNTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const align4 = (n) => (n + 3) & ~3;

/** Parses a GLB 2.0 binary into its JSON document and optional BIN chunk. */
function readGlb(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (bytes.byteLength < 20) throw new Error("Invalid GLB: file is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error("Invalid GLB: missing glTF header");
  if (view.getUint32(4, true) !== 2) throw new Error("Invalid GLB: unsupported glTF version");
  const total = view.getUint32(8, true);
  if (total < 20 || total > bytes.byteLength) throw new Error("Invalid GLB: truncated file");
  let json;
  let bin = new Uint8Array(0);
  let offset = 12;
  while (offset + 8 <= total) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > total) throw new Error("Invalid GLB: truncated chunk");
    const chunk = bytes.subarray(start, start + length);
    if (type === CHUNK_JSON && json === undefined) json = JSON.parse(decoder.decode(chunk));
    else if (type === CHUNK_BIN && bin.byteLength === 0) bin = chunk;
    offset = start + length;
  }
  if (!json || typeof json !== "object") throw new Error("Invalid GLB: missing JSON chunk");
  return { json, bin };
}

/** Packs a glTF JSON document and binary buffer segments into a 4-byte-aligned GLB 2.0 Buffer. */
function writeGlb(json, binParts, binLength) {
  const jsonRaw = encoder.encode(JSON.stringify(json));
  const jsonLen = align4(jsonRaw.byteLength);
  const binLen = align4(binLength);
  const total = 12 + 8 + jsonLen + (binLen > 0 ? 8 + binLen : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.writeUInt32LE(CHUNK_JSON, 16);
  out.set(jsonRaw, 20);
  out.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);
  if (binLen > 0) {
    const binHeader = 20 + jsonLen;
    out.writeUInt32LE(binLen, binHeader);
    out.writeUInt32LE(CHUNK_BIN, binHeader + 4);
    let cursor = binHeader + 8;
    for (const part of binParts) {
      out.set(part, cursor);
      cursor += part.byteLength;
    }
  }
  return out;
}

function bufferBytes(doc, index) {
  const buffer = doc.json.buffers?.[index];
  if (!buffer) throw new Error("Invalid GLB: missing buffer");
  if (!buffer.uri) {
    if (index === 0) return doc.bin;
    throw new Error("Invalid GLB: missing binary buffer");
  }
  const match = /^data:[^;,]*;base64,(.*)$/.exec(buffer.uri);
  if (!match) throw new Error("Invalid GLB: external buffer URIs are not supported");
  return new Uint8Array(Buffer.from(match[1], "base64"));
}

function elementByteSize(componentType, type) {
  const size = COMPONENT_BYTES[componentType];
  const count = TYPE_COUNTS[type];
  if (!size || !count) throw new Error("Invalid GLB: unsupported accessor format");
  // glTF 2.0 pads MAT2/MAT3 columns to 4-byte boundaries for 1- and 2-byte component types.
  if (type === "MAT2" && size < 4) return 2 * align4(2 * size);
  if (type === "MAT3" && size < 4) return 3 * align4(3 * size);
  return size * count;
}

/** Extracts tightly packed element bytes for an accessor, resolving byteStride and sparse overrides. */
function readAccessorBytes(doc, accessorIndex) {
  const accessor = doc.json.accessors?.[accessorIndex];
  if (!accessor) throw new Error("Meshy returned an animation without keyframes");
  const elemBytes = elementByteSize(accessor.componentType, accessor.type);
  const count = accessor.count ?? 0;
  const out = new Uint8Array(count * elemBytes);
  if (accessor.bufferView !== undefined) {
    const bv = doc.json.bufferViews?.[accessor.bufferView];
    if (!bv) throw new Error("Invalid GLB: missing bufferView");
    const src = bufferBytes(doc, bv.buffer ?? 0);
    const base = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = bv.byteStride ?? elemBytes;
    if (stride === elemBytes) {
      const end = base + count * elemBytes;
      if (end > src.byteLength) throw new Error("Invalid GLB: accessor exceeds buffer bounds");
      out.set(src.subarray(base, end));
    } else {
      for (let i = 0; i < count; i++) {
        const at = base + i * stride;
        if (at + elemBytes > src.byteLength) throw new Error("Invalid GLB: accessor exceeds buffer bounds");
        out.set(src.subarray(at, at + elemBytes), i * elemBytes);
      }
    }
  }
  if (accessor.sparse) {
    const { count: sparseCount, indices, values } = accessor.sparse;
    const idxBv = doc.json.bufferViews?.[indices.bufferView];
    const valBv = doc.json.bufferViews?.[values.bufferView];
    if (!idxBv || !valBv) throw new Error("Invalid GLB: malformed sparse accessor");
    const idxSrc = bufferBytes(doc, idxBv.buffer ?? 0);
    const valSrc = bufferBytes(doc, valBv.buffer ?? 0);
    const idxBase = (idxBv.byteOffset ?? 0) + (indices.byteOffset ?? 0);
    const valBase = (valBv.byteOffset ?? 0) + (values.byteOffset ?? 0);
    const idxView = new DataView(idxSrc.buffer, idxSrc.byteOffset, idxSrc.byteLength);
    for (let i = 0; i < sparseCount; i++) {
      const targetIndex =
        indices.componentType === 5121
          ? idxView.getUint8(idxBase + i)
          : indices.componentType === 5123
            ? idxView.getUint16(idxBase + i * 2, true)
            : idxView.getUint32(idxBase + i * 4, true);
      if (targetIndex >= count) throw new Error("Invalid GLB: sparse index out of range");
      const valAt = valBase + i * elemBytes;
      out.set(valSrc.subarray(valAt, valAt + elemBytes), targetIndex * elemBytes);
    }
  }
  return out;
}

function readMat4Floats(doc, accessorIndex, index) {
  const bytes = readAccessorBytes(doc, accessorIndex);
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  const start = index * 16;
  return Array.from(floats.subarray(start, start + 16));
}

function trsMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return node.matrix;
  const t = node.translation ?? [0, 0, 0];
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ];
}

function mul4(a, b) {
  const out = Array.from({ length: 16 }, () => 0);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

function skeletonView(doc) {
  const nodes = doc.json.nodes ?? [];
  const parentOf = new Map();
  for (let i = 0; i < nodes.length; i++) {
    for (const child of nodes[i]?.children ?? []) parentOf.set(child, i);
  }
  const unique = new Map();
  const duplicates = new Set();
  for (let i = 0; i < nodes.length; i++) {
    const name = nodes[i]?.name;
    if (!name) continue;
    if (unique.has(name)) duplicates.add(name);
    unique.set(name, i);
  }
  for (const name of duplicates) unique.delete(name);

  const localCache = new Map();
  const worldCache = new Map();
  const local = (i) => {
    let m = localCache.get(i);
    if (!m) {
      m = trsMatrix(nodes[i] ?? {});
      localCache.set(i, m);
    }
    return m;
  };
  const world = (i, seen = new Set()) => {
    let m = worldCache.get(i);
    if (m) return m;
    if (seen.has(i)) throw new Error("Invalid GLB: cyclic node hierarchy");
    seen.add(i);
    const parent = parentOf.get(i);
    m = parent !== undefined ? mul4(world(parent, seen), local(i)) : local(i);
    worldCache.set(i, m);
    return m;
  };
  const parents = (i) => {
    const names = [];
    const seen = new Set([i]);
    for (let parent = parentOf.get(i); parent !== undefined; parent = parentOf.get(parent)) {
      if (seen.has(parent)) throw new Error("Invalid GLB: cyclic node hierarchy");
      seen.add(parent);
      names.push(nodes[parent]?.name ?? "");
    }
    return names;
  };
  const bindings = () =>
    (doc.json.skins ?? [])
      .map((skin) =>
        (skin.joints ?? [])
          .map((jointIndex, index) => ({
            name: nodes[jointIndex]?.name ?? "",
            matrix: skin.inverseBindMatrices !== undefined ? readMat4Floats(doc, skin.inverseBindMatrices, index) : IDENTITY,
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      )
      .sort((a, b) => JSON.stringify(a.map((j) => j.name)).localeCompare(JSON.stringify(b.map((j) => j.name))));
  return { nodes, unique, local, world, parents, bindings };
}

const matricesEqual = (a, b) =>
  a.length === b.length && a.every((v, i) => Number.isFinite(v) && Number.isFinite(b[i]) && Math.abs(v - b[i]) <= 1e-5);

function validateSkeleton(targetView, sourceDoc, sourceView) {
  const fail = () => {
    throw new Error("Animation results have incompatible skeletons");
  };
  const a = targetView.bindings();
  const b = sourceView.bindings();
  if (a.length !== b.length || a.some((skin, i) => skin.length !== b[i].length || skin.some((joint, j) => joint.name !== b[i][j].name || !matricesEqual(joint.matrix, b[i][j].matrix)))) {
    fail();
  }
  const match = (nodeIndex) => {
    const name = sourceView.nodes[nodeIndex]?.name ?? "";
    const targetIndex = targetView.unique.get(name);
    if (
      targetIndex === undefined ||
      sourceView.unique.get(name) !== nodeIndex ||
      JSON.stringify(sourceView.parents(nodeIndex)) !== JSON.stringify(targetView.parents(targetIndex)) ||
      !matricesEqual(sourceView.local(nodeIndex), targetView.local(targetIndex)) ||
      !matricesEqual(sourceView.world(nodeIndex), targetView.world(targetIndex))
    ) {
      fail();
    }
  };
  for (const skin of sourceDoc.json.skins ?? []) {
    for (const joint of skin.joints ?? []) match(joint);
  }
  for (const animation of sourceDoc.json.animations ?? []) {
    for (const channel of animation.channels ?? []) {
      const node = channel.target?.node;
      if (node === undefined) fail();
      match(node);
    }
  }
}

function uniqueName(name, taken) {
  let candidate = name;
  for (let suffix = 2; taken.has(candidate); suffix += 1) candidate = `${name}_${suffix}`;
  taken.add(candidate);
  return candidate;
}

/**
 * Folds the animation clips of several animated GLBs into the first one. Every file must share one skeleton, as
 * Meshy's animation results do when they come from the same rig task; channels are matched to bones by name.
 */
export function mergeAnimationClips(files) {
  const [first, ...rest] = files;
  if (!first) throw new Error("No animated models to merge");
  if (rest.length === 0) return Buffer.isBuffer(first) ? first : Buffer.from(first);

  const target = readGlb(first);
  const targetView = skeletonView(target);
  target.json.buffers ??= [];
  if (target.json.buffers.length === 0) target.json.buffers.push({ byteLength: 0 });
  if (target.json.buffers[0].uri) throw new Error("Invalid GLB: target buffer 0 must be embedded binary");
  target.json.bufferViews ??= [];
  target.json.accessors ??= [];
  target.json.animations ??= [];

  const initialBinLen = align4(target.bin.byteLength);
  const binParts = [];
  if (target.bin.byteLength > 0) {
    binParts.push(target.bin);
    if (initialBinLen > target.bin.byteLength) binParts.push(new Uint8Array(initialBinLen - target.bin.byteLength));
  }
  let binLength = initialBinLen;
  const clipNames = new Set(target.json.animations.map((animation) => animation.name ?? ""));

  for (const file of rest) {
    const source = readGlb(file);
    const sourceView = skeletonView(source);
    validateSkeleton(targetView, source, sourceView);
    for (const animation of source.json.animations ?? []) {
      // Samplers usually share one keyframe-time accessor; copying it once keeps the file from growing per channel.
      const copied = new Map();
      const copyAccessor = (srcIndex) => {
        if (srcIndex === undefined) throw new Error("Meshy returned an animation without keyframes");
        const existing = copied.get(srcIndex);
        if (existing !== undefined) return existing;
        const acc = source.json.accessors?.[srcIndex];
        if (!acc) throw new Error("Meshy returned an animation without keyframes");
        const data = readAccessorBytes(source, srcIndex);
        const padded = align4(data.byteLength);
        const byteOffset = binLength;
        binParts.push(data);
        if (padded > data.byteLength) binParts.push(new Uint8Array(padded - data.byteLength));
        binLength += padded;

        const bufferViewIndex = target.json.bufferViews.length;
        target.json.bufferViews.push({ buffer: 0, byteOffset, byteLength: data.byteLength });
        const accessorIndex = target.json.accessors.length;
        target.json.accessors.push({
          bufferView: bufferViewIndex,
          componentType: acc.componentType,
          count: acc.count,
          type: acc.type,
          ...(acc.normalized ? { normalized: true } : {}),
          ...(acc.min ? { min: acc.min } : {}),
          ...(acc.max ? { max: acc.max } : {}),
        });
        copied.set(srcIndex, accessorIndex);
        return accessorIndex;
      };

      const samplers = [];
      const samplerMap = new Map();
      const channels = [];
      for (const channel of animation.channels ?? []) {
        const srcSampler = animation.samplers?.[channel.sampler];
        const boneName = sourceView.nodes[channel.target?.node]?.name ?? "";
        const targetNode = targetView.unique.get(boneName);
        const targetPath = channel.target?.path;
        if (!srcSampler || targetNode === undefined || !targetPath) {
          throw new Error("Meshy returned animations for different skeletons");
        }
        let samplerIndex = samplerMap.get(channel.sampler);
        if (samplerIndex === undefined) {
          samplerIndex = samplers.length;
          samplers.push({
            input: copyAccessor(srcSampler.input),
            output: copyAccessor(srcSampler.output),
            ...(srcSampler.interpolation ? { interpolation: srcSampler.interpolation } : {}),
          });
          samplerMap.set(channel.sampler, samplerIndex);
        }
        channels.push({ sampler: samplerIndex, target: { node: targetNode, path: targetPath } });
      }
      target.json.animations.push({
        name: uniqueName(animation.name ?? "", clipNames),
        samplers,
        channels,
      });
    }
  }

  target.json.buffers[0].byteLength = binLength;
  return writeGlb(target.json, binParts, binLength);
}
