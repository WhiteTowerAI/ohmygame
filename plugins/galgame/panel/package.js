// Reads files out of a .livliv package (a ZIP): model.json, for what the
// player doesn't report (soft parts & default tuning), the avatar, and ZIP sprite extraction.

async function inflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function findEocd(buf, view) {
  const min = Math.max(0, buf.length - 65557);
  for (let end = buf.length - 22; end >= min; end--) {
    if (view.getUint32(end, true) === 0x06054b50) return end;
  }
  return -1;
}

/** One file's bytes out of a .livliv package (a ZIP), or undefined. */
export async function readEntry(blob, wanted) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const end = findEocd(buf, view);
  if (end < 0) return undefined;
  const count = view.getUint16(end + 10, true);
  let p = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    if (name === wanted) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = buf.subarray(start, start + size);
      return method === 8 ? inflate(data) : data;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return undefined;
}

const MIME_BY_EXT = {
  png: "image/png",
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  livliv: "application/octet-stream",
};

/** Extracts matching non-hidden files from a ZIP archive as browser File objects. */
export async function extractZipFiles(blob, predicate) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const end = findEocd(buf, view);
  if (end < 0) return [];
  const count = view.getUint16(end + 10, true);
  let p = view.getUint32(end + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const fullName = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!fullName || fullName.endsWith("/") || fullName.startsWith("__MACOSX/")) continue;
    const baseName = fullName.split("/").pop() || "";
    if (!baseName || baseName.startsWith(".")) continue;
    if (predicate && !predicate(baseName, fullName)) continue;
    if (method !== 0 && method !== 8) continue;
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + size);
    const bytes = method === 8 ? await inflate(raw) : raw;
    const ext = (baseName.match(/\.([a-z0-9]+)$/i)?.[1] || "").toLowerCase();
    out.push(new File([bytes], baseName, { type: MIME_BY_EXT[ext] || "application/octet-stream" }));
  }
  return out;
}

export async function readModelJson(blob) {
  const bytes = await readEntry(blob, "model.json");
  return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
}

/** The package's small portrait, as an object URL, or undefined. */
export async function readAvatar(blob) {
  const bytes = (await readEntry(blob, "avatar.webp")) ?? (await readEntry(blob, "cover.webp"));
  return bytes ? URL.createObjectURL(new Blob([bytes], { type: "image/webp" })) : undefined;
}

const TUNING_KEY_MAP = {
  breath: "breath",
  blink: "blink",
  hair: "hair",
  turn: "turn",
  nod: "nod",
  gaze: "gaze",
  expr: "expr",
  mouth: "mouth",
  parts: "parts",
  eyeShine: "eyeShine",
  eye_shine: "eyeShine",
  shading: "shading",
  bangsShadow: "bangsShadow",
  bangs_shadow: "bangsShadow",
  relief: "relief",
  hairWave: "hairWave",
  hair_wave: "hairWave",
  fullBodyWave: "fullBodyWave",
  full_body_wave: "fullBodyWave",
  lashBounce: "lashBounce",
  lash_bounce: "lashBounce",
  talkCoupling: "talkCoupling",
  talk_coupling: "talkCoupling",
  eyeJelly: "eyeJelly",
  eye_jelly: "eyeJelly",
};

function parseModelDefaultTuning(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const mapped = TUNING_KEY_MAP[k];
    const num = Number(v);
    if (mapped && Number.isFinite(num)) out[mapped] = num;
  }
  return out;
}

/** What the panel shows about a model beyond the player's ModelInfo: soft parts, default tuning & v4.1/v4.3 layer capabilities. */
export function describeModel(model) {
  const layers = Array.isArray(model?.layers) ? model.layers : [];
  const hasEyeSkin = layers.some((l) => /^eye_[LR]_skin$/i.test(l?.id ?? ""));
  const hasHoleLayer = layers.some((l) => l?.role === "hole");
  const legacyFaceCutout = hasEyeSkin && !hasHoleLayer;
  const hasEyeShine = layers.some((l) => /^shine_[LR]$/i.test(l?.role ?? ""));
  return {
    parts: [...new Set((model?.rig?.parts ?? []).map((part) => part.kind).filter(Boolean))],
    legacyFaceCutout,
    hasEyeShine,
    defaultTuning: parseModelDefaultTuning(model?.tuning),
  };
}
