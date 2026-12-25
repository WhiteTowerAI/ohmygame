// Line-by-line comparison for a chat turn's file changes (`omg chat diff`), from OhMyGame's src/shared/line-diff.ts:
// Myers' algorithm with limits, so a file of many repeated lines can't hold the engine up.

export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
  /** Line number in the text before; an added line has none. */
  before?: number;
  /** Line number in the text after; a removed line has none. */
  after?: number;
}

/** A stretch of changed lines with the unchanged lines around it. */
export type DiffHunk = DiffLine[];

const CONTEXT_LINES = 3;
/** The most lines removed and added together that the comparison looks for. */
const MAX_EDITS = 2_000;
/** The most steps the comparison takes, so that texts of many repeated lines cannot hold it up. */
const MAX_STEPS = 20_000_000;

/**
 * Compares two texts line by line for a unified view. Each hunk holds changed
 * lines with three unchanged lines on either side; what lies between two hunks
 * is unchanged. Line endings and a missing final newline are not compared, so
 * texts that differ only in those give no hunks.
 */
export function lineDiff(before: string, after: string): DiffHunk[] {
  const left = splitLines(before);
  const right = splitLines(after);
  const { start, leftEnd, rightEnd } = trimCommon(left, right);

  const lines: DiffLine[] = [];
  let l = 0;
  let r = 0;
  const same = () => {
    lines.push({ kind: "same", text: left[l]!, before: l + 1, after: r + 1 });
    l += 1;
    r += 1;
  };
  const removed = () => {
    lines.push({ kind: "removed", text: left[l]!, before: l + 1 });
    l += 1;
  };
  const added = () => {
    lines.push({ kind: "added", text: right[r]!, after: r + 1 });
    r += 1;
  };

  while (l < start) same();
  // With too many differences to look for, the middle is shown as replaced whole.
  const steps = editSteps(left.slice(start, leftEnd), right.slice(start, rightEnd));
  for (const step of steps ?? [])
    if (step === "same") same();
    else if (step === "removed") removed();
    else added();
  while (l < leftEnd) removed();
  while (r < rightEnd) added();
  while (l < left.length) same();
  return hunks(lines);
}

function trimCommon(left: string[], right: string[]): { start: number; leftEnd: number; rightEnd: number } {
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > start && rightEnd > start && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  return { start, leftEnd, rightEnd };
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

interface LineChange {
  /** Start line index in `base` (inclusive). */
  start: number;
  /** End line index in `base` (exclusive); equals `start` for a pure insertion. */
  end: number;
  /** Replacement lines from the changed version. */
  lines: string[];
}

/** Contiguous changed spans turning `base` into `target`, or undefined when Myers diff limits are exceeded. */
function diffChanges(base: string[], target: string[]): LineChange[] | undefined {
  const { start, leftEnd: baseEnd, rightEnd: targetEnd } = trimCommon(base, target);
  const removedCount = baseEnd - start;
  const addedCount = targetEnd - start;
  if (removedCount === 0 && addedCount === 0) return [];
  if (removedCount === 0) return [{ start, end: start, lines: target.slice(start, targetEnd) }];
  if (addedCount === 0) return [{ start, end: baseEnd, lines: [] }];
  const steps = editSteps(base.slice(start, baseEnd), target.slice(start, targetEnd));
  if (!steps) return undefined;
  const changes: LineChange[] = [];
  let b = start;
  let t = start;
  let open: LineChange | undefined;
  for (const step of steps) {
    if (step === "same") {
      if (open) {
        changes.push(open);
        open = undefined;
      }
      b += 1;
      t += 1;
    } else if (step === "removed") {
      open ??= { start: b, end: b, lines: [] };
      b += 1;
      open.end = b;
    } else {
      open ??= { start: b, end: b, lines: [] };
      open.lines.push(target[t]!);
      t += 1;
    }
  }
  if (open) changes.push(open);
  return changes;
}

function applySpan(base: string[], from: number, to: number, changes: LineChange[]): string[] {
  const out: string[] = [];
  let cursor = from;
  for (const change of changes) {
    for (let i = cursor; i < change.start; i += 1) out.push(base[i]!);
    out.push(...change.lines);
    cursor = change.end;
  }
  for (let i = cursor; i < to; i += 1) out.push(base[i]!);
  return out;
}

function sameLines(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

function detectEol(text: string): "\r\n" | "\n" | undefined {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const lf = (text.match(/\n/g)?.length ?? 0) - crlf;
  if (crlf === 0 && lf === 0) return undefined;
  return crlf >= lf ? "\r\n" : "\n";
}

/**
 * Three-way line merge of `current` (on disk) and `incoming` (the caller's edit)
 * against their common `base`, reusing Myers `editSteps`. Returns the merged text
 * when every changed hunk is non-overlapping (separated by at least one unchanged
 * base line) or produces identical lines on both sides, preserving line endings
 * and trailing newline; returns `undefined` on a real conflict or when diff limits
 * are exceeded.
 */
export function mergeLines(base: string, current: string, incoming: string): string | undefined {
  if (current === base) return incoming;
  if (incoming === base) return current;
  if (current === incoming) return current;

  const baseLines = splitLines(base);
  const currentLines = splitLines(current);
  const incomingLines = splitLines(incoming);

  const currentChanges = diffChanges(baseLines, currentLines);
  const incomingChanges = diffChanges(baseLines, incomingLines);
  if (!currentChanges || !incomingChanges) return undefined;

  const merged: string[] = [];
  let cursor = 0;
  let ia = 0;
  let ib = 0;

  while (ia < currentChanges.length || ib < incomingChanges.length) {
    const a = currentChanges[ia];
    const b = incomingChanges[ib];
    if (!b || (a && a.end < b.start)) {
      for (let i = cursor; i < a!.start; i += 1) merged.push(baseLines[i]!);
      merged.push(...a!.lines);
      cursor = a!.end;
      ia += 1;
      continue;
    }
    if (!a || b.end < a.start) {
      for (let i = cursor; i < b.start; i += 1) merged.push(baseLines[i]!);
      merged.push(...b.lines);
      cursor = b.end;
      ib += 1;
      continue;
    }
    // Overlapping or touching hunks: expand the connected cluster and accept only if both sides converge identically.
    const regionStart = Math.min(a.start, b.start);
    let regionEnd = Math.max(a.end, b.end);
    let nextA = ia + 1;
    let nextB = ib + 1;
    let expanded = true;
    while (expanded) {
      expanded = false;
      while (nextA < currentChanges.length && currentChanges[nextA]!.start <= regionEnd) {
        regionEnd = Math.max(regionEnd, currentChanges[nextA]!.end);
        nextA += 1;
        expanded = true;
      }
      while (nextB < incomingChanges.length && incomingChanges[nextB]!.start <= regionEnd) {
        regionEnd = Math.max(regionEnd, incomingChanges[nextB]!.end);
        nextB += 1;
        expanded = true;
      }
    }
    const resolvedA = applySpan(baseLines, regionStart, regionEnd, currentChanges.slice(ia, nextA));
    const resolvedB = applySpan(baseLines, regionStart, regionEnd, incomingChanges.slice(ib, nextB));
    if (!sameLines(resolvedA, resolvedB)) return undefined;
    for (let i = cursor; i < regionStart; i += 1) merged.push(baseLines[i]!);
    merged.push(...resolvedA);
    cursor = regionEnd;
    ia = nextA;
    ib = nextB;
  }

  for (let i = cursor; i < baseLines.length; i += 1) merged.push(baseLines[i]!);
  if (merged.length === 0) return "";

  // Preserve the file's on-disk line ending so browser textareas (which normalize CRLF to LF) do not flip CRLF files.
  const eol = detectEol(current) ?? detectEol(base) ?? detectEol(incoming) ?? "\n";
  const baseTrail = base.endsWith("\n");
  const currentTrail = current.endsWith("\n");
  const incomingTrail = incoming.endsWith("\n");
  const trailing = currentTrail === baseTrail ? incomingTrail : incomingTrail === baseTrail ? currentTrail : currentTrail;
  return merged.join(eol) + (trailing ? eol : "");
}

/**
 * The fewest lines to remove and add to turn `left` into `right`, in order,
 * after Myers ("An O(ND) Difference Algorithm and Its Variations", 1986). For
 * each count of edits it keeps the furthest point reached on every diagonal,
 * so the work follows the number of differences rather than the length of the
 * texts. Undefined when there are more than `MAX_EDITS` differences or the
 * comparison would take more than `MAX_STEPS` steps.
 */
function editSteps(left: string[], right: string[]): DiffLine["kind"][] | undefined {
  const n = left.length;
  const m = right.length;
  // With one side empty every line is removed or added; a difference in length is a lower bound on the edits.
  if (n === 0 || m === 0 || Math.abs(n - m) > MAX_EDITS) return undefined;
  const most = Math.min(n + m, MAX_EDITS);
  // The furthest index reached in `left` on each diagonal k = x - y, at `most + k`.
  const furthest = new Int32Array(2 * most + 3);
  // The diagonals -d to d as they stood after d edits, to walk back the way that was found.
  const trace: Int32Array[] = [];
  let taken = 0;
  for (let d = 0; d <= most; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      // An added line moves down from diagonal k + 1, a removed line right from k - 1.
      const down = k === -d || (k !== d && furthest[most + k - 1]! < furthest[most + k + 1]!);
      const from = down ? furthest[most + k + 1]! : furthest[most + k - 1]! + 1;
      let x = from;
      let y = x - k;
      while (x < n && y < m && left[x] === right[y]) {
        x += 1;
        y += 1;
      }
      taken += 1 + x - from;
      if (taken > MAX_STEPS) return undefined;
      furthest[most + k] = x;
      if (x >= n && y >= m) {
        trace.push(furthest.slice(most - d, most + d + 1));
        return walkBack(trace, left, right);
      }
    }
    trace.push(furthest.slice(most - d, most + d + 1));
  }
  return undefined;
}

/** The steps of the path that reached the end after `trace.length - 1` edits, from the start. */
function walkBack(trace: Int32Array[], left: string[], right: string[]): DiffLine["kind"][] {
  const steps: DiffLine["kind"][] = [];
  let x = left.length;
  let y = right.length;
  for (let d = trace.length - 1; d > 0; d -= 1) {
    // After d - 1 edits the diagonals -(d - 1) to d - 1 are at indices 0 to 2d - 2.
    const before = trace[d - 1]!;
    const at = (diagonal: number) => before[diagonal + d - 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const previous = down ? k + 1 : k - 1;
    const fromX = at(previous);
    const fromY = fromX - previous;
    // The run of equal lines that followed the edit.
    const startX = down ? fromX : fromX + 1;
    while (x > startX) {
      steps.push("same");
      x -= 1;
      y -= 1;
    }
    steps.push(down ? "added" : "removed");
    x = fromX;
    y = fromY;
  }
  // Equal lines from the start, before the first edit.
  while (x > 0) {
    steps.push("same");
    x -= 1;
  }
  return steps.reverse();
}

function hunks(lines: DiffLine[]): DiffHunk[] {
  const result: DiffHunk[] = [];
  let end = 0;
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    const from = Math.max(index - CONTEXT_LINES, 0);
    const to = Math.min(index + CONTEXT_LINES + 1, lines.length);
    const last = result.at(-1);
    if (last && from <= end) last.push(...lines.slice(end, to));
    else result.push(lines.slice(from, to));
    end = to;
  });
  return result;
}

/** How many lines the hunks add and remove. */
export function countLines(hunks: DiffHunk[]): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 };
  for (const hunk of hunks) for (const line of hunk) if (line.kind !== "same") counts[line.kind] += 1;
  return counts;
}

/** Counts added and removed lines between `before` and `after` without allocating `DiffLine` or `DiffHunk` structures. */
export function countDiffLines(before: string, after: string): { added: number; removed: number } {
  if (before === after) return { added: 0, removed: 0 };
  const left = splitLines(before);
  const right = splitLines(after);
  const { start, leftEnd, rightEnd } = trimCommon(left, right);
  const leftMid = leftEnd - start;
  const rightMid = rightEnd - start;
  if (leftMid === 0 && rightMid === 0) return { added: 0, removed: 0 };
  if (leftMid === 0) return { added: rightMid, removed: 0 };
  if (rightMid === 0) return { added: 0, removed: leftMid };
  const steps = editSteps(left.slice(start, leftEnd), right.slice(start, rightEnd));
  if (!steps) return { added: rightMid, removed: leftMid };
  let added = 0;
  let removed = 0;
  for (const step of steps) {
    if (step === "added") added += 1;
    else if (step === "removed") removed += 1;
  }
  return { added, removed };
}

const SIGNS = { same: " ", added: "+", removed: "-" } as const;

/** The hunks in the unified format `diff -u` and git print, under `--- a/<path>` and `+++ b/<path>`. */
export function unified(file: string, change: "added" | "modified" | "removed", hunks: DiffHunk[]): string {
  const head = [`--- ${change === "added" ? "/dev/null" : `a/${file}`}`, `+++ ${change === "removed" ? "/dev/null" : `b/${file}`}`];
  const body = hunks.flatMap((hunk) => {
    const before = hunk.filter((line) => line.before !== undefined);
    const after = hunk.filter((line) => line.after !== undefined);
    const range = (lines: DiffLine[], side: "before" | "after") => `${lines[0]?.[side] ?? 0},${lines.length}`;
    return [`@@ -${range(before, "before")} +${range(after, "after")} @@`, ...hunk.map((line) => SIGNS[line.kind] + line.text)];
  });
  return [...head, ...body].join("\n");
}
