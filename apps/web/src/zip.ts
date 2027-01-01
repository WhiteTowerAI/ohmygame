// A game folder dropped or picked in the page, packed as a ZIP for PUT /v1/uploads: the engine starts a project
// from a ZIP (`omg new --from`), and a browser has no path to give it. Files are stored as they are (a ZIP's
// "stored" method), so packing costs a read of each file for its checksum and nothing more. What never travels
// (dependencies, version control, Finder's files) is skipped while walking (pick.ts), so a node_modules isn't even read.
// No DOM types here: the engine's tests pack with it.

export interface PickedFile {
  /** Inside the folder, with forward slashes. */
  path: string;
  file: File;
}

/** Never packed: dependencies, version control, the file browser's own files (matched case-insensitively). */
const SKIP = new Set(["node_modules", ".git", ".ds_store", "__macosx", "thumbs.db"]);
/** Matches the engine's MAX_FILES cap (`packages/engine/src/project/archive.ts`). */
export const MAX_FILES = 0xfffe;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** Whether `name` is OS/VCS clutter, `node_modules`, or a secret-bearing `.env` file (keeping `.env.example`/`.sample`/`.template`). */
export function isSkippedName(name: string): boolean {
  const lower = name.toLowerCase();
  if (SKIP.has(lower) || name.startsWith("._")) return true;
  return lower === ".env" || (lower.startsWith(".env.") && !/\.(example|sample|template)$/i.test(lower));
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A ZIP of the files, stored without compression; `progress` hears each file packed. */
export async function zipFiles(files: PickedFile[], progress: (done: number) => void = () => {}): Promise<Blob> {
  if (files.length > MAX_FILES) throw new Error("tooMany");
  if (files.reduce((total, picked) => total + picked.file.size, 0) > MAX_BYTES) throw new Error("tooLarge");
  const encoder = new TextEncoder();
  const parts: (ArrayBuffer | Uint8Array<ArrayBuffer> | Blob)[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  for (const [index, picked] of files.entries()) {
    const name = encoder.encode(picked.path);
    const crc = crc32(new Uint8Array(await picked.file.arrayBuffer()));
    const size = picked.file.size;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 names
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    parts.push(local.buffer, name, picked.file);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, size, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + size;
    progress(index + 1);
  }
  const directorySize = central.reduce((total, part) => total + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}
