import { fileChangeMetadata } from "../file-line-changes.js";
import { textResult } from "./driver-context.js";
import type { NativeToolResult } from "./native-session.js";

/** The characters of patch a change keeps over all its files; the preview never shows more. */
const MAX_STORED_PATCH = 32 * 1024;

interface FilePatch {
  path: string;
  change: "add" | "delete" | "update";
  from?: string;
  patch: string;
  truncated?: boolean;
}

/**
 * A Codex `fileChange` item as a tool result: a line per file for the agent,
 * and, once the change is made, each file's patch for the conversation to show.
 */
export function codexFileChangeResult(
  item: Record<string, unknown>,
): NativeToolResult {
  const changes = Array.isArray(item.changes)
    ? (item.changes as unknown[]).flatMap((value) =>
        value && typeof value === "object"
          ? [value as Record<string, unknown>]
          : [],
      )
    : [];
  const result = textResult(
    changes
      .map(
        (change) => `${changeLabel(change.kind)} ${String(change.path ?? "")}`,
      )
      .join("\n"),
  );
  // A declined or failed change was never made, whatever its patch says.
  if (item.status !== "completed") return result;
  const files = changes.flatMap((change) => {
    const file = filePatch(change);
    return file ? [file] : [];
  });
  if (!files.length) return result;
  // Counted before the patches are cut, so the counts stay whole.
  const { lineChanges } = fileChangeMetadata({ files });
  let left = MAX_STORED_PATCH;
  return {
    ...result,
    details: {
      files: files.map((file) => {
        const stored = boundPatch(file, left);
        left -= stored.patch.length;
        return stored;
      }),
      ...(lineChanges ? { lineChanges } : {}),
    },
  };
}

function changeLabel(kind: unknown): string {
  const type = record(kind)?.type;
  return type === "add" ? "Added" : type === "delete" ? "Deleted" : "Updated";
}

function filePatch(change: Record<string, unknown>): FilePatch | undefined {
  const kind = record(change.kind);
  const type = kind?.type;
  if (
    typeof change.path !== "string" ||
    (type !== "add" && type !== "delete" && type !== "update")
  )
    return undefined;
  const diff = typeof change.diff === "string" ? change.diff : "";
  if (type === "update") {
    const moved =
      typeof kind?.move_path === "string" && kind.move_path
        ? kind.move_path
        : undefined;
    return {
      path: moved ?? change.path,
      change: type,
      ...(moved && moved !== change.path ? { from: change.path } : {}),
      patch: diff,
    };
  }
  // Codex gives an added or deleted file's contents, not a patch.
  return {
    path: change.path,
    change: type,
    patch: wholeFilePatch(diff, type === "add"),
  };
}

function wholeFilePatch(content: string, added: boolean): string {
  if (!content) return "";
  const lines = content.split(/\r?\n/);
  if (content.endsWith("\n")) lines.pop();
  const range = `1,${lines.length}`;
  const sign = added ? "+" : "-";
  return `@@ -${added ? "0,0" : range} +${added ? range : "0,0"} @@\n${lines
    .map((line) => sign + line)
    .join("\n")}\n`;
}

function boundPatch(file: FilePatch, limit: number): FilePatch {
  if (file.patch.length <= limit) return file;
  if (limit <= 0) return { ...file, patch: "", truncated: true };
  let patch = file.patch.slice(0, file.patch.lastIndexOf("\n", limit) + 1);
  // Keep at least part of a first changed line too long to keep whole.
  if (!/\n[ +-]/.test(patch)) {
    patch = file.patch.slice(0, limit - 1);
    // Don't leave half of a character made of two UTF-16 units.
    if (/[\ud800-\udbff]$/.test(patch)) patch = patch.slice(0, -1);
    patch += "\n";
  }
  return { ...file, patch, truncated: true };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
