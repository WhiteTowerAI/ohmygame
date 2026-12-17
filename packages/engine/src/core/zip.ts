// Unpacks a zip into a folder: stored and deflated files only, each checked against its CRC. Names that would land
// outside the folder (absolute, `..`), links and zip64 are refused rather than guessed at; limits on the number of
// files and their unpacked size stop a small archive from filling the disk. Windows' own zips are read as Windows
// wrote them: backslashes between folders, and names in the system's code page rather than UTF-8.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { nameProblem } from "./relative.ts";

export interface UnzipLimits {
  maxFiles: number;
  maxBytes: number;
}

export async function unzip(archive: Buffer, folder: string, limits: UnzipLimits): Promise<string[]> {
  const fail = (reason: string) => new Error(`The archive can't be unpacked: ${reason}.`);
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > archive.length) throw fail("no directory");
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff) throw fail("zip64 isn't supported");
  if (count > limits.maxFiles) throw fail(`more than ${limits.maxFiles} files`);
  const written: string[] = [];
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (archive.readUInt32LE(offset) !== 0x02014b50) throw fail("a damaged directory");
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const packed = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const unixMode = archive.readUInt32LE(offset + 38) >>> 16;
    const local = archive.readUInt32LE(offset + 42);
    const utf8 = (archive.readUInt16LE(offset + 8) & 0x0800) !== 0;
    const name = nameOf(archive.subarray(offset + 46, offset + 46 + nameLength), utf8)?.replaceAll("\\", "/");
    if (name === undefined) throw fail("its file names aren't in UTF-8 or this computer's language; zip it again with 7-Zip, or unzip it and add the folder");
    offset += 46 + nameLength + extraLength + commentLength;

    if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) throw fail(`an unsafe name, ${JSON.stringify(name)}`);
    // Windows can't hold every name another system can (aux.js, a name ending in a dot, ab:c.txt as a stream of ab).
    if (process.platform === "win32" && name.split("/").some((part) => part && nameProblem(part))) throw fail(`${JSON.stringify(name)}, a name Windows can't hold`);
    if ((unixMode & 0o170000) === 0o120000) throw fail(`a link, ${name}`);
    if (name.endsWith("/")) {
      await mkdir(path.join(folder, name), { recursive: true });
      continue;
    }
    total += size;
    if (total > limits.maxBytes) throw fail(`more than ${Math.round(limits.maxBytes / 1_048_576)} MB unpacked`);
    if (archive.readUInt32LE(local) !== 0x04034b50) throw fail(`a damaged file, ${name}`);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const raw = archive.subarray(start, start + packed);
    let bytes: Buffer;
    if (method === 0) bytes = raw;
    else if (method === 8) bytes = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
    else throw fail(`${name} is packed in a way this can't read (${method})`);
    if (bytes.length !== size || crc32(bytes) !== crc) throw fail(`${name} doesn't match its checksum`);
    const target = path.join(folder, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" }).catch((cause: NodeJS.ErrnoException) => {
      throw cause.code === "EEXIST" ? fail(`${name} twice, or two names that differ only in case, which this computer's disk can't tell apart`) : cause;
    });
    written.push(name);
  }
  return written;
}

/**
 * A file name as written: UTF-8 when the archive says so or the bytes are; otherwise, as Windows' Explorer writes
 * them, in the code page of the system's language (only the East Asian ones, which a browser's decoders have). The
 * POSIX locale variables come first, as they do for the rest of a POSIX system.
 */
function nameOf(bytes: Buffer, utf8: boolean): string | undefined {
  if (utf8) return bytes.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const locale = (process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase().replace("_", "-");
    const encoding = /^zh-(tw|hk|mo|hant)/.test(locale) ? "big5" : locale.startsWith("zh") ? "gbk" : locale.startsWith("ja") ? "shift_jis" : locale.startsWith("ko") ? "euc-kr" : undefined;
    try {
      return encoding ? new TextDecoder(encoding, { fatal: true }).decode(bytes) : undefined;
    } catch {
      return undefined;
    }
  }
}
