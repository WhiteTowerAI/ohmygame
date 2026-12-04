import type { AgentModelRef, AssetCanvasTextGenerationRequest, ThreadItemErrorCode } from "./contracts.js";

export const CANVAS_INDEX_FILE = "canvas/index.json";
export const canvasDocumentPath = (id: string) => `canvas/documents/${id}.md`;
export interface CanvasMarkdownDocument { id: string; title: string; markdown: string }
export interface CanvasDocumentDetail { document: CanvasMarkdownDocument; revision: string }
export interface CanvasDocumentGenerationRequest extends AssetCanvasTextGenerationRequest { revision: string }
export type CanvasDocumentGenerationResult =
  | { status: "complete"; markdown: string }
  | { status: "incomplete" | "empty"; markdown: string; error: string; errorCode?: ThreadItemErrorCode };
export type CanvasDocumentGenerationResponse = CanvasDocumentGenerationResult & { model: AgentModelRef; revision: string };
export function createCanvasDocument(title: string): CanvasMarkdownDocument {
  return { id: crypto.randomUUID(), title, markdown: "" };
}
/** Two edits of one document as one, or nothing when both changed the title, or the same or neighbouring lines. */
export function mergeCanvasDocumentContent(base: CanvasMarkdownDocument, local: CanvasMarkdownDocument, remote: CanvasMarkdownDocument): CanvasMarkdownDocument | undefined {
  if (base.id !== local.id || base.id !== remote.id) return undefined;
  const title = mergeWhole(base.title, local.title, remote.title);
  const markdown = mergeWhole(base.markdown, local.markdown, remote.markdown) ?? mergeCanvasLines(base.markdown, local.markdown, remote.markdown);
  return title === undefined || markdown === undefined ? undefined : { ...local, title, markdown };
}

function mergeWhole(before: string, ours: string, theirs: string): string | undefined {
  return ours === theirs || before === theirs ? ours : before === ours ? theirs : undefined;
}

/** Lines compared beyond what both ends share; past it a merge is reported as a conflict instead of computed. */
const MAX_MERGE_CELLS = 4_000_000;

/**
 * A three-way merge by line: between lines that neither side changed, a stretch changed on one side takes that
 * side's lines, and one changed on both sides the same way takes them once. Different changes to the same
 * stretch conflict.
 */
export function mergeCanvasLines(base: string, ours: string, theirs: string): string | undefined {
  const before = base.split("\n"), left = ours.split("\n"), right = theirs.split("\n");
  const toLeft = matchLines(before, left), toRight = matchLines(before, right);
  if (!toLeft || !toRight) return undefined;
  const merged: string[] = [];
  let i = 0, l = 0, r = 0;
  for (;;) {
    // The next line both sides kept, or the end.
    let j = i;
    while (j < before.length && (toLeft[j]! < 0 || toRight[j]! < 0)) j++;
    const end = j < before.length;
    const chunk = mergeChunk(before.slice(i, j), left.slice(l, end ? toLeft[j] : left.length), right.slice(r, end ? toRight[j] : right.length));
    if (!chunk) return undefined;
    merged.push(...chunk);
    if (!end) return merged.join("\n");
    merged.push(before[j]!);
    i = j + 1; l = toLeft[j]! + 1; r = toRight[j]! + 1;
  }
}

function mergeChunk(base: string[], ours: string[], theirs: string[]): string[] | undefined {
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((line, index) => line === b[index]);
  if (same(ours, base)) return theirs;
  if (same(theirs, base) || same(ours, theirs)) return ours;
  return undefined;
}

/** For each line of `base`, the line of `other` it stays as in their longest common subsequence, or -1. */
function matchLines(base: string[], other: string[]): number[] | undefined {
  const match = new Array<number>(base.length).fill(-1);
  let start = 0, endBase = base.length, endOther = other.length;
  while (start < endBase && start < endOther && base[start] === other[start]) { match[start] = start; start++; }
  while (endBase > start && endOther > start && base[endBase - 1] === other[endOther - 1]) { endBase--; endOther--; match[endBase] = endOther; }
  const rows = endBase - start, columns = endOther - start;
  if (rows * columns > MAX_MERGE_CELLS) return undefined;
  // lengths[a][b]: the longest common run of base[start + a..] and other[start + b..].
  const lengths = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1));
  for (let a = rows - 1; a >= 0; a--) for (let b = columns - 1; b >= 0; b--)
    lengths[a]![b] = base[start + a] === other[start + b] ? lengths[a + 1]![b + 1]! + 1 : Math.max(lengths[a + 1]![b]!, lengths[a]![b + 1]!);
  for (let a = 0, b = 0; a < rows && b < columns;) {
    if (base[start + a] === other[start + b]) { match[start + a] = start + b; a++; b++; }
    else if (lengths[a + 1]![b]! >= lengths[a]![b + 1]!) a++;
    else b++;
  }
  return match;
}
