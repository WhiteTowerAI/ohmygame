// Strips leaked `<thinking>...</thinking>` and `<thought>...</thought>` blocks from assistant text
// outside Markdown fenced code blocks and inline backtick spans, both incrementally while streaming and on final text.

const OPEN_TAGS = ["<thinking>", "<thought>"] as const;
const FENCE_PREFIX = /^(?: {1,3}| {0,3}(?:`{1,2}|~{1,2}|`{3,}[^`\r]*|~{3,}[^\r]*))\r?$/;
const FENCE_OPEN = /^( {0,3})(`{3,}[^`\r]*|~{3,}[^\r]*)$/;
const MAX_FENCE_OPEN_LINE = 256;
/** Cap on buffered text inside an unclosed `<thinking>`/`<thought>` block so prose never wedges streaming. */
export const MAX_THINK_BUFFER = 64 * 1024;

interface Fence {
  char: "`" | "~";
  len: number;
}

/**
 * Incremental thinking-tag stripper. Because every input character advances the same deterministic
 * state machine, arbitrary chunk boundaries yield the exact same output as `stripThinking(text)`.
 */
export class ThinkingStripper {
  #hasVisible = false;
  #leadingWs = "";
  #strippedLeading = false;
  #skipLeadingNewlines = false;
  #atLineStart = true;
  #endedWithNewline = false;
  #fence: Fence | null = null;
  #fenceCloseLine = "";
  #fenceOpenLine = "";
  #inlineCode = 0;
  #backticks = 0;
  #inlineLineWs = false;
  #pendingTag = "";
  #openTag: "thinking" | "thought" | null = null;
  #thinkBuf = "";

  push(chunk: string): string {
    if (!chunk) return "";
    let out = "";
    for (let i = 0; i < chunk.length; i++) {
      out += this.#step(chunk[i]!);
    }
    return out;
  }

  flush(): string {
    let out = "";
    if (this.#fenceOpenLine) {
      const pending = this.#fenceOpenLine;
      this.#fenceOpenLine = "";
      if (!this.#hasVisible && /^[ \t]*\r?$/.test(pending)) {
        this.#leadingWs += pending;
      } else {
        out += this.#emitVisible(pending);
      }
    }
    if (this.#pendingTag) {
      const pending = this.#pendingTag;
      this.#pendingTag = "";
      out += this.#emitVisible(pending);
    }
    if (this.#openTag !== null) {
      const raw = this.#thinkBuf;
      this.#openTag = null;
      this.#thinkBuf = "";
      out += this.#emitVisible(raw);
    }
    if (!this.#hasVisible && this.#leadingWs && !this.#strippedLeading) {
      out += this.#leadingWs;
      this.#leadingWs = "";
    }
    this.#leadingWs = "";
    this.#inlineCode = 0;
    this.#backticks = 0;
    this.#inlineLineWs = false;
    return out;
  }

  #step(ch: string): string {
    // Inside a Markdown fenced code block: pass everything through verbatim until a matching closing fence line.
    if (this.#fence) {
      if (ch === "\n") {
        const line = this.#fenceCloseLine.endsWith("\r") ? this.#fenceCloseLine.slice(0, -1) : this.#fenceCloseLine;
        this.#fenceCloseLine = "";
        if (isClosingFence(line, this.#fence)) this.#fence = null;
        this.#atLineStart = true;
      } else {
        if (this.#fenceCloseLine.length <= Math.max(128, this.#fence.len + 16)) this.#fenceCloseLine += ch;
        this.#atLineStart = false;
      }
      return this.#emitVisible(ch);
    }

    // Inside a leaked `<thinking>` / `<thought>` block: buffer until the matching closing tag arrives.
    if (this.#openTag !== null) {
      this.#thinkBuf += ch;
      const closeTag = `</${this.#openTag}>`;
      if (this.#thinkBuf.length >= closeTag.length && this.#thinkBuf.slice(-closeTag.length).toLowerCase() === closeTag) {
        this.#openTag = null;
        this.#thinkBuf = "";
        if (!this.#hasVisible) {
          this.#leadingWs = "";
          this.#strippedLeading = true;
          this.#atLineStart = true;
        } else if (this.#endedWithNewline) {
          this.#skipLeadingNewlines = true;
          this.#atLineStart = true;
        }
        return "";
      }
      if (this.#thinkBuf.length > MAX_THINK_BUFFER) {
        const raw = this.#thinkBuf;
        this.#openTag = null;
        this.#thinkBuf = "";
        this.#skipLeadingNewlines = false;
        this.#inlineCode = 0;
        this.#backticks = 0;
        this.#inlineLineWs = false;
        this.#atLineStart = ch === "\n";
        return this.#emitVisible(raw);
      }
      return "";
    }

    // Track Markdown inline backtick spans (`...`) outside fenced code blocks so `<thinking>` in prose code is never stripped.
    if (this.#inlineCode > 0 || this.#backticks > 0) {
      if (ch === "`") {
        this.#backticks++;
        this.#inlineLineWs = false;
        this.#atLineStart = false;
        return this.#emitVisible(ch);
      }
      if (this.#backticks > 0) {
        if (this.#inlineCode === 0) {
          this.#inlineCode = this.#backticks;
          this.#inlineLineWs = false;
        } else if (this.#backticks === this.#inlineCode) {
          this.#inlineCode = 0;
          this.#inlineLineWs = false;
        }
        this.#backticks = 0;
      }
      if (this.#inlineCode > 0) {
        if (ch === "\n") {
          if (this.#inlineLineWs) {
            this.#inlineCode = 0;
            this.#inlineLineWs = false;
          } else {
            this.#inlineLineWs = true;
          }
          this.#atLineStart = true;
          return this.#emitVisible(ch);
        }
        if (ch !== " " && ch !== "\t" && ch !== "\r") this.#inlineLineWs = false;
        this.#atLineStart = false;
        return this.#emitVisible(ch);
      }
      // Inline code just closed before `ch`: fall through so `ch` is processed normally.
    }

    let out = "";

    // Matching a potential `<thinking>` / `<thought>` opening tag across chunk boundaries.
    if (this.#pendingTag) {
      const candidate = this.#pendingTag + ch;
      const lower = candidate.toLowerCase();
      if (lower === "<thinking>" || lower === "<thought>") {
        this.#openTag = lower === "<thinking>" ? "thinking" : "thought";
        this.#thinkBuf = candidate;
        this.#pendingTag = "";
        return out;
      }
      if (OPEN_TAGS.some((tag) => tag.startsWith(lower))) {
        this.#pendingTag = candidate;
        return out;
      }
      const flushed = this.#pendingTag;
      this.#pendingTag = "";
      out += this.#emitVisible(flushed);
      this.#atLineStart = false;
      // Fall through so `ch` itself (e.g. a second `<`, backtick, or `\n`) is processed normally.
    }

    // Candidate Markdown fenced code block opener at the start of a line.
    if (this.#atLineStart) {
      if (ch === "\n") {
        if (this.#fenceOpenLine) {
          const line = this.#fenceOpenLine;
          this.#fenceOpenLine = "";
          const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
          const match = FENCE_OPEN.exec(clean);
          if (match) {
            const rest = match[2]!;
            const char = rest[0] as "`" | "~";
            let len = 0;
            while (rest[len] === char) len++;
            this.#fence = { char, len };
            this.#fenceCloseLine = "";
            this.#skipLeadingNewlines = false;
            return out + this.#emitVisible(`${line}\n`);
          }
          if (!this.#hasVisible && /^[ \t]*\r?$/.test(line)) {
            this.#leadingWs += `${line}\n`;
            return out;
          }
          this.#skipLeadingNewlines = false;
          this.#updateInlineCode(`${line}\n`);
          return out + this.#emitVisible(`${line}\n`);
        }
      } else {
        const candidate = this.#fenceOpenLine + ch;
        if (candidate.length <= MAX_FENCE_OPEN_LINE && FENCE_PREFIX.test(candidate)) {
          this.#fenceOpenLine = candidate;
          return out;
        }
        if (this.#fenceOpenLine) {
          const flushed = this.#fenceOpenLine;
          this.#fenceOpenLine = "";
          if (!this.#hasVisible && /^[ \t]*\r?$/.test(flushed)) {
            this.#leadingWs += flushed;
          } else {
            this.#skipLeadingNewlines = false;
            this.#updateInlineCode(flushed);
            out += this.#emitVisible(flushed);
            if (this.#inlineCode > 0 || this.#backticks > 0) {
              return out + this.#step(ch);
            }
          }
        }
      }
    }

    if (this.#skipLeadingNewlines) {
      if (ch === "\r" || ch === "\n") {
        if (ch === "\n") this.#atLineStart = true;
        return out;
      }
      this.#skipLeadingNewlines = false;
    }

    if (!this.#hasVisible && (ch === " " || ch === "\t" || ch === "\r" || ch === "\n")) {
      this.#leadingWs += ch;
      if (ch === "\n") this.#atLineStart = true;
      return out;
    }

    if (ch === "`") {
      this.#backticks = 1;
      this.#inlineLineWs = false;
      this.#atLineStart = false;
      return out + this.#emitVisible(ch);
    }

    if (ch === "<") {
      this.#pendingTag = "<";
      this.#atLineStart = false;
      return out;
    }

    this.#atLineStart = ch === "\n";
    return out + this.#emitVisible(ch);
  }

  #updateInlineCode(text: string): void {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (ch === "`") {
        this.#backticks++;
        this.#inlineLineWs = false;
        continue;
      }
      if (this.#backticks > 0) {
        if (this.#inlineCode === 0) {
          this.#inlineCode = this.#backticks;
          this.#inlineLineWs = false;
        } else if (this.#backticks === this.#inlineCode) {
          this.#inlineCode = 0;
          this.#inlineLineWs = false;
        }
        this.#backticks = 0;
      }
      if (this.#inlineCode > 0) {
        if (ch === "\n") {
          if (this.#inlineLineWs) {
            this.#inlineCode = 0;
            this.#inlineLineWs = false;
          } else {
            this.#inlineLineWs = true;
          }
        } else if (ch !== " " && ch !== "\t" && ch !== "\r") {
          this.#inlineLineWs = false;
        }
      }
    }
  }

  #emitVisible(text: string): string {
    if (!text) return "";
    let prefix = "";
    if (!this.#hasVisible) {
      if (!this.#strippedLeading && this.#leadingWs) prefix = this.#leadingWs;
      this.#leadingWs = "";
      this.#strippedLeading = false;
      this.#hasVisible = true;
    }
    const emitted = prefix + text;
    this.#endedWithNewline = emitted.endsWith("\n");
    return emitted;
  }
}

function isClosingFence(line: string, fence: Fence): boolean {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  let count = 0;
  while (line[i] === fence.char) {
    i++;
    count++;
  }
  if (count < fence.len) return false;
  while (i < line.length) {
    if (line[i] !== " " && line[i] !== "\t") return false;
    i++;
  }
  return true;
}

/** Strips leaked `<thinking>...</thinking>` and `<thought>...</thought>` blocks outside fenced code blocks and inline code spans. */
export function stripThinking(text: string): string {
  const stripper = new ThinkingStripper();
  return stripper.push(text) + stripper.flush();
}
