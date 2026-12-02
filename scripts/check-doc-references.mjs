import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path/posix";
import { parseDocument } from "./parse-doc-references.mjs";
import { loadRenames } from "./doc-reference-renames.mjs";

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function trackedFiles() {
  const files = new Set(
    git("ls-files", "--cached", "-z").split("\0").filter(Boolean),
  );
  // Diff against the index: a tracked child is gone if its parent became a symlink.
  for (const removed of git(
    "diff-files",
    "--no-renames",
    "--diff-filter=D",
    "--name-only",
    "-z",
    "--",
  ).split("\0"))
    files.delete(removed);
  return files;
}

function localTarget(file, { url, indexPath }) {
  if (indexPath) return { target: url, suffix: "", fragment: "" };
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return;
  const [, pathname, query = "", hash = ""] =
    /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(url);
  const decoded = decodeURIComponent(pathname);
  const target = decoded.startsWith("/")
    ? path.normalize(decoded.slice(1))
    : decoded
      ? path.join(path.dirname(file), decoded)
      : file;
  return {
    target,
    suffix: query + hash,
    fragment: decodeURIComponent(hash.slice(1)),
  };
}

function replacement(file, ref, renamed, suffix) {
  if (ref.indexPath) return /[`\r\n]/.test(renamed) ? undefined : renamed;
  const raw = ref.url.startsWith("/")
    ? "/" + renamed
    : path.relative(path.dirname(file), renamed);
  const encoded = raw
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(
        /['()]/g,
        (char) => "%" + char.charCodeAt(0).toString(16),
      ),
    )
    .join("/");
  return encoded + suffix;
}

// An assume-unchanged entry can hide a directory replaced by a symlink in Git.
function isWorkingDirectory(dir) {
  return (
    dir === "." ||
    (isWorkingDirectory(path.dirname(dir)) &&
      lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
  );
}

function scan(renames) {
  const files = trackedFiles();
  const directories = new Set(["."]);
  const rootEntries = new Set([...files].map((file) => file.split("/", 1)[0]));
  const docs = new Map();
  for (const file of files) {
    let dir = path.dirname(file);
    while (!directories.has(dir)) {
      directories.add(dir);
      dir = path.dirname(dir);
    }
    if (
      /\.md$/i.test(file) &&
      isWorkingDirectory(path.dirname(file)) &&
      lstatSync(file, { throwIfNoEntry: false })?.isFile()
    ) {
      const source = readFileSync(file, "utf8");
      docs.set(file, { source, ...parseDocument(file, source, rootEntries) });
    }
  }
  let checked = 0;
  let fixed = 0;
  const errors = [];
  for (const [file, doc] of docs) {
    const edits = new Map();
    for (const ref of doc.references) {
      const report = (msg) =>
        errors.push(`${file}:${ref.line}: ${msg} — ${ref.url}`);
      let link;
      try {
        link = localTarget(file, ref);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        report("invalid percent encoding");
        continue;
      }
      if (!link) continue;
      checked++;
      const target = link.target.replace(/\/+$/, "") || ".";
      if (ref.indexPath && target.endsWith("*")) {
        const prefix = target.slice(0, -1);
        if (
          ![...files].some(
            (name) =>
              name.startsWith(prefix) &&
              path.dirname(name) === path.dirname(prefix),
          )
        ) {
          report("no tracked file matches prefix");
        }
        continue;
      }
      if (
        !directories.has(target) &&
        (!files.has(target) || link.target.endsWith("/"))
      ) {
        const renamed = renames.get(target);
        if (
          renamed &&
          !link.target.endsWith("/") &&
          files.has(renamed) &&
          ref.start !== undefined &&
          doc.source.slice(ref.start, ref.end) === ref.url
        ) {
          const text = replacement(file, ref, renamed, link.suffix);
          if (text !== undefined) {
            edits.set(ref.start, { start: ref.start, end: ref.end, text });
            continue;
          }
        }
        report("missing path");
        continue;
      }
      const targetDoc =
        docs.get(target) ??
        (directories.has(target) && docs.get(path.join(target, "README.md")));
      if (link.fragment && targetDoc && !targetDoc.anchors.has(link.fragment))
        report("missing anchor");
    }
    if (edits.size) {
      let source = doc.source;
      for (const { start, end, text } of [...edits.values()].sort(
        (a, b) => b.start - a.start,
      )) {
        source = source.slice(0, start) + text + source.slice(end);
      }
      writeFileSync(file, source);
      fixed += edits.size;
    }
  }
  return { checked, fixed, documents: docs.size, errors };
}

const args = process.argv.slice(2);
if (args.length && !(args.length === 2 && args[0] === "--fix-renames")) {
  console.error(
    "Usage: node scripts/check-doc-references.mjs [--fix-renames BASE]",
  );
  process.exit(2);
}
const root = git("rev-parse", "--show-toplevel").trimEnd();
process.chdir(root);
let result = scan(args.length ? loadRenames(root, args[1]) : new Map());
if (result.fixed) {
  console.log(`Updated ${result.fixed} references to renamed files.`);
  result = scan(new Map());
}
for (const error of result.errors) console.error(error);
console.log(
  `Checked ${result.checked} local references in ${result.documents} Markdown files, ${result.errors.length} broken.`,
);
process.exitCode = result.errors.length ? 1 : 0;
