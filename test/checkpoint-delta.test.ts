import { describe, expect, it } from "vitest";
import { applyDelta, DeltaError, encodeDelta } from "../src/daemon/checkpoint-delta.js";

/** A random generator with a seed, so that a failure can be run again as it was. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function text(lines: number, next: () => number): Buffer {
  return Buffer.from(
    Array.from({ length: lines }, (_, index) => `const value${index} = compute(${Math.floor(next() * 1000)});\n`).join(""),
  );
}

function roundTrip(base: Buffer, target: Buffer): Buffer {
  const delta = encodeDelta(base, target);
  expect(applyDelta(base, delta).equals(target)).toBe(true);
  return delta;
}

describe("checkpoint deltas", () => {
  it.each([
    ["the same content", "a level of the game\n".repeat(50), "a level of the game\n".repeat(50)],
    ["no base", "", "a new file\n".repeat(20)],
    ["no target", "an old file\n".repeat(20), ""],
    ["both empty", "", ""],
    ["content shorter than a block", "short", "shorter"],
    ["a line added at the start", "line\n".repeat(100), `first\n${"line\n".repeat(100)}`],
    ["a line added at the end", "line\n".repeat(100), `${"line\n".repeat(100)}last\n`],
    ["a line taken out of the middle", "a\nb\nc\n".repeat(60), "a\nb\nc\n".repeat(30) + "a\nc\n" + "a\nb\nc\n".repeat(29)],
  ])("turns one version into the other: %s", (_, base, target) => {
    roundTrip(Buffer.from(base), Buffer.from(target));
  });

  it("keeps a small change to a large file small", () => {
    const next = random(1);
    const base = text(20_000, next);
    const middle = Math.floor(base.length / 2);
    const target = Buffer.concat([base.subarray(0, middle), Buffer.from("// one changed line\n"), base.subarray(middle)]);
    expect(roundTrip(base, target).length).toBeLessThan(100);
    // The other way round, as the store keeps an older version, as well.
    expect(roundTrip(target, base).length).toBeLessThan(100);
  });

  it("turns any version into any other, whatever was changed", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const next = random(seed);
      const base = next() < 0.5 ? text(1 + Math.floor(next() * 400), next) : Buffer.from(Array.from({ length: Math.floor(next() * 5000) }, () => Math.floor(next() * 256)));
      let target = Buffer.from(base);
      for (let edit = 0; edit < 1 + Math.floor(next() * 8); edit += 1) {
        const at = Math.floor(next() * (target.length + 1));
        const kind = next();
        if (kind < 0.4) target = Buffer.concat([target.subarray(0, at), Buffer.from(`edit ${seed} ${edit}`), target.subarray(at)]);
        else if (kind < 0.7) target = Buffer.concat([target.subarray(0, at), target.subarray(Math.min(target.length, at + Math.floor(next() * 200)))]);
        else {
          // A stretch moved elsewhere.
          const end = Math.min(target.length, at + Math.floor(next() * 300));
          const piece = target.subarray(at, end);
          const rest = Buffer.concat([target.subarray(0, at), target.subarray(end)]);
          const to = Math.floor(next() * (rest.length + 1));
          target = Buffer.concat([rest.subarray(0, to), piece, rest.subarray(to)]);
        }
      }
      roundTrip(base, target);
    }
  });

  it("finds content that repeats, and content that moved", () => {
    const block = Buffer.from("0123456789abcdef".repeat(8));
    const base = Buffer.concat([block, Buffer.from("tail of the file".repeat(10))]);
    const target = Buffer.concat([Buffer.from("tail of the file".repeat(10)), block, block]);
    expect(roundTrip(base, target).length).toBeLessThan(40);
  });

  it("refuses a delta that does not fit the base or is not whole", () => {
    const base = Buffer.from("a level of the game\n".repeat(20));
    const target = Buffer.from("a level of the game\n".repeat(19) + "changed\n");
    const delta = encodeDelta(base, target);
    expect(() => applyDelta(base.subarray(1), delta)).toThrow(DeltaError);
    expect(() => applyDelta(base, delta.subarray(0, delta.length - 1))).toThrow(DeltaError);
    // A copy that reaches past the base, and an instruction that does not exist.
    expect(() => applyDelta(Buffer.from("ab"), Buffer.from([2, 5, 1, 0, 5]))).toThrow(DeltaError);
    expect(() => applyDelta(Buffer.from("ab"), Buffer.from([2, 1, 7]))).toThrow(DeltaError);
    // A target longer than the instructions make.
    expect(() => applyDelta(Buffer.from("ab"), Buffer.from([2, 3, 1, 0, 2]))).toThrow(DeltaError);
  });
});
