// Shared secret redaction and terminal-output sanitization for doctor bundles, build/plugin output, chat diagnostics, and release notes.

export interface RedactOptions {
  /** Known secret strings to replace wherever they appear. */
  known?: readonly (string | undefined)[];
  /** Replacement placeholder (defaults to `"[redacted]"`). */
  replacement?: string;
  /** Minimum length for `known` values before exact replacement (defaults to 6). */
  minKnownLength?: number;
}

const isSchemeChar = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) ||
  (code >= 0x61 && code <= 0x7a) ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0x2b ||
  code === 0x2d ||
  code === 0x2e;

const isAsciiAlpha = (code: number): boolean => (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);

/** True when `source` has a valid `[a-z][a-z0-9+.-]*` URL scheme immediately before `offset` (O(schemeLen), no regex backtracking). */
function hasUrlSchemeBefore(source: string, offset: number): boolean {
  for (let i = offset - 1; i >= 0; i -= 1) {
    const code = source.charCodeAt(i);
    if (isAsciiAlpha(code)) return true;
    if (!isSchemeChar(code)) return false;
  }
  return false;
}

/**
 * Replaces known secrets and common credential patterns (JWTs, Bearer/Basic headers, vendor/GitHub/OhMyGame tokens,
 * URL userinfo passwords, query-string secrets, and key-value/JSON credential fields).
 */
export function redactSecrets(text: string, options: RedactOptions = {}): string {
  const replacement = options.replacement ?? "[redacted]";
  const minKnownLength = options.minKnownLength ?? 6;
  let clean = text;
  for (const value of options.known ?? []) {
    if (value && value.length >= minKnownLength) clean = clean.split(value).join(replacement);
  }
  return clean
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, replacement)
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${replacement}`)
    .replace(
      /\b(?:sk-(?:proj-|ant-|live-|test-)?[\w-]{8,}|sb_secret_[\w-]{16,}|(?:pk|rk|key|fal|xi|gsk|r8|xai|msy|tsk)[-_][\w-]{16,}|AIza[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|xox[baprs]-[\w-]{8,}|AKIA[\w-]{8,}|omg_[\w-]{8,})/g,
      replacement,
    )
    .replace(/(:\/\/[^/\s?#@:]*:)[^/\s?#@]+@/g, (match, prefix: string, offset: number, source: string) =>
      hasUrlSchemeBefore(source, offset) ? `${prefix}${replacement}@` : match,
    )
    .replace(/([?&](?:api[_-]?key|apikey|key|token|access_token|refresh_token|secret|auth|password|passwd|sig|signature|code)=)[^&#\s]+/gi, `$1${replacement}`)
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client_secret|secret|password|passwd)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)[^\s&#"',;{}]+/gi,
      `$1${replacement}`,
    )
    .replace(/([?&;\s"']?(?:token|signature|sig|auth_code|code_verifier)["']?\s*[=:]\s*["']?)[^\s&#"',;}]{6,}/gi, `$1${replacement}`);
}

/** Slices the leading `maxChars` UTF-16 code units without ending on an unpaired high surrogate. */
export function sliceHead(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Slices the trailing `maxChars` UTF-16 code units without starting on an unpaired low surrogate. */
export function sliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  return text.slice(start);
}

type VtState = "normal" | "esc" | "csi" | "nf" | "osc" | "st_string" | "str_esc";

interface VtStripper {
  feed(text: string, onPlain: (chunk: string) => void, onCr: () => void, onLf: () => void): void;
  reset(): void;
}

/** Streaming ECMA-48 / VT escape-sequence and C0/C1 control-character stripper (keeps `\t` and reports `\r`/`\n`). */
function createVtStripper(): VtStripper {
  let state: VtState = "normal";
  return {
    reset() {
      state = "normal";
    },
    feed(text, onPlain, onCr, onLf) {
      let i = 0;
      const len = text.length;
      while (i < len) {
        if (state === "normal") {
          const start = i;
          while (i < len) {
            const c = text.charCodeAt(i);
            if ((c < 0x20 && c !== 0x09) || (c >= 0x7f && c <= 0x9f)) break;
            i += 1;
          }
          if (i > start) onPlain(text.slice(start, i));
          if (i >= len) break;
          const c = text.charCodeAt(i++);
          if (c === 0x0d) onCr();
          else if (c === 0x0a) onLf();
          else if (c === 0x1b) state = "esc";
          else if (c === 0x9b) state = "csi";
          else if (c === 0x9d) state = "osc";
          else if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) state = "st_string";
          continue;
        }
        const c = text.charCodeAt(i++);
        if (state === "esc") {
          if (c === 0x5b) state = "csi";
          else if (c === 0x5d) state = "osc";
          else if (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) state = "st_string";
          else if (c >= 0x20 && c <= 0x2f) state = "nf";
          else if (c === 0x1b) state = "esc";
          else if (c === 0x0d) {
            state = "normal";
            onCr();
          } else if (c === 0x0a) {
            state = "normal";
            onLf();
          } else if (c >= 0x80) {
            state = "normal";
            i -= 1;
          } else {
            state = "normal";
          }
          continue;
        }
        if (state === "csi") {
          if (c >= 0x20 && c <= 0x3f) continue;
          if (c >= 0x40 && c <= 0x7e) state = "normal";
          else if (c === 0x1b) state = "esc";
          else if (c === 0x0d) {
            state = "normal";
            onCr();
          } else if (c === 0x0a) {
            state = "normal";
            onLf();
          } else if (c === 0x18 || c === 0x1a) state = "normal";
          else if (c >= 0x80) {
            state = "normal";
            i -= 1;
          }
          continue;
        }
        if (state === "nf") {
          if (c >= 0x20 && c <= 0x2f) continue;
          if (c >= 0x30 && c <= 0x7e) state = "normal";
          else if (c === 0x1b) state = "esc";
          else if (c === 0x0d) {
            state = "normal";
            onCr();
          } else if (c === 0x0a) {
            state = "normal";
            onLf();
          } else if (c >= 0x80) {
            state = "normal";
            i -= 1;
          } else {
            state = "normal";
          }
          continue;
        }
        if (state === "osc") {
          if (c === 0x07 || c === 0x9c) state = "normal";
          else if (c === 0x1b) state = "str_esc";
          else if (c === 0x0d) {
            state = "normal";
            onCr();
          } else if (c === 0x0a) {
            state = "normal";
            onLf();
          }
          continue;
        }
        if (state === "str_esc") {
          if (c === 0x5c) {
            state = "normal";
          } else {
            state = "esc";
            i -= 1;
          }
          continue;
        }
        // st_string (DCS / SOS / PM / APC)
        if (c === 0x9c) state = "normal";
        else if (c === 0x1b) state = "str_esc";
        else if (c === 0x0d) {
          state = "normal";
          onCr();
        } else if (c === 0x0a) {
          state = "normal";
          onLf();
        }
      }
    },
  };
}

/** Strips ANSI/VT escape sequences (including truncated tails) and residual C0/C1 control chars (keeping `\n` and `\t`). */
export function sanitizeTerminalText(text: string): string {
  let out = "";
  let pendingCr = false;
  createVtStripper().feed(
    text,
    (chunk) => {
      pendingCr = false;
      out += chunk;
    },
    () => {
      pendingCr = true;
      out += "\n";
    },
    () => {
      if (pendingCr) {
        pendingCr = false;
        return;
      }
      out += "\n";
    },
  );
  return out;
}

const isWhitespaceChar = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0xa0;

const isSecretTokenDelimiter = (code: number): boolean =>
  isWhitespaceChar(code) ||
  code === 0x26 || // &
  code === 0x23 || // #
  code === 0x22 || // "
  code === 0x27 || // '
  code === 0x2c || // ,
  code === 0x3b || // ;
  code === 0x7b || // {
  code === 0x7d; // }

const isUrlPasswordDelimiter = (code: number): boolean =>
  isSecretTokenDelimiter(code) || code === 0x40 || code === 0x2f || code === 0x3f; // @ / ?

const TRAILING_URL_USERINFO = /(:\/\/[^/\s?#@:]*:)[^/\s?#@]+$/;

export interface TerminalLineStreamOptions {
  /** Maximum characters kept per line after folding or finalizing (defaults to 4,000). */
  maxLineChars?: number;
  /** Single-line threshold before folding old prefix text to bound memory (defaults to 64,000). */
  maxPendingChars?: number;
  /** Called for each complete sanitized and secret-redacted line (`\r`, `\n`, or `flush()`). */
  onLine: (line: string, seq: number) => void;
}

export interface TerminalLineStream {
  /** Decodes a UTF-8 byte chunk, emits any completed lines via `onLine`, and returns the raw decoded text. */
  push(chunk: Buffer | Uint8Array, seq?: number): string;
  /** Flushes pending UTF-8 bytes and any unterminated trailing line via `overrideOnLine` (or `onLine`). */
  flush(overrideOnLine?: (line: string, seq: number) => void): string;
  /** Returns the sanitized and redacted current unterminated line without mutating parser state. */
  peekPending(): string;
}

/**
 * Streaming terminal output processor: decodes UTF-8 across chunks, strips ANSI/VT escape sequences in O(1) memory,
 * normalizes split CRLF, folds pathological single-line bursts without leaking secret continuations, and emits
 * redacted complete lines.
 */
export function createTerminalLineStream(options: TerminalLineStreamOptions): TerminalLineStream {
  const maxLineChars = options.maxLineChars ?? 4_000;
  const maxPendingChars = Math.max(maxLineChars, options.maxPendingChars ?? 64_000);
  const decoder = new TextDecoder("utf-8");
  const vt = createVtStripper();
  let pendingCr = false;
  let line = "";
  let discarding: "none" | "token" | "url" = "none";
  let nextSeq = 0;
  let lastChunkSeq = 0;
  let lineSeq = 0;

  const foldLine = () => {
    // Keep up to 3 trailing whitespace-separated tokens raw (within half of `maxLineChars`) so multi-word
    // credentials like `Authorization: Bearer <partial>` remain intact for future chunks while older text is redacted.
    const maxSuffix = Math.min(maxLineChars, Math.max(64, Math.floor(maxLineChars / 2)));
    const minSplit = Math.max(0, line.length - maxSuffix);
    let splitAt = -1;
    let gaps = 0;
    let inWs = false;
    for (let i = line.length - 1; i >= minSplit; i -= 1) {
      const ws = isWhitespaceChar(line.charCodeAt(i));
      if (ws) {
        if (!inWs) {
          gaps += 1;
          inWs = true;
        }
        splitAt = i;
        if (gaps >= 3) break;
      } else {
        inWs = false;
      }
    }
    if (splitAt > 0) {
      const prefix = redactSecrets(line.slice(0, splitAt));
      const suffix = line.slice(splitAt);
      line = `${sliceTail(prefix, Math.max(0, maxLineChars - suffix.length))}${suffix}`;
      return;
    }
    // Single unbroken token longer than `maxSuffix`: redact in place and track whether incoming bytes continue the secret.
    const redacted = redactSecrets(line);
    if (redacted.endsWith("[redacted]")) {
      line = sliceTail(redacted, maxLineChars);
      discarding = "token";
      return;
    }
    const urlMatch = TRAILING_URL_USERINFO.exec(redacted);
    if (urlMatch && hasUrlSchemeBefore(redacted, urlMatch.index)) {
      const masked = `${redacted.slice(0, urlMatch.index)}${urlMatch[1]}[redacted]`;
      line = sliceTail(masked, maxLineChars);
      discarding = "url";
      return;
    }
    line = sliceTail(redacted, maxLineChars);
    discarding = "none";
  };

  const emitLine = (seq: number, sink: (line: string, seq: number) => void) => {
    const completed = line;
    line = "";
    discarding = "none";
    sink(sliceTail(redactSecrets(completed), maxLineChars), seq);
  };

  const consumeText = (text: string, seq: number, sink: (line: string, seq: number) => void) => {
    if (!text) return;
    vt.feed(
      text,
      (plain) => {
        pendingCr = false;
        let chunk = plain;
        if (discarding !== "none") {
          const stopAt = discarding === "url" ? isUrlPasswordDelimiter : isSecretTokenDelimiter;
          let i = 0;
          while (i < chunk.length && !stopAt(chunk.charCodeAt(i))) i += 1;
          if (i >= chunk.length) {
            lineSeq = seq;
            return;
          }
          discarding = "none";
          chunk = chunk.slice(i);
        }
        line += chunk;
        lineSeq = seq;
        if (line.length > maxPendingChars) foldLine();
      },
      () => {
        pendingCr = true;
        emitLine(seq, sink);
      },
      () => {
        if (pendingCr) {
          pendingCr = false;
          return;
        }
        emitLine(seq, sink);
      },
    );
  };

  return {
    push(chunk, seq) {
      const effectiveSeq = seq ?? ++nextSeq;
      if (chunk.length > 0) lastChunkSeq = effectiveSeq;
      const text = decoder.decode(chunk, { stream: true });
      if (text) consumeText(text, effectiveSeq, options.onLine);
      return text;
    },
    flush(overrideOnLine) {
      const sink = overrideOnLine ?? options.onLine;
      const text = decoder.decode();
      if (text) consumeText(text, lastChunkSeq, sink);
      if (line) emitLine(lineSeq, sink);
      vt.reset();
      pendingCr = false;
      discarding = "none";
      return text;
    },
    peekPending() {
      return line ? sliceTail(redactSecrets(line), maxLineChars) : "";
    },
  };
}
