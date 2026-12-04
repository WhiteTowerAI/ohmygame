import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTrackedWriteTool,
  fileChangeMetadata,
} from "../src/daemon/file-line-changes.js";
import { codexFileChangeResult } from "../src/daemon/agent-runtimes/codex-file-changes.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("file tool line counts", () => {
  it("counts creation and rewrites against the file that actually existed", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ohmygame-write-counts-"));
    roots.push(cwd);
    const tool = createTrackedWriteTool(cwd);
    const ctx = { cwd } as Parameters<typeof tool.execute>[4];
    const first = await tool.execute(
      "create",
      { path: "notes.txt", content: "keep\nold\n" },
      undefined,
      undefined,
      ctx,
    );
    expect(fileChangeMetadata(first.details).lineChanges).toEqual({
      added: 2,
      removed: 0,
    });
    expect(fileChangeMetadata(first.details).fileDiff?.hunks[0]).toEqual([
      { kind: "added", text: "keep", after: 1 },
      { kind: "added", text: "old", after: 2 },
    ]);
    const rewrite = await tool.execute(
      "rewrite",
      { path: "notes.txt", content: "keep\nnew\nextra\n" },
      undefined,
      undefined,
      ctx,
    );
    expect(fileChangeMetadata(rewrite.details).lineChanges).toEqual({
      added: 2,
      removed: 1,
    });
    const same = await tool.execute(
      "same",
      { path: "notes.txt", content: "keep\nnew\nextra\n" },
      undefined,
      undefined,
      ctx,
    );
    expect(fileChangeMetadata(same.details)).toEqual({
      lineChanges: { added: 0, removed: 0 },
      fileDiff: { hunks: [] },
    });
    expect(await readFile(path.join(cwd, "notes.txt"), "utf8")).toBe(
      "keep\nnew\nextra\n",
    );
  });

  it("omits unavailable counts and preserves writes and cancellation", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "ohmygame-write-counts-"));
    roots.push(cwd);
    const tool = createTrackedWriteTool(cwd);
    const ctx = { cwd } as Parameters<typeof tool.execute>[4];
    for (const content of ["\u0000binary", "x".repeat(300_000)]) {
      await writeFile(path.join(cwd, "notes.txt"), content);
      expect(
        (
          await tool.execute(
            "rewrite",
            { path: "notes.txt", content: "new\n" },
            undefined,
            undefined,
            ctx,
          )
        ).details,
      ).toBeUndefined();
    }
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.execute(
        "cancel",
        { path: "notes.txt", content: "cancelled" },
        controller.signal,
        undefined,
        ctx,
      ),
    ).rejects.toThrow("aborted");
    expect(await readFile(path.join(cwd, "notes.txt"), "utf8")).toBe("new\n");
  });

  it("counts patch content that resembles a header and excludes actual headers", () => {
    expect(
      fileChangeMetadata({
        patch:
          "--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n--- old\n+++ new\n unchanged\n",
      }).lineChanges,
    ).toEqual({ added: 1, removed: 1 });
  });

  it("reads older Pi numbered diffs and tracks both line numbers across gaps", () => {
    expect(
      fileChangeMetadata({
        diff: "    ...\n  10 keep\n- 11 old\n+ 11 new\n+ 12 extra\n  12 next\n    ...\n- 40 end\n+ 41 done",
      }),
    ).toEqual({
      lineChanges: { added: 3, removed: 2 },
      fileDiff: {
        hunks: [
          [
            { kind: "same", text: "keep", before: 10, after: 10 },
            { kind: "removed", text: "old", before: 11 },
            { kind: "added", text: "new", after: 11 },
            { kind: "added", text: "extra", after: 12 },
            { kind: "same", text: "next", before: 12, after: 13 },
          ],
          [
            { kind: "removed", text: "end", before: 40 },
            { kind: "added", text: "done", after: 41 },
          ],
        ],
      },
    });
    expect(
      fileChangeMetadata({
        diff: "not a diff",
        lineChanges: { added: -1, removed: 0 },
      }),
    ).toEqual({});
  });

  it("bounds previews while counting changes beyond their line and text limits", () => {
    for (const diff of [
      {
        patch: `@@ -0,0 +1,500 @@\n${Array.from({ length: 500 }, (_, i) => `+line ${i}`).join("\n")}`,
      },
      { diff: `+1 ${"x".repeat(40_000)}\n+2 last` },
    ]) {
      const metadata = fileChangeMetadata(diff);
      const lines = metadata.fileDiff!.hunks.flat();
      expect(metadata.fileDiff?.truncated).toBe(true);
      expect(lines.length).toBeLessThanOrEqual(300);
      expect(
        lines.reduce((count, line) => count + line.text.length, 0),
      ).toBeLessThanOrEqual(32 * 1024);
      expect(metadata.lineChanges).toEqual({
        added: "patch" in diff ? 500 : 2,
        removed: 0,
      });
    }
  });
});

describe("Codex file changes", () => {
  const change = (
    path: string,
    kind: Record<string, unknown>,
    diff: string,
  ) => ({ path, kind, diff });
  const metadata = (item: Record<string, unknown>) =>
    fileChangeMetadata(
      codexFileChangeResult(item).details as Record<string, unknown>,
    );

  it("shows updates, deletions and written contents without assuming the writes created files", () => {
    const result = codexFileChangeResult({
      status: "completed",
      changes: [
        change(
          "/w/hello.txt",
          { type: "update", move_path: null },
          "@@ -1 +1 @@\n-Hello\n+Hi\n",
        ),
        change("/w/notes.md", { type: "add" }, "a\nb\n"),
        change("/w/old.md", { type: "delete" }, "gone"),
        change("/w/a.ts", { type: "update", move_path: "/w/b.ts" }, ""),
        change("/w/empty.txt", { type: "add" }, ""),
      ],
    });
    expect(result.content).toEqual([
      {
        type: "text",
        text: "Updated /w/hello.txt\nWrote /w/notes.md\nDeleted /w/old.md\nUpdated /w/a.ts\nWrote /w/empty.txt",
      },
    ]);
    const { lineChanges, fileDiffs, fileDiff } = fileChangeMetadata(
      result.details as Record<string, unknown>,
    );
    expect(fileDiff).toBeUndefined();
    expect(lineChanges).toBeUndefined();
    expect(fileDiffs).toEqual([
      {
        path: "/w/hello.txt",
        change: "update",
        hunks: [
          [
            { kind: "removed", text: "Hello", before: 1 },
            { kind: "added", text: "Hi", after: 1 },
          ],
        ],
      },
      {
        path: "/w/notes.md",
        change: "write",
        hunks: [
          [
            { kind: "same", text: "a", before: 1, after: 1 },
            { kind: "same", text: "b", before: 2, after: 2 },
          ],
        ],
      },
      {
        path: "/w/old.md",
        change: "delete",
        hunks: [[{ kind: "removed", text: "gone", before: 1 }]],
      },
      { path: "/w/b.ts", change: "update", from: "/w/a.ts", hunks: [] },
      { path: "/w/empty.txt", change: "write", hunks: [] },
    ]);
  });

  it("keeps no patch for a change that was declined or failed", () => {
    for (const status of ["declined", "failed", "inProgress"]) {
      const result = codexFileChangeResult({
        status,
        changes: [change("/w/a.txt", { type: "add" }, "a\n")],
      });
      const details = status === "inProgress" ? undefined : { fileChangeMayBePartial: true };
      expect(result.details).toEqual(details);
      expect(fileChangeMetadata(details)).toEqual(details ?? {});
      expect(result.content).toEqual([{ type: "text", text: "/w/a.txt" }]);
    }
  });

  it("stores a bounded patch but counts every changed line", () => {
    const lines = Array.from({ length: 5_000 }, (_, i) => `line ${i}`);
    const result = codexFileChangeResult({
      status: "completed",
      changes: [change("/w/big.txt", { type: "delete" }, `${lines.join("\n")}\n`)],
    });
    const [file] = (
      result.details as { files: Array<{ patch: string; truncated?: boolean }> }
    ).files;
    expect(file!.patch.length).toBeLessThanOrEqual(32 * 1024);
    expect(file!.patch.endsWith("\n")).toBe(true);
    expect(file!.truncated).toBe(true);
    const shown = metadata({
      status: "completed",
      changes: [change("/w/big.txt", { type: "delete" }, `${lines.join("\n")}\n`)],
    });
    expect(shown.lineChanges).toEqual({ added: 0, removed: 5_000 });
    expect(shown.fileDiffs?.[0]?.truncated).toBe(true);
  });

  it("bounds the patches of all files together and keeps part of a very long first line", () => {
    const big = `${"x".repeat(20_000)}\n`;
    const result = codexFileChangeResult({
      status: "completed",
      changes: [
        change("/w/a.min.js", { type: "add" }, "y".repeat(40_000)),
        change("/w/b.txt", { type: "add" }, big),
        change("/w/c.txt", { type: "add" }, "a\r\nb\r\n"),
      ],
    });
    const files = (
      result.details as { files: Array<{ patch: string; truncated?: boolean }> }
    ).files;
    expect(
      files.reduce((size, file) => size + file.patch.length, 0),
    ).toBeLessThanOrEqual(32 * 1024);
    expect(files[0]!.patch).toMatch(/^@@ -1,1 \+1,1 @@\n y+\n$/);
    expect(files.map(({ truncated }) => truncated)).toEqual([true, true, true]);
    expect(files[2]!.patch).toBe("");
    const shown = fileChangeMetadata(result.details as Record<string, unknown>);
    expect(shown.lineChanges).toBeUndefined();
    expect(shown.fileDiffs?.[0]?.hunks[0]?.[0]?.kind).toBe("same");
    expect(
      codexFileChangeResult({
        status: "completed",
        changes: [change("/w/c.txt", { type: "add" }, "a\r\nb\r\n")],
      }).details,
    ).toMatchObject({ files: [{ patch: "@@ -1,2 +1,2 @@\n a\n b\n" }] });
  });

  it("does not retain a newline at the storage limit", () => {
    const limit = 32 * 1024;
    const header = "@@ -1,2 +0,0 @@\n";
    const firstLine = "x".repeat(limit - header.length - 1);
    const result = codexFileChangeResult({
      status: "completed",
      changes: [
        change("/w/first.txt", { type: "delete" }, `${firstLine}\nsecond line\n`),
        change("/w/next.txt", { type: "delete" }, "more\n"),
      ],
    });
    expect(result.details).toEqual({
      files: [
        { path: "/w/first.txt", change: "delete", patch: `${header}-${firstLine.slice(0, -1)}\n`, truncated: true },
        { path: "/w/next.txt", change: "delete", patch: "", truncated: true },
      ],
      lineChanges: { added: 0, removed: 3 },
    });
  });

  it("shares one preview budget across the files of a change", () => {
    const patch = `@@ -0,0 +1,200 @@\n${Array.from({ length: 200 }, (_, i) => `+${i}`).join("\n")}\n`;
    const shown = fileChangeMetadata({
      files: [
        { path: "a", change: "update", patch },
        { path: "b", change: "update", patch },
        { path: "c", change: "nonsense", patch },
      ],
    });
    expect(shown.fileDiffs?.map(({ path }) => path)).toEqual(["a", "b"]);
    expect(shown.fileDiffs!.flatMap(({ hunks }) => hunks.flat())).toHaveLength(
      300,
    );
    expect(shown.fileDiffs?.[1]?.truncated).toBe(true);
    expect(shown.lineChanges).toEqual({ added: 400, removed: 0 });
  });
});
