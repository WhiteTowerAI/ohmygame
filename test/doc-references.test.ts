import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
// @ts-expect-error The dependency-free check has no type declarations.
import { loadRenames } from "../scripts/doc-reference-renames.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function repository(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "ohmygame-doc-renames-"));
  roots.push(root);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=.git/no-hooks",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      { cwd: root, stdio: "pipe" },
    );
  const write = (file: string, contents: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), contents);
  };
  git("init", "-q", "--template=");
  for (const [file, contents] of Object.entries(files)) write(file, contents);
  git("add", "-A");
  git("commit", "-qm", "base fixture");
  return { root, git, write };
}

const script = resolve("scripts/check-doc-references.mjs");
function run(root: string, ...args: string[]) {
  return spawnSync("node", [script, ...args], { cwd: root, encoding: "utf8" });
}

it("checks rendered local references, GitHub heading slugs and module map paths", () => {
  const { root } = repository({
    "docs/README.md": [
      "[section](guide%20file.md#%E6%8C%87%E5%8D%97-1) [custom](guide%20file.md#more)",
      "![cover][image]",
      "",
      "[image]: /assets/cover.png",
      "[unused]: missing-unused.md",
      "",
      '<img src="../assets/cover.png"> <a href="../assets/cover.png">cover</a>',
      "",
      '<!-- <img src="comment.png"> -->',
      "`[example](missing.md)` [outside](https://example.org/missing)",
      "",
      "```md",
      "[example](missing.md)",
      "```",
      "",
      "`test/live.ts` `src/community-*` `src/`",
    ].join("\n"),
    "docs/guide file.md": '# **指南**\n\n# 指南\n\n<a id="more"></a>\n',
    "assets/cover.png": "",
    "test/live.ts": "",
    "src/community-list.ts": "",
  });
  const valid = run(root);
  expect(valid.status, valid.stderr).toBe(0);
  writeFileSync(
    join(root, "docs/README.md"),
    [
      "[dead](guide%20file.md#gone)",
      "![missing](../assets/Cover.png)",
      "`test/missing.ts`",
      '<img src="../assets/missing.png">',
      "`src/missing-*`",
      "[bad](%xx)",
    ].join("\n"),
  );
  const broken = run(root);
  expect(broken.status).toBe(1);
  expect(broken.stderr.trim().split("\n")).toEqual([
    "docs/README.md:1: missing anchor — guide%20file.md#gone",
    "docs/README.md:2: missing path — ../assets/Cover.png",
    "docs/README.md:3: missing path — test/missing.ts",
    "docs/README.md:4: missing path — ../assets/missing.png",
    "docs/README.md:5: no tracked file matches prefix — src/missing-*",
    "docs/README.md:6: invalid percent encoding — %xx",
  ]);
});

it("fixes only reference destinations and preserves fragments, examples and line endings", () => {
  const before = [
    "[../files/old.md](../files/old.md?q=1#topic)",
    "![cover][picture] and a note[^note].",
    "",
    "[^note]: Notes",
    "",
    "    See [source](../files/old.md#topic).",
    "",
    "[picture]: ../files/old.md",
    "",
    "`[example](../files/old.md)`",
    "",
    '<a href="../files/old.md">../files/old.md</a>',
    "",
  ].join("\r\n");
  const { root, git } = repository({
    "docs/links.md": before,
    "files/old.md": "# Topic\n",
  });
  git("mv", "files/old.md", "files/new name.md");
  expect(run(root).status).toBe(1);
  const fixed = run(root, "--fix-renames", "HEAD");
  expect(fixed.status, fixed.stderr).toBe(0);
  expect(readFileSync(join(root, "docs/links.md"), "utf8")).toBe(
    before
      .replace("](../files/old.md?", "](../files/new%20name.md?")
      .replace(
        "[source](../files/old.md#topic)",
        "[source](../files/new%20name.md#topic)",
      )
      .replace(
        "[picture]: ../files/old.md",
        "[picture]: ../files/new%20name.md",
      )
      .replace('href="../files/old.md"', 'href="../files/new%20name.md"'),
  );
  expect(run(root, "--fix-renames", "HEAD").stdout).not.toContain("Updated");
});

it("leaves documents below a replaced directory alone when fixing a rename", () => {
  const { root, git } = repository({
    "docs/guide.md": "[file](/old.txt)\n",
    "old.txt": "moving",
  });
  const other = mkdtempSync(join(tmpdir(), "ohmygame-other-docs-"));
  roots.push(other);
  const note = "[elsewhere](/old.txt)\n";
  writeFileSync(join(other, "guide.md"), note);
  git("mv", "old.txt", "new.txt");
  git("update-index", "--assume-unchanged", "docs/guide.md");
  rmSync(join(root, "docs"), { recursive: true });
  symlinkSync(other, join(root, "docs"), "junction");
  const fixed = run(root, "--fix-renames", "HEAD");
  expect(fixed.status, fixed.stderr).toBe(0);
  expect(readFileSync(join(other, "guide.md"), "utf8")).toBe(note);
});

it("locates an exact staged or committed move using repository paths", () => {
  const { root, git } = repository({
    "guide/旧 页.md": "unique",
    standalone: "untouched",
  });
  git("mv", "--", "guide/旧 页.md", "-new page.md");
  const expected = new Map([["guide/旧 页.md", "-new page.md"]]);
  expect(loadRenames(root, "HEAD")).toEqual(expected);
  git("commit", "-qm", "move");
  expect(loadRenames(root, "HEAD^")).toEqual(expected);
  expect(() => loadRenames(root, "--help")).toThrow();
});

it("rejects duplicate blobs on either side, replacements, copies and similar content", () => {
  const { root, git, write } = repository({
    "left.md": "base duplicate",
    "right.md": "base duplicate",
    "both.md": "index duplicate",
    "original.md": "copy",
    "before.md": "replacement",
    "existing.md": "previous target",
    "edit.md": "line\n".repeat(100),
  });
  git("mv", "left.md", "new-left.md");
  git("mv", "both.md", "one.md");
  write("two.md", "index duplicate");
  write("copy.md", "copy");
  git("rm", "before.md");
  write("existing.md", "replacement");
  git("mv", "edit.md", "edited.md");
  write("edited.md", "line\n".repeat(100) + "extra\n");
  git("add", "-A");
  expect(loadRenames(root, "HEAD")).toEqual(new Map());
});

it("rejects unstaged moves and moved paths changed or restored in the worktree", () => {
  const { root, git, write } = repository({
    "unstaged.md": "not staged",
    "dirty.md": "changed after staging",
    "again.md": "restored old path",
    "hidden.md": "assume unchanged",
    "gone.md": "removed after staging",
  });
  renameSync(join(root, "unstaged.md"), join(root, "new.md"));
  git("mv", "dirty.md", "dirty-new.md");
  write("dirty-new.md", "different");
  git("mv", "again.md", "again-new.md");
  write("again.md", "untracked at original path");
  git("mv", "hidden.md", "hidden-new.md");
  git("update-index", "--assume-unchanged", "--", "hidden-new.md");
  write("hidden-new.md", "worktree change hidden from diff");
  git("mv", "gone.md", "gone-new.md");
  rmSync(join(root, "gone-new.md"));
  expect(loadRenames(root, "HEAD")).toEqual(new Map());
});
