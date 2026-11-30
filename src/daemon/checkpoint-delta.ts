/**
 * Byte deltas between two versions of the same content, as the checkpoint
 * store keeps the older version of a changed file: as what turns the newer
 * one back into it. A delta is a list of copies from the base and of bytes
 * to insert, found the way rsync and git find them: the base is indexed in
 * blocks by a rolling hash, which the target is then scanned with.
 *
 * Format: varint(base length) varint(target length), then instructions:
 * `0` varint(length) bytes — insert the bytes;
 * `1` varint(offset) varint(length) — copy that range of the base.
 */

const BLOCK = 16;
// The multiplier of the rolling hash, and its power for the byte that leaves the window.
const PRIME = 0x01000193;
const LEAVING = power(PRIME, BLOCK - 1);
// A copy shorter than this costs as much as inserting its bytes.
const MIN_COPY = BLOCK;
// How many places of one hash the index keeps: enough for repeated text, without letting one hash grow without end.
const MAX_CANDIDATES = 8;
// A match shorter than this may be a line that repeats elsewhere: a longer one beginning a little further on is preferred.
const LAZY_LENGTH = 256;

// How many bytes the encoder looks at between the turns it gives the event loop.
const TURN_WORK = 1 << 18;
const MAX_INDEX_BLOCKS = 1 << 17;
export const DELTA_MAX_BYTES = 32 * 1024 * 1024;

const INSERT = 0;
const COPY = 1;

export class DeltaError extends Error {}

/** The delta that turns `base` into `target`. */
export function encodeDelta(base: Uint8Array, target: Uint8Array): Buffer {
  const steps = encoding(base, target);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * The same delta as `encodeDelta`, worked out in parts with turns of the
 * event loop between them: a large file, or one whose lines moved about,
 * can take seconds to encode, which the daemon's requests must not wait on.
 */
export function encodeDeltaInTurns(base: Uint8Array, target: Uint8Array): Promise<Buffer>;
export function encodeDeltaInTurns(base: Uint8Array, target: Uint8Array, budgetMs: number): Promise<Buffer | undefined>;
export async function encodeDeltaInTurns(
  base: Uint8Array,
  target: Uint8Array,
  budgetMs = Infinity,
): Promise<Buffer | undefined> {
  const deadline = performance.now() + budgetMs;
  const steps = encoding(base, target);
  while (performance.now() < deadline) {
    const step = steps.next();
    if (step.done) return step.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return undefined;
}

/** Encodes the delta, pausing after each `TURN_WORK` bytes looked at. */
function* encoding(base: Uint8Array, target: Uint8Array): Generator<void, Buffer> {
  const out = new Writer(Math.min(target.length + 32, 1 << 20));
  out.varint(base.length);
  out.varint(target.length);
  const work = { bytes: 0 };
  const index = new Map<number, number[]>();
  const stride = BLOCK * Math.max(1, Math.ceil(base.length / (BLOCK * MAX_INDEX_BLOCKS)));
  for (let offset = 0; offset + BLOCK <= base.length; offset += stride) {
    indexBlock(index, base, offset, offset / stride);
    work.bytes += BLOCK;
    if (work.bytes >= TURN_WORK) {
      work.bytes = 0;
      yield;
    }
  }
  let pending = 0; // Where the bytes not yet written as an insert begin.
  let position = 0;
  // Where in the base the last copy ended: after an insert, the target most often goes on from there.
  let continuation = 0;
  const find = (at: number, hash: number) =>
    longestMatch(index.get(hash), continuation, base, target, at, pending, work);
  let hash = target.length >= BLOCK ? hashAt(target, 0) : 0;
  while (position + BLOCK <= target.length) {
    work.bytes += 1;
    if (work.bytes >= TURN_WORK) {
      work.bytes = 0;
      yield;
    }
    let match = yield* find(position, hash);
    if (match && match.length < LAZY_LENGTH) {
      let ahead = hash;
      for (let step = 1; step <= BLOCK && position + step + BLOCK <= target.length; step += 1) {
        ahead = roll(ahead, target[position + step - 1]!, target[position + step - 1 + BLOCK]!);
        const other = yield* find(position + step, ahead);
        if (other && other.target + other.length > match.target + match.length) match = other;
      }
    }
    if (match && match.length >= MIN_COPY) {
      if (match.target > pending) out.insert(target, pending, match.target);
      out.copy(match.base, match.length);
      position = match.target + match.length;
      pending = position;
      continuation = match.base + match.length;
      if (position + BLOCK <= target.length) hash = hashAt(target, position);
      continue;
    }
    if (position + BLOCK < target.length)
      hash = roll(hash, target[position]!, target[position + BLOCK]!);
    position += 1;
  }
  if (pending < target.length) out.insert(target, pending, target.length);
  return out.done();
}

/** The target that `delta` makes of `base`. Throws `DeltaError` when the delta does not fit the base, or is not whole. */
export function applyDelta(base: Uint8Array, delta: Uint8Array, expectedSize?: number): Buffer {
  const reader = new Reader(delta);
  if (reader.varint() !== base.length) throw new DeltaError("The delta is not for this base");
  const length = reader.varint();
  if (length > DELTA_MAX_BYTES || (expectedSize !== undefined && length !== expectedSize))
    throw new DeltaError("The delta has an invalid target size");
  const target = Buffer.allocUnsafe(length);
  let written = 0;
  while (!reader.done()) {
    const kind = reader.byte();
    if (kind === INSERT) {
      const size = reader.varint();
      if (written + size > length) throw new DeltaError("The delta writes past its target");
      written += reader.bytes(size).copy(target, written);
    } else if (kind === COPY) {
      const offset = reader.varint();
      const size = reader.varint();
      if (offset + size > base.length || written + size > length)
        throw new DeltaError("The delta copies past its base or target");
      target.set(base.subarray(offset, offset + size), written);
      written += size;
    } else throw new DeltaError("The delta has an unknown instruction");
  }
  if (written !== length) throw new DeltaError("The delta ends before its target");
  return target;
}

function indexBlock(index: Map<number, number[]>, base: Uint8Array, offset: number, block: number): void {
  const hash = hashAt(base, offset);
  const places = index.get(hash);
  if (!places) index.set(hash, [offset]);
  else if (places.length < MAX_CANDIDATES) places.push(offset);
  // Later places replace the earliest, so that the newest repetitions are found.
  else places[block % MAX_CANDIDATES] = offset;
}

/**
 * The longest stretch at `position` that the base shares at one of the
 * candidates, or where the last copy ended, grown back into bytes not yet
 * written.
 */
function* longestMatch(
  candidates: number[] | undefined,
  continuation: number,
  base: Uint8Array,
  target: Uint8Array,
  position: number,
  pending: number,
  work: { bytes: number },
): Generator<void, { base: number; target: number; length: number } | undefined> {
  let best: { base: number; target: number; length: number } | undefined;
  const places =
    continuation < base.length && base[continuation] === target[position]
      ? [continuation, ...(candidates ?? [])]
      : candidates;
  if (!places) return undefined;
  for (const candidate of places) {
    let forward = 0;
    while (
      candidate + forward < base.length &&
      position + forward < target.length &&
      base[candidate + forward] === target[position + forward]
    ) {
      forward += 1;
      if (++work.bytes >= TURN_WORK) {
        work.bytes = 0;
        yield;
      }
    }
    if (forward < BLOCK) continue;
    let back = 0;
    while (
      candidate - back > 0 &&
      position - back > pending &&
      base[candidate - back - 1] === target[position - back - 1]
    ) {
      back += 1;
      if (++work.bytes >= TURN_WORK) {
        work.bytes = 0;
        yield;
      }
    }
    const length = forward + back;
    if (!best || length > best.length)
      best = { base: candidate - back, target: position - back, length };
  }
  return best;
}

function hashAt(bytes: Uint8Array, offset: number): number {
  let hash = 0;
  for (let index = offset; index < offset + BLOCK; index += 1)
    hash = (Math.imul(hash, PRIME) + bytes[index]!) >>> 0;
  return hash;
}

function roll(hash: number, leaving: number, entering: number): number {
  const without = (hash - Math.imul(leaving, LEAVING)) >>> 0;
  return (Math.imul(without, PRIME) + entering) >>> 0;
}

function power(value: number, exponent: number): number {
  let result = 1;
  for (let index = 0; index < exponent; index += 1) result = Math.imul(result, value) >>> 0;
  return result;
}

class Writer {
  #buffer: Buffer;
  #length = 0;

  constructor(capacity: number) {
    this.#buffer = Buffer.allocUnsafe(Math.max(capacity, 64));
  }

  varint(value: number): void {
    this.#reserve(10);
    let rest = value;
    while (rest >= 0x80) {
      this.#buffer[this.#length++] = (rest % 0x80) | 0x80;
      rest = Math.floor(rest / 0x80);
    }
    this.#buffer[this.#length++] = rest;
  }

  insert(source: Uint8Array, start: number, end: number): void {
    this.#reserve(1);
    this.#buffer[this.#length++] = INSERT;
    this.varint(end - start);
    this.#reserve(end - start);
    this.#buffer.set(source.subarray(start, end), this.#length);
    this.#length += end - start;
  }

  copy(offset: number, length: number): void {
    this.#reserve(1);
    this.#buffer[this.#length++] = COPY;
    this.varint(offset);
    this.varint(length);
  }

  done(): Buffer {
    return Buffer.from(this.#buffer.subarray(0, this.#length));
  }

  #reserve(bytes: number): void {
    if (this.#length + bytes <= this.#buffer.length) return;
    const grown = Buffer.allocUnsafe(Math.max(this.#buffer.length * 2, this.#length + bytes));
    this.#buffer.copy(grown, 0, 0, this.#length);
    this.#buffer = grown;
  }
}

class Reader {
  #offset = 0;

  constructor(readonly bytes_: Uint8Array) {}

  done(): boolean {
    return this.#offset >= this.bytes_.length;
  }

  byte(): number {
    if (this.#offset >= this.bytes_.length) throw new DeltaError("The delta ends early");
    return this.bytes_[this.#offset++]!;
  }

  varint(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      const byte = this.byte();
      value += (byte & 0x7f) * scale;
      if (!Number.isSafeInteger(value)) throw new DeltaError("The delta has a number out of range");
      if (byte < 0x80) return value;
      scale *= 0x80;
    }
  }

  bytes(length: number): Buffer {
    if (this.#offset + length > this.bytes_.length) throw new DeltaError("The delta ends early");
    const slice = Buffer.from(this.bytes_.buffer, this.bytes_.byteOffset + this.#offset, length);
    this.#offset += length;
    return slice;
  }
}
