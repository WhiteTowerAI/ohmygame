import { open, mkdir, writeFile } from "node:fs/promises";
import {
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  FileDiffPreview,
  LineChanges,
  ThreadItem,
} from "../shared/contracts.js";
import { lineDiff, type DiffLine } from "../shared/line-diff.js";

export const MAX_CHANGE_BYTES = 256 * 1024;

/** Unknown, binary and oversized content has no line count. */
export function changeText(bytes: Uint8Array | undefined): string | undefined {
  if (!bytes || bytes.length > MAX_CHANGE_BYTES || bytes.includes(0))
    return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

type FileChangeMetadata = Pick<
  Extract<ThreadItem, { type: "dynamicToolCall" }>,
  "lineChanges" | "fileDiff" | "fileDiffs" | "fileChangeMayBePartial"
>;
const MAX_PREVIEW_LINES = 300;
const MAX_PREVIEW_CHARS = 32 * 1024;
const FILE_CHANGES = new Set(["add", "delete", "update", "write"]);

/** What a tool's previews have kept so far, shared by every file it changed. */
interface PreviewBudget {
  lines: number;
  chars: number;
}

/**
 * Pi returns a unified patch, or (in older records) a numbered display diff.
 * A coding agent's change gives one patch per file in `files`.
 */
export function fileChangeMetadata(
  details: Record<string, unknown> | undefined,
): FileChangeMetadata {
  if (details?.fileChangeMayBePartial === true) return { fileChangeMayBePartial: true };
  const budget: PreviewBudget = { lines: 0, chars: 0 };
  const lines = details?.lineChanges as Partial<LineChanges> | undefined;
  const stated =
    lines &&
    Number.isSafeInteger(lines.added) &&
    Number.isSafeInteger(lines.removed) &&
    Number(lines.added) >= 0 &&
    Number(lines.removed) >= 0
      ? { added: Number(lines.added), removed: Number(lines.removed) }
      : undefined;
  if (Array.isArray(details?.files)) {
    const counts = { added: 0, removed: 0 };
    const fileDiffs: FileDiffPreview[] = [];
    for (const value of details.files as unknown[]) {
      const file =
        value && typeof value === "object"
          ? (value as Record<string, unknown>)
          : undefined;
      if (
        typeof file?.path !== "string" ||
        typeof file.change !== "string" ||
        !FILE_CHANGES.has(file.change)
      )
        continue;
      const read = readDiff(
        typeof file.patch === "string" ? file.patch : "",
        undefined,
        budget,
      );
      counts.added += read.counts.added;
      counts.removed += read.counts.removed;
      fileDiffs.push({
        path: file.path,
        change: file.change as FileDiffPreview["change"],
        ...(typeof file.from === "string" ? { from: file.from } : {}),
        hunks: read.hunks,
        ...(read.truncated || file.truncated === true
          ? { truncated: true }
          : {}),
      });
    }
    if (!fileDiffs.length) return stated ? { lineChanges: stated } : {};
    // A write with only the resulting contents has no known per-call total.
    if (fileDiffs.some((file) => file.change === "write")) return { fileDiffs };
    return { lineChanges: stated ?? counts, fileDiffs };
  }
  const read = readDiff(
    typeof details?.patch === "string" ? details.patch : undefined,
    typeof details?.diff === "string" ? details.diff : undefined,
    budget,
  );
  const lineChanges = stated ?? (read.valid ? read.counts : undefined);
  return {
    ...(lineChanges ? { lineChanges } : {}),
    ...(read.valid
      ? {
          fileDiff: {
            hunks: read.hunks,
            ...(read.truncated ? { truncated: true } : {}),
          },
        }
      : {}),
  };
}

function readDiff(
  patch: string | undefined,
  diff: string | undefined,
  budget: PreviewBudget,
): {
  valid: boolean;
  counts: LineChanges;
  hunks: DiffLine[][];
  truncated: boolean;
} {
  const counts = { added: 0, removed: 0 };
  const hunks: DiffLine[][] = [];
  let hunk: DiffLine[] | undefined;
  let before = 0,
    after = 0,
    truncated = false;
  const append = (line: DiffLine) => {
    if (line.kind !== "same") counts[line.kind] += 1;
    if (
      budget.lines >= MAX_PREVIEW_LINES ||
      budget.chars >= MAX_PREVIEW_CHARS
    ) {
      truncated = true;
      return;
    }
    hunk ??= [];
    if (!hunk.length) hunks.push(hunk);
    const text = line.text.slice(0, MAX_PREVIEW_CHARS - budget.chars);
    truncated ||= text.length < line.text.length;
    budget.chars += text.length;
    budget.lines += 1;
    hunk.push({ ...line, text });
  };
  let valid = patch === "" || (patch?.startsWith("--- ") ?? false);
  for (const row of (patch ?? diff ?? "").split("\n")) {
    if (patch !== undefined) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
      if (header) {
        before = Number(header[1]);
        after = Number(header[2]);
        valid = true;
        hunk = [];
      } else if (hunk && /^[ +-]/.test(row)) {
        const kind =
          row[0] === "+" ? "added" : row[0] === "-" ? "removed" : "same";
        append({
          kind,
          text: row.slice(1),
          ...(kind !== "added" ? { before: before++ } : {}),
          ...(kind !== "removed" ? { after: after++ } : {}),
        });
      }
    } else {
      if (/^\s+\.\.\.$/.test(row)) {
        hunk = undefined;
        continue;
      }
      const match = /^([ +-])\s*(\d+) (.*)$/.exec(row);
      if (!match) continue;
      valid = true;
      const kind =
        match[1] === "+" ? "added" : match[1] === "-" ? "removed" : "same";
      const number = Number(match[2]);
      append({
        kind,
        text: match[3],
        ...(kind !== "added" ? { before: number } : {}),
        ...(kind !== "removed"
          ? {
              after:
                kind === "added"
                  ? number
                  : number + counts.added - counts.removed,
            }
          : {}),
      });
    }
  }
  return { valid, counts, hunks, truncated };
}

async function readBefore(filePath: string): Promise<string | undefined> {
  try {
    const handle = await open(filePath, "r");
    try {
      const bytes = Buffer.alloc(MAX_CHANGE_BYTES + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      return changeText(bytes.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === "ENOENT" ? "" : undefined;
  }
}

/** Adds display metadata inside Pi's file mutation queue, including complete rewrites. */
export function createTrackedWriteTool(
  cwd: string,
): ToolDefinition<
  ReturnType<typeof createWriteToolDefinition>["parameters"],
  { patch: string } | undefined
> {
  const base = createWriteToolDefinition(cwd);
  const renderResult = base.renderResult;
  return {
    ...base,
    renderResult: renderResult
      ? (result, ...args) =>
          renderResult({ ...result, details: undefined }, ...args)
      : undefined,
    async execute(...args: Parameters<typeof base.execute>) {
      let patch: string | undefined;
      const tool = createWriteToolDefinition(cwd, {
        operations: {
          mkdir: async (dir) => {
            await mkdir(dir, { recursive: true });
          },
          writeFile: async (filePath, content) => {
            const before = await readBefore(filePath);
            await writeFile(filePath, content, "utf8");
            const after = changeText(new TextEncoder().encode(content));
            if (before !== undefined && after !== undefined) {
              // Use the bounded line comparison shared with turn summaries, and
              // persist Pi's patch format so live and historical projections agree.
              patch = lineDiff(before, after)
                .map((hunk) => {
                  const left = hunk.filter((line) => line.kind !== "added");
                  const right = hunk.filter((line) => line.kind !== "removed");
                  const header = `@@ -${left[0]?.before ?? 0},${left.length} +${right[0]?.after ?? 0},${right.length} @@`;
                  const rows = hunk.map(
                    (line) =>
                      `${line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}${line.text}`,
                  );
                  return [header, ...rows].join("\n");
                })
                .join("\n");
            }
          },
        },
      });
      const result = await tool.execute(...args);
      return {
        ...result,
        details: patch !== undefined ? { patch } : undefined,
      };
    },
  };
}
