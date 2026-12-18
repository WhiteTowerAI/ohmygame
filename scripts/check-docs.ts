// Fails when a tracked Markdown document links to a local path that doesn't exist.
//   node scripts/check-docs.ts
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", ".ohmygame"]);
const EXTERNAL_URL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const PLACEHOLDER = /<[^>]*>/;
const FENCE_START = /^\s{0,3}(`{3,}|~{3,})/;
const FENCE_END = /^\s{0,3}(`{3,}|~{3,})\s*$/;
const REF_DEF = /^\s{0,3}\[[^\]]+\]:\s*(<[^<>\r\n]*>|[^\s<>]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*$/;
const HTML_LINK = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const HTML_SRCSET = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/** Lists tracked Markdown files in `root`, falling back to a directory walk outside git. */
function listMarkdownFiles(root: string): string[] {
  if (statSync(path.join(root, ".git"), { throwIfNoEntry: false })) {
    const listed = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (listed.status === 0) {
      return (listed.stdout ?? "")
        .split("\0")
        .filter((rel) => rel.length > 0 && rel.toLowerCase().endsWith(".md") && statSync(path.join(root, rel), { throwIfNoEntry: false })?.isFile());
    }
  }
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        found.push(path.relative(root, path.join(dir, entry.name)).replaceAll("\\", "/"));
      }
    }
  };
  walk(root);
  return found.sort();
}

/** Replaces inline backtick code spans with spaces so surrounding link brackets stay intact. */
function stripInlineCode(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] !== "`") {
      out += line[i]!;
      i += 1;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
    let close = -1;
    let j = i + ticks;
    while (j < line.length) {
      if (line[j] !== "`") {
        j += 1;
        continue;
      }
      let run = 0;
      while (j + run < line.length && line[j + run] === "`") run += 1;
      if (run === ticks) {
        close = j;
        break;
      }
      j += run;
    }
    if (close === -1) {
      out += line.slice(i, i + ticks);
      i += ticks;
    } else {
      const span = close + ticks - i;
      out += " ".repeat(span);
      i = close + ticks;
    }
  }
  return out;
}

function isEscaped(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

/** Extracts inline Markdown link and image destinations `[text](target)` on a stripped line. */
function extractInlineLinks(line: string): string[] {
  const targets: string[] = [];
  let bracketDepth = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "[" && !isEscaped(line, i)) {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]" && !isEscaped(line, i)) {
      if (bracketDepth === 0) {
        i += 1;
        continue;
      }
      bracketDepth -= 1;
      if (line[i + 1] !== "(") {
        i += 1;
        continue;
      }
    } else {
      i += 1;
      continue;
    }
    let j = i + 2;
    while (j < line.length && /\s/.test(line[j]!)) j += 1;
    let dest = "";
    if (line[j] === "<") {
      let k = j + 1;
      let inner = "";
      let end = -1;
      while (k < line.length) {
        const c = line[k]!;
        if (c === "\\" && k + 1 < line.length) {
          inner += line[k + 1]!;
          k += 2;
          continue;
        }
        if (c === "<") break;
        if (c === ">") {
          end = k;
          break;
        }
        inner += c;
        k += 1;
      }
      if (end === -1) {
        i += 2;
        continue;
      }
      dest = inner;
      j = end + 1;
    } else {
      let depth = 0;
      while (j < line.length) {
        const c = line[j]!;
        if (c === "\\" && j + 1 < line.length) {
          dest += line[j + 1]!;
          j += 2;
          continue;
        }
        if (c === "(") {
          depth += 1;
          dest += c;
          j += 1;
          continue;
        }
        if (c === ")") {
          if (depth === 0) break;
          depth -= 1;
          dest += c;
          j += 1;
          continue;
        }
        if (/\s/.test(c)) break;
        dest += c;
        j += 1;
      }
    }
    // Scan past optional title to confirm a matching closing `)`.
    let quote: string | null = null;
    let titleParens = 0;
    let closed = false;
    while (j < line.length) {
      const c = line[j]!;
      if (quote) {
        if (c === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (c === quote) quote = null;
        j += 1;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        j += 1;
        continue;
      }
      if (c === "(") {
        titleParens += 1;
        j += 1;
        continue;
      }
      if (c === ")") {
        if (titleParens === 0) {
          closed = true;
          j += 1;
          break;
        }
        titleParens -= 1;
      }
      j += 1;
    }
    if (closed && dest) targets.push(dest);
    i = closed ? j : i + 2;
  }
  return targets;
}

/** Extracts all link targets from a Markdown document, skipping fenced and inline code. */
export function extractDocLinks(source: string): { line: number; target: string }[] {
  const links: { line: number; target: string }[] = [];
  const lines = source.split(/\r?\n/);
  let fence: { char: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    if (fence) {
      const end = FENCE_END.exec(raw);
      if (end && end[1]![0] === fence.char && end[1]!.length >= fence.length) fence = null;
      continue;
    }
    const start = FENCE_START.exec(raw);
    if (start) {
      const marker = start[1]!;
      // CommonMark backtick fences cannot contain backticks in their info string (otherwise it's an inline code span).
      if (!(marker[0] === "`" && raw.slice(start[0].length).includes("`"))) {
        fence = { char: marker[0]!, length: marker.length };
        continue;
      }
    }
    const line = stripInlineCode(raw);
    const lineNumber = index + 1;
    for (const target of extractInlineLinks(line)) links.push({ line: lineNumber, target });
    const ref = REF_DEF.exec(line);
    if (ref?.[1]) {
      const rawTarget = ref[1];
      const target = rawTarget.startsWith("<") && rawTarget.endsWith(">") ? rawTarget.slice(1, -1) : rawTarget;
      if (target) links.push({ line: lineNumber, target });
    }
    for (const match of line.matchAll(HTML_LINK)) {
      const target = (match[1] ?? match[2] ?? "").trim();
      if (target) links.push({ line: lineNumber, target });
    }
    for (const match of line.matchAll(HTML_SRCSET)) {
      const list = match[1] ?? match[2] ?? "";
      for (const candidate of list.split(",")) {
        const target = candidate.trim().split(/\s+/, 1)[0];
        if (target) links.push({ line: lineNumber, target });
      }
    }
  }
  return links;
}

/** Checks tracked Markdown files under `root` and returns human-readable descriptions of broken local links. */
export function checkDocs(root: string): string[] {
  const rootDir = path.resolve(root);
  const problems: string[] = [];
  for (const rel of listMarkdownFiles(rootDir)) {
    const file = path.join(rootDir, rel);
    const source = readFileSync(file, "utf8");
    const dir = path.dirname(file);
    for (const { line, target } of extractDocLinks(source)) {
      if (!target || target.startsWith("#") || EXTERNAL_URL.test(target) || PLACEHOLDER.test(target)) continue;
      const pathname = target.split("#", 1)[0]!.split("?", 1)[0]!;
      if (!pathname) continue;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        problems.push(`${rel}:${line}: invalid percent-encoding in ${target}`);
        continue;
      }
      if (decoded.startsWith("//")) continue;
      const resolved = decoded.startsWith("/") ? path.resolve(rootDir, decoded.slice(1)) : path.resolve(dir, decoded);
      const relToRoot = path.relative(rootDir, resolved);
      if (relToRoot === ".." || relToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relToRoot)) {
        problems.push(`${rel}:${line}: target escapes repository root ${target}`);
        continue;
      }
      const info = statSync(resolved, { throwIfNoEntry: false });
      const exists = info !== undefined && (!decoded.endsWith("/") || info.isDirectory());
      if (!exists) problems.push(`${rel}:${line}: missing target ${target}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dirname, "..");
  const problems = checkDocs(root);
  if (problems.length) {
    console.error(`Broken local Markdown links:\n${problems.join("\n")}`);
    process.exit(1);
  }
}
