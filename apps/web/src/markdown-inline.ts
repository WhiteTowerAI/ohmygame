// Pure inline Markdown scanner for chat replies and documents (markdown.tsx).
// Handles `code`, **bold**, *italic*, ~~strike~~, [label](url or project file), ![alt](project file),
// <https://...> autolinks, and GFM-style bare http(s) URLs without emitting raw HTML.
import { windowsPath } from "./paths.ts";

export type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: InlineNode[] }
  | { kind: "em"; children: InlineNode[] }
  | { kind: "del"; children: InlineNode[] }
  | { kind: "webLink"; href: string; children: InlineNode[] }
  | { kind: "link"; target: string; raw: string; children: InlineNode[] }
  | { kind: "image"; target: string; alt: string; raw: string };

interface InlineOptions {
  inStrong?: boolean;
  inEm?: boolean;
  inDel?: boolean;
  inLink?: boolean;
  suppressLinks?: boolean;
}

interface ScanIndex {
  /** Maps a code-span opening backtick offset to the offset immediately after its closing run. */
  codeEnds: Map<number, number>;
  /** Maps an opening `[` offset to its matching `]` offset (skipping code spans and escaped brackets). */
  bracketEnds: Map<number, number>;
  /** Index of the last `)` on the line, or -1 if none exists. */
  lastCloseParen: number;
}

const HTTP_SCHEME = /^https?:\/\//i;
const LOCAL_HOST_PORT = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?=$|[/?#])/i;
const BARE_URL_STOP = /[\s<>"`]/;
// Fullwidth and CJK punctuation that commonly borders bare URLs in Chinese/Japanese prose.
const CJK_BOUNDARY_PUNCT = /[\u3000-\u3002\u3008-\u3011\u3014-\u301b\u2018-\u201d\u2014\u2026\uff01\uff08\uff09\uff0c\uff0e\uff1a\uff1b\uff1f\uff3b\uff3d\uff5b\uff5d\uff5e]/;
const TRAILING_URL_PUNCT = /[.,;:!?'~*]/;
const ESCAPABLE_MARKDOWN = /^[`*~[\]!<]$/;
const MAX_LINK_PAREN_DEPTH = 32;

function isControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

function hasDisallowedUrlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (isControlChar(ch) || /\s/.test(ch)) return true;
  }
  return false;
}

function isBareUrlStop(ch: string): boolean {
  return isControlChar(ch) || BARE_URL_STOP.test(ch);
}

function pushText(nodes: InlineNode[], text: string): void {
  if (!text) return;
  const last = nodes.at(-1);
  if (last?.kind === "text") last.text += text;
  else nodes.push({ kind: "text", text });
}

/** Validates an http(s) URL while preserving original encoding, query parameters, and fragments. */
export function parseHttpUrl(raw: string): string | undefined {
  if (!raw || !HTTP_SCHEME.test(raw) || hasDisallowedUrlChar(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname || parsed.hostname === "." || parsed.hostname === ".." || !/[a-z0-9]/i.test(parsed.hostname)) {
      return undefined;
    }
    return raw.replace(/^https?/i, (scheme) => scheme.toLowerCase());
  } catch {
    return undefined;
  }
}

/** Validates a scheme-less loopback host:port URL (`localhost:5173`, `127.0.0.1:3000/app`, `[::1]:8080`) as `http://…`. */
export function parseLocalUrl(raw: string): string | undefined {
  if (!raw || hasDisallowedUrlChar(raw)) return undefined;
  const match = LOCAL_HOST_PORT.exec(raw);
  if (!match) return undefined;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const normalized = `http://${raw.replace(/^localhost/i, "localhost")}`;
  try {
    const parsed = new URL(normalized);
    // `new URL()` normalizes explicit `:80` to an empty `.port`; the regex match above already verified the port digits.
    if (parsed.protocol !== "http:") return undefined;
    return normalized;
  } catch {
    return undefined;
  }
}

const parseWebUrl = (raw: string): string | undefined => parseHttpUrl(raw) ?? parseLocalUrl(raw);

/** O(1) bounded prefix check so non-URL `[`, `1`, and `l` runs never trigger quadratic `scanBareUrl` passes. */
function hasLocalHostPrefix(text: string, index: number, limit: number): boolean {
  const ch = text[index]!;
  if (ch === "[") return index + 6 <= limit && text.startsWith("[::1]:", index);
  if (ch === "1") return index + 10 <= limit && text.startsWith("127.0.0.1:", index);
  if (ch === "l" || ch === "L") return index + 10 <= limit && text.slice(index, index + 10).toLowerCase() === "localhost:";
  return false;
}

/** Precomputes matching code-span and bracket positions once per line in O(n) time. */
function buildScanIndex(text: string): ScanIndex {
  const codeEnds = new Map<number, number>();
  const bracketEnds = new Map<number, number>();
  const lastCloseParen = text.lastIndexOf(")");

  if (text.includes("`")) {
    const runs: { pos: number; len: number; escaped: boolean }[] = [];
    const byLen = new Map<number, number[]>();
    for (let i = 0; i < text.length; ) {
      if (text[i] === "`") {
        let end = i;
        while (end < text.length && text[end] === "`") end++;
        const len = end - i;
        // Backslashes escape opening backticks outside code spans, but never closing backticks inside code spans (CommonMark §6.1).
        const escaped = i > 0 && text[i - 1] === "\\";
        const idx = runs.length;
        runs.push({ pos: i, len, escaped });
        const list = byLen.get(len);
        if (list) list.push(idx);
        else byLen.set(len, [idx]);
        i = end;
        continue;
      }
      i++;
    }
    const cursorByLen = new Map<number, number>();
    for (let r = 0; r < runs.length; ) {
      const run = runs[r]!;
      if (run.escaped) {
        r++;
        continue;
      }
      const list = byLen.get(run.len)!;
      let cur = cursorByLen.get(run.len) ?? 0;
      while (cur < list.length && list[cur]! <= r) cur++;
      cursorByLen.set(run.len, cur);
      if (cur < list.length) {
        const closeIdx = list[cur]!;
        const closeRun = runs[closeIdx]!;
        if (closeRun.pos > run.pos + run.len) {
          codeEnds.set(run.pos, closeRun.pos + run.len);
          cursorByLen.set(run.len, cur + 1);
          r = closeIdx + 1;
          continue;
        }
      }
      r++;
    }
  }

  if (text.includes("[") && text.includes("]")) {
    const stack: number[] = [];
    for (let i = 0; i < text.length; ) {
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length && ESCAPABLE_MARKDOWN.test(text[i + 1]!)) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        const end = codeEnds.get(i);
        if (end !== undefined) {
          i = end;
          continue;
        }
        while (i < text.length && text[i] === "`") i++;
        continue;
      }
      if (ch === "[") stack.push(i);
      else if (ch === "]" && stack.length > 0) bracketEnds.set(stack.pop()!, i);
      i++;
    }
  }

  return { codeEnds, bracketEnds, lastCloseParen };
}

/** Unwraps matching outer spaces from a multi-backtick code span per CommonMark §6.1. */
function codeSpanContent(raw: string): string {
  if (raw.length >= 2 && raw.startsWith(" ") && raw.endsWith(" ") && /[^ ]/.test(raw)) {
    return raw.slice(1, -1);
  }
  return raw;
}

/** Parses `(<dest> "title")` or `(dest "title")` starting at the opening `(`. */
function parseLinkDestination(text: string, openParen: number, limit: number, lastCloseParen: number): { target: string; end: number } | undefined {
  if (openParen >= lastCloseParen) return undefined;
  let i = openParen + 1;
  while (i < limit && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= limit) return undefined;

  let target = "";
  if (text[i] === "<") {
    const start = i + 1;
    i = start;
    while (i < limit && text[i] !== ">") {
      if (text[i] === "\n" || text[i] === "\r" || text[i] === "<") return undefined;
      i++;
    }
    if (i >= limit || text[i] !== ">") return undefined;
    target = text.slice(start, i);
    i++; // consume '>'
  } else {
    const start = i;
    const isWindows = windowsPath(text.slice(start, Math.min(limit, start + 4)));
    let parenDepth = 0;
    while (i < limit) {
      const ch = text[i]!;
      if (!isWindows && ch === "\\" && i + 1 < limit && (text[i + 1] === "(" || text[i + 1] === ")")) {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "\r" || ch === " " || ch === "\t") break;
      if (ch === "(") {
        parenDepth++;
        if (parenDepth > MAX_LINK_PAREN_DEPTH) return undefined;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
      i++;
    }
    if (parenDepth !== 0) return undefined;
    const rawDest = text.slice(start, i);
    target = isWindows ? rawDest : rawDest.replace(/\\([()])/g, "$1");
  }

  if (!target) return undefined;

  const afterDest = i;
  while (i < limit && (text[i] === " " || text[i] === "\t")) i++;

  // Optional link title (`"..."` or `'...'`) separated from the destination by whitespace.
  if (i > afterDest && (text[i] === '"' || text[i] === "'")) {
    const quote = text[i]!;
    i++;
    while (i < limit && text[i] !== quote) {
      if (text[i] === "\\" && i + 1 < limit) {
        i += 2;
        continue;
      }
      if (text[i] === "\n" || text[i] === "\r") return undefined;
      i++;
    }
    if (i >= limit || text[i] !== quote) return undefined;
    i++; // consume closing quote
    while (i < limit && (text[i] === " " || text[i] === "\t")) i++;
  }

  if (i >= limit || text[i] !== ")") return undefined;
  return { target, end: i + 1 };
}

/** Parses `<https://...>` or `<localhost:5173/...>` starting at `<`, returning the offset immediately after `>` when valid. */
function findAutolinkEnd(text: string, openAngle: number, limit: number): { inner: string; href: string; end: number } | undefined {
  let close = openAngle + 1;
  while (close < limit && text[close] !== ">" && !isBareUrlStop(text[close]!)) close++;
  if (close >= limit || text[close] !== ">") return undefined;
  const inner = text.slice(openAngle + 1, close);
  const href = parseWebUrl(inner);
  return href ? { inner, href, end: close + 1 } : undefined;
}

/** Whether `index` sits directly after `](` (with optional spaces/tabs), indicating an incomplete Markdown link destination. */
function followsMarkdownLinkOpen(text: string, index: number): boolean {
  let back = index - 1;
  while (back >= 0 && (text[back] === " " || text[back] === "\t")) back--;
  return back >= 1 && text[back] === "(" && text[back - 1] === "]";
}

/** Whether a bare URL starting at `index` has a safe left boundary (not mid-word or inside an unclosed link/code prefix). */
function canStartBareUrl(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1]!;
  if (/[A-Za-z0-9_`]/.test(prev) || prev === "<") return false;
  return !followsMarkdownLinkOpen(text, index);
}

/** Stricter left boundary for scheme-less loopback hosts so `ws://localhost:5173`, `user@localhost:5173`, and `foo.localhost:5173` stay literal. */
function canStartBareLocalUrl(text: string, index: number): boolean {
  return canStartBareUrl(text, index) && (index === 0 || !/[@./:-]/.test(text[index - 1]!));
}

/** Scans a bare http(s) URL in O(k) time, stopping before unmatched closing brackets and trimming trailing sentence punctuation. */
function scanBareUrl(text: string, start: number, limit: number): string {
  let end = start;
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  while (end < limit) {
    const ch = text[end]!;
    if (isBareUrlStop(ch) || CJK_BOUNDARY_PUNCT.test(ch)) break;
    if (ch === "(") parens++;
    else if (ch === ")") {
      if (parens === 0) break;
      parens--;
    } else if (ch === "[") brackets++;
    else if (ch === "]") {
      if (brackets === 0) break;
      brackets--;
    } else if (ch === "{") braces++;
    else if (ch === "}") {
      if (braces === 0) break;
      braces--;
    }
    end++;
  }
  while (end > start && TRAILING_URL_PUNCT.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

/** Shared O(1)-gated scanner for bare `http(s)://…` and loopback `host:port` URLs at `index`. */
function scanBareWebUrlAt(text: string, index: number, limit: number): { candidate: string; href: string } | undefined {
  const ch = text[index]!;
  if ((ch === "h" || ch === "H") && canStartBareUrl(text, index) && HTTP_SCHEME.test(text.slice(index, Math.min(limit, index + 8)))) {
    const candidate = scanBareUrl(text, index, limit);
    const href = parseHttpUrl(candidate);
    return href ? { candidate, href } : undefined;
  }
  if (hasLocalHostPrefix(text, index, limit) && canStartBareLocalUrl(text, index)) {
    const candidate = scanBareUrl(text, index, limit);
    const href = parseLocalUrl(candidate);
    return href ? { candidate, href } : undefined;
  }
  return undefined;
}

/** Finds a matching closing formatting delimiter inside `[from, to)`, skipping escapes, code spans, links, and autolinks. */
function findClosingDelimiter(text: string, from: number, to: number, delimiter: string, index: ScanIndex): number {
  let sawInnerEmOpener = false;
  for (let i = from; i < to; ) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < to && ESCAPABLE_MARKDOWN.test(text[i + 1]!)) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = index.codeEnds.get(i);
      if (end !== undefined && end <= to) {
        i = end;
        continue;
      }
      while (i < to && text[i] === "`") i++;
      continue;
    }
    if (ch === "[" || (ch === "!" && i + 1 < to && text[i + 1] === "[")) {
      const openBracket = ch === "!" ? i + 1 : i;
      const closeBracket = index.bracketEnds.get(openBracket);
      if (closeBracket !== undefined && closeBracket < to && text[closeBracket + 1] === "(") {
        const dest = parseLinkDestination(text, closeBracket + 1, to, index.lastCloseParen);
        if (dest) {
          i = dest.end;
          continue;
        }
      }
    }
    if (ch === "<") {
      const autolink = findAutolinkEnd(text, i, to);
      if (autolink) {
        i = autolink.end;
        continue;
      }
    }
    if (delimiter === "**" && ch === "*") {
      if (i + 1 < to && text[i + 1] === "*") {
        let runEnd = i;
        while (runEnd < to && text[runEnd] === "*") runEnd++;
        // On `***` (`***abc***` or `**bold *em***`), leave the leading `*` inside only when an inner `*em*` opened;
        // otherwise close `**` immediately so `**bold***italic*` preserves the following `*italic*`.
        const closeAt = runEnd - i >= 3 && sawInnerEmOpener ? runEnd - 2 : i;
        if (closeAt > from) return closeAt;
        i = runEnd;
        continue;
      }
      if (i + 1 < to && !/\s/.test(text[i + 1]!)) sawInnerEmOpener = true;
    }
    if (delimiter !== "**" && i + delimiter.length <= to && text.startsWith(delimiter, i) && i > from) {
      return i;
    }
    i++;
  }
  return -1;
}

function scanRange(text: string, from: number, to: number, index: ScanIndex, options: InlineOptions): InlineNode[] {
  const nodes: InlineNode[] = [];
  const { inStrong = false, inEm = false, inDel = false, inLink = false } = options;
  let suppressLinks = options.suppressLinks ?? false;
  // Once a delimiter scan reaches `to` with no valid close, no later index in `[from, to)` can close it either.
  let deadStrong = to + 1;
  let deadDel = to + 1;
  let deadEm = to + 1;
  let i = from;

  while (i < to) {
    const ch = text[i]!;

    // 0. Backslash-escaped Markdown delimiters (`\*`, `\[`, etc.), leaving Windows path backslashes untouched.
    if (ch === "\\" && i + 1 < to && ESCAPABLE_MARKDOWN.test(text[i + 1]!)) {
      pushText(nodes, text[i + 1]!);
      i += 2;
      continue;
    }

    // 1. Inline code spans (`code` or ``code``) have highest precedence so URLs inside stay literal.
    if (ch === "`") {
      const end = index.codeEnds.get(i);
      if (end !== undefined && end <= to) {
        let ticks = 0;
        while (i + ticks < to && text[i + ticks] === "`") ticks++;
        const inner = text.slice(i + ticks, end - ticks);
        nodes.push({ kind: "code", text: ticks > 1 ? codeSpanContent(inner) : inner });
        i = end;
        continue;
      }
      // Unclosed backtick run (e.g. mid-stream inline code): keep literal and suppress links for the rest of the range.
      suppressLinks = true;
      let runEnd = i;
      while (runEnd < to && text[runEnd] === "`") runEnd++;
      pushText(nodes, text.slice(i, runEnd));
      i = runEnd;
      continue;
    }

    // 2. Explicit Markdown images `![alt](dest)` and links `[label](dest)`.
    if (!suppressLinks && (ch === "[" || (ch === "!" && i + 1 < to && text[i + 1] === "["))) {
      const isImage = ch === "!";
      if (isImage || !inLink) {
        const openBracket = isImage ? i + 1 : i;
        const closeBracket = index.bracketEnds.get(openBracket);
        if (closeBracket !== undefined && closeBracket < to && text[closeBracket + 1] === "(") {
          const openParen = closeBracket + 1;
          const parsedDest = parseLinkDestination(text, openParen, to, index.lastCloseParen);
          if (parsedDest) {
            const label = text.slice(openBracket + 1, closeBracket);
            const raw = text.slice(i, parsedDest.end);
            if (isImage) {
              nodes.push({ kind: "image", target: parsedDest.target, alt: label, raw });
            } else if (!label.trim()) {
              pushText(nodes, raw);
            } else {
              const webUrl = parseWebUrl(parsedDest.target);
              const children = scanRange(text, openBracket + 1, closeBracket, index, {
                inStrong,
                inEm,
                inDel,
                inLink: true,
                suppressLinks,
              });
              if (webUrl) {
                nodes.push({ kind: "webLink", href: webUrl, children });
              } else {
                nodes.push({ kind: "link", target: parsedDest.target, raw, children });
              }
            }
            i = parsedDest.end;
            continue;
          }
          // Unclosed streaming destination (`[go](https://a.test/?next=https://b.test` or `[x](<https://a.test> "title`):
          // consume the incomplete destination token as literal text so inner query URLs never activate prematurely.
          if (openParen >= index.lastCloseParen) {
            let destEnd = openParen + 1;
            while (destEnd < to && (text[destEnd] === " " || text[destEnd] === "\t")) destEnd++;
            if (destEnd < to && text[destEnd] === "<") {
              destEnd = to;
            } else {
              while (destEnd < to && !/\s/.test(text[destEnd]!)) destEnd++;
            }
            pushText(nodes, text.slice(i, destEnd));
            i = destEnd;
            continue;
          }
        }
      }
    }

    // 3. CommonMark angle-bracket autolinks `<https://...>` (skipped right after `](` while streaming an unclosed link).
    if (!inLink && !suppressLinks && ch === "<" && !followsMarkdownLinkOpen(text, i)) {
      const autolink = findAutolinkEnd(text, i, to);
      if (autolink) {
        nodes.push({ kind: "webLink", href: autolink.href, children: [{ kind: "text", text: autolink.inner }] });
        i = autolink.end;
        continue;
      }
    }

    // 4. GFM-style bare http(s) URLs (`https://...`, `http://...`) and loopback `host:port` URLs (`localhost:5173`, `127.0.0.1:3000`, `[::1]:8080`).
    if (!inLink && !suppressLinks) {
      const bare = scanBareWebUrlAt(text, i, to);
      if (bare) {
        nodes.push({ kind: "webLink", href: bare.href, children: [{ kind: "text", text: bare.candidate }] });
        i += bare.candidate.length;
        continue;
      }
    }

    // 5. **strong**
    if (!inStrong && i < deadStrong && ch === "*" && i + 1 < to && text[i + 1] === "*") {
      const end = findClosingDelimiter(text, i + 2, to, "**", index);
      if (end > i + 2) {
        nodes.push({
          kind: "strong",
          children: scanRange(text, i + 2, end, index, { inStrong: true, inEm, inDel, inLink, suppressLinks }),
        });
        i = end + 2;
        continue;
      }
      deadStrong = i;
    }

    // 6. ~~strikethrough~~
    if (!inDel && i < deadDel && ch === "~" && i + 1 < to && text[i + 1] === "~") {
      const end = findClosingDelimiter(text, i + 2, to, "~~", index);
      if (end > i + 2) {
        nodes.push({
          kind: "del",
          children: scanRange(text, i + 2, end, index, { inStrong, inEm, inDel: true, inLink, suppressLinks }),
        });
        i = end + 2;
        continue;
      }
      deadDel = i;
    }

    // 7. *italic* (skip `**` and non-flanking spaces like `2 * 3 * 4`).
    if (!inEm && i < deadEm && ch === "*" && i + 1 < to && text[i + 1] !== "*" && !/\s/.test(text[i + 1]!)) {
      let searchFrom = i + 1;
      let end = -1;
      while (searchFrom < to) {
        const hit = findClosingDelimiter(text, searchFrom, to, "*", index);
        if (hit < 0) break;
        if (hit + 1 < to && text[hit + 1] === "*") {
          const strongEnd = findClosingDelimiter(text, hit + 2, to, "**", index);
          if (strongEnd > hit + 2) {
            searchFrom = strongEnd + 2;
            continue;
          }
        }
        if (!/\s/.test(text[hit - 1]!)) {
          end = hit;
          break;
        }
        searchFrom = hit + 1;
      }
      if (end > i + 1) {
        nodes.push({
          kind: "em",
          children: scanRange(text, i + 1, end, index, { inStrong, inEm: true, inDel, inLink, suppressLinks }),
        });
        i = end + 1;
        continue;
      }
      deadEm = i;
    }

    pushText(nodes, ch);
    i++;
  }

  return nodes;
}

/** Parses one inline Markdown line into structured nodes. */
export function parseInline(text: string, options: InlineOptions = {}): InlineNode[] {
  if (!text) return [];
  return scanRange(text, 0, text.length, buildScanIndex(text), options);
}

export type PlainTextPart = { kind: "text"; text: string } | { kind: "webLink"; text: string; href: string };

/** Splits plain terminal/command output into literal text and clickable `http(s)` or loopback `host:port` URLs. */
export function splitPlainTextUrls(text: string): PlainTextPart[] {
  if (!text) return [];
  const parts: PlainTextPart[] = [];
  const pushPlain = (slice: string) => {
    if (!slice) return;
    const last = parts.at(-1);
    if (last?.kind === "text") last.text += slice;
    else parts.push({ kind: "text", text: slice });
  };
  let plainStart = 0;
  for (let i = 0; i < text.length; ) {
    const bare = scanBareWebUrlAt(text, i, text.length);
    if (bare) {
      pushPlain(text.slice(plainStart, i));
      parts.push({ kind: "webLink", text: bare.candidate, href: bare.href });
      i += bare.candidate.length;
      plainStart = i;
      continue;
    }
    i++;
  }
  pushPlain(text.slice(plainStart));
  return parts;
}
