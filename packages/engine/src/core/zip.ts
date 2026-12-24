// Unpacks a zip into a folder: stored and deflated files only, each checked against its CRC. Names that would land
// outside the folder (absolute, `..`), links and zip64 are refused rather than guessed at; limits on the number of
// files and their unpacked size stop a small archive from filling the disk. Windows' own zips are read as Windows
// wrote them: backslashes between folders, and names in the system's code page rather than UTF-8.
import { createWriteStream } from "node:fs";
import { type FileHandle, mkdir, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, createInflateRaw, inflateRaw } from "node:zlib";
import { EngineError } from "./errors.ts";
import { nameProblem } from "./relative.ts";

const inflateRawAsync = promisify(inflateRaw);
const MAX_EOCD_BYTES = 22 + 0xffff;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;

export interface UnzipLimits {
  maxFiles: number;
  maxBytes: number;
}

type ZipEntry =
  | { name: string; directory: true }
  | { name: string; directory: false; method: 0 | 8; crc: number; packed: number; size: number; local: number };

const fail = (reason: string) => new Error(`The archive can't be unpacked: ${reason}.`);
const duplicateError = (name: string) => fail(`${name} twice, or two names that differ only in case, which this computer's disk can't tell apart`);

function parseEocd(tail: Buffer, tailStart: number, limits: UnzipLimits): { count: number; cdOffset: number; cdSize: number } {
  let end = -1;
  for (let pos = tail.length - 22; pos >= 0; pos--) {
    if (tail.readUInt32LE(pos) === 0x06054b50 && pos + 22 + tail.readUInt16LE(pos + 20) === tail.length) {
      end = pos;
      break;
    }
  }
  if (end < 0) throw fail("no directory");
  const disk = tail.readUInt16LE(end + 4);
  const cdDisk = tail.readUInt16LE(end + 6);
  const diskCount = tail.readUInt16LE(end + 8);
  const count = tail.readUInt16LE(end + 10);
  const cdSize = tail.readUInt32LE(end + 12);
  const cdOffset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || diskCount === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff || disk === 0xffff || cdDisk === 0xffff)
    throw fail("zip64 isn't supported");
  if (disk !== 0 || cdDisk !== 0 || diskCount !== count) throw fail("multi-disk archives aren't supported");
  if (count > limits.maxFiles) throw fail(`more than ${limits.maxFiles} files`);
  const eocdPos = tailStart + end;
  if (cdOffset + cdSize > eocdPos || cdSize > MAX_CENTRAL_DIR_BYTES) throw fail("a damaged directory");
  return { count, cdOffset, cdSize };
}

function parseCentralDirectory(cd: Buffer, count: number, limits: UnzipLimits, fileSize: number): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let offset = 0;
  let total = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) throw fail("a damaged directory");
    const flags = cd.readUInt16LE(offset + 8);
    const method = cd.readUInt16LE(offset + 10);
    const crc = cd.readUInt32LE(offset + 16);
    const packed = cd.readUInt32LE(offset + 20);
    const size = cd.readUInt32LE(offset + 24);
    const nameLength = cd.readUInt16LE(offset + 28);
    const extraLength = cd.readUInt16LE(offset + 30);
    const commentLength = cd.readUInt16LE(offset + 32);
    const unixMode = cd.readUInt32LE(offset + 38) >>> 16;
    const local = cd.readUInt32LE(offset + 42);
    if (packed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) throw fail("zip64 isn't supported");
    if (offset + 46 + nameLength + extraLength + commentLength > cd.length) throw fail("a damaged directory");
    const utf8 = (flags & 0x0800) !== 0;
    const name = nameOf(cd.subarray(offset + 46, offset + 46 + nameLength), utf8)?.replaceAll("\\", "/");
    if (name === undefined) throw fail("its file names aren't in UTF-8 or this computer's language; zip it again with 7-Zip, or unzip it and add the folder");
    offset += 46 + nameLength + extraLength + commentLength;

    if (!name || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.includes("\0") || name.split("/").includes(".."))
      throw fail(`an unsafe name, ${JSON.stringify(name)}`);
    // Windows can't hold every name another system can (aux.js, a name ending in a dot, ab:c.txt as a stream of ab).
    if (process.platform === "win32" && name.split("/").some((part) => part && nameProblem(part)))
      throw fail(`${JSON.stringify(name)}, a name Windows can't hold`);
    if ((unixMode & 0o170000) === 0o120000) throw fail(`a link, ${name}`);
    if (name.endsWith("/")) {
      entries.push({ name, directory: true });
      continue;
    }
    total += size;
    if (total > limits.maxBytes) throw fail(`more than ${Math.round(limits.maxBytes / 1_048_576)} MB unpacked`);
    if (method !== 0 && method !== 8) throw fail(`${name} is packed in a way this can't read (${method})`);
    if (local + 30 > fileSize) throw fail(`a damaged file, ${name}`);
    entries.push({ name, directory: false, method, crc, packed, size, local });
  }
  return entries;
}

function localDataStart(header: Buffer, entry: Extract<ZipEntry, { directory: false }>, fileSize: number): number {
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw fail(`a damaged file, ${entry.name}`);
  const start = entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  if (start + entry.packed > fileSize) throw fail(`a damaged file, ${entry.name}`);
  return start;
}

function mapInflateError(cause: unknown, name: string): Error {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ERR_BUFFER_TOO_LARGE") return fail(`${name} doesn't match its checksum`);
  if (typeof code === "string" && code.startsWith("Z_")) return fail(`a damaged file, ${name}`);
  return cause instanceof Error ? cause : new Error(String(cause));
}

async function readExact(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead === 0) throw fail("a damaged archive");
    offset += bytesRead;
  }
  return buffer;
}

async function* readRange(handle: FileHandle, start: number, length: number): AsyncGenerator<Buffer> {
  let remaining = length;
  let position = start;
  while (remaining > 0) {
    const size = Math.min(remaining, CHUNK_BYTES);
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, position);
    if (bytesRead === 0) throw fail("a damaged archive");
    position += bytesRead;
    remaining -= bytesRead;
    yield bytesRead === size ? buffer : buffer.subarray(0, bytesRead);
  }
}

/** Unpacks an in-memory ZIP buffer into `folder` asynchronously without blocking the event loop. */
export async function unzip(archive: Buffer, folder: string, limits: UnzipLimits): Promise<string[]> {
  const tailStart = Math.max(0, archive.length - MAX_EOCD_BYTES);
  const { count, cdOffset, cdSize } = parseEocd(archive.subarray(tailStart), tailStart, limits);
  const entries = parseCentralDirectory(archive.subarray(cdOffset, cdOffset + cdSize), count, limits, archive.length);
  const written: string[] = [];
  let totalWritten = 0;
  for (const entry of entries) {
    if (entry.directory) {
      await mkdir(path.join(folder, entry.name), { recursive: true });
      continue;
    }
    const start = localDataStart(archive.subarray(entry.local, entry.local + 30), entry, archive.length);
    const raw = archive.subarray(start, start + entry.packed);
    let bytes: Buffer;
    if (entry.method === 0) bytes = raw;
    else {
      try {
        bytes = await inflateRawAsync(raw, { maxOutputLength: Math.max(entry.size, 1) });
      } catch (cause) {
        throw mapInflateError(cause, entry.name);
      }
    }
    totalWritten += bytes.length;
    if (totalWritten > limits.maxBytes) throw fail(`more than ${Math.round(limits.maxBytes / 1_048_576)} MB unpacked`);
    if (bytes.length !== entry.size || (crc32(bytes) >>> 0) !== entry.crc) throw fail(`${entry.name} doesn't match its checksum`);
    const target = path.join(folder, entry.name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" }).catch((cause: NodeJS.ErrnoException) => {
      throw cause.code === "EEXIST" ? duplicateError(entry.name) : cause;
    });
    written.push(entry.name);
  }
  return written;
}

/** Unpacks a ZIP file on disk into `folder` by streaming entries without buffering the archive in RAM. */
export async function unzipFile(archivePath: string, folder: string, limits: UnzipLimits, signal?: AbortSignal): Promise<string[]> {
  if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
  const handle = await open(archivePath, "r");
  try {
    const { size: fileSize } = await handle.stat();
    const tailSize = Math.min(fileSize, MAX_EOCD_BYTES);
    const tailStart = fileSize - tailSize;
    const tail = tailSize ? await readExact(handle, tailSize, tailStart) : Buffer.alloc(0);
    const { count, cdOffset, cdSize } = parseEocd(tail, tailStart, limits);
    const cd = cdSize ? await readExact(handle, cdSize, cdOffset) : Buffer.alloc(0);
    const entries = parseCentralDirectory(cd, count, limits, fileSize);
    const written: string[] = [];
    let totalWritten = 0;

    for (const entry of entries) {
      if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
      if (entry.directory) {
        await mkdir(path.join(folder, entry.name), { recursive: true });
        continue;
      }
      const localHeader = await readExact(handle, 30, entry.local);
      const start = localDataStart(localHeader, entry, fileSize);
      const target = path.join(folder, entry.name);
      await mkdir(path.dirname(target), { recursive: true });

      let unpacked = 0;
      let actualCrc = 0;
      const source = Readable.from(readRange(handle, start, entry.packed), { objectMode: false });
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          unpacked += chunk.length;
          if (totalWritten + unpacked > limits.maxBytes) return done(fail(`more than ${Math.round(limits.maxBytes / 1_048_576)} MB unpacked`));
          if (unpacked > entry.size) return done(fail(`${entry.name} doesn't match its checksum`));
          actualCrc = crc32(chunk, actualCrc);
          done(null, chunk);
        },
        flush(done) {
          if (unpacked !== entry.size || (actualCrc >>> 0) !== entry.crc) return done(fail(`${entry.name} doesn't match its checksum`));
          done();
        },
      });
      const out = createWriteStream(target, { flags: "wx" });
      try {
        await (entry.method === 8
          ? pipeline(source, createInflateRaw({ maxOutputLength: Math.max(entry.size, 1) }), verify, out, ...(signal ? [{ signal }] : []))
          : pipeline(source, verify, out, ...(signal ? [{ signal }] : [])));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "EEXIST") throw duplicateError(entry.name);
        await rm(target, { force: true }).catch(() => {});
        if (signal?.aborted) throw new EngineError("cancelled", "Cancelled.");
        throw mapInflateError(cause, entry.name);
      }
      totalWritten += unpacked;
      written.push(entry.name);
    }
    return written;
  } finally {
    await handle.close();
  }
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
