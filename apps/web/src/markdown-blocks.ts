// Pure block-level Markdown parser for chat replies and documents (markdown.tsx).

export type ListItem = { lines: string[]; children: ListBlock[] };
export type ListBlock = { kind: "ul" | "ol"; start?: number; items: ListItem[] };

export type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "h"; lines: string[]; level: number }
  | ListBlock
  | { kind: "code"; lang?: string; lines: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "hr" }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "directive"; name: "browser-complete"; title: string };

const BROWSER_COMPLETE_DIRECTIVE = /^\s*::browser-complete\{title="((?:[^"\\]|\\.)*)"\}\s*$/;

function parseChatDirective(line: string): Extract<Block, { kind: "directive" }> | undefined {
  const match = BROWSER_COMPLETE_DIRECTIVE.exec(line);
  if (!match) return undefined;
  const title = match[1]!.replace(/\\(["\\])/g, "$1").trim();
  return title ? { kind: "directive", name: "browser-complete", title } : undefined;
}

/** Strips standalone Codex chat directives (such as `::browser-complete{title="..."}`) outside code fences for copying. */
export function stripChatDirectives(text: string): string {
  let inFence = false;
  let removed = false;
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (inFence) {
      if (/^\s*```/.test(line)) inFence = false;
      kept.push(line);
      continue;
    }
    if (/^\s*```[\w.+-]*\s*$/.test(line)) {
      inFence = true;
      kept.push(line);
      continue;
    }
    if (parseChatDirective(line)) {
      removed = true;
      continue;
    }
    kept.push(line);
  }
  if (!removed) return text;
  return kept.join("\n").replace(/^\n+|\n+$/g, "");
}

function indentOf(raw: string): number {
  let width = 0;
  for (const ch of raw) width += ch === "\t" ? 2 : 1;
  return width;
}

function parseTableRow(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return undefined;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|").map((cell) => cell.trim());
  return cells.length >= 2 ? cells : undefined;
}

const isTableDivider = (line: string): boolean => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);

export function blocks(text: string, options?: { directives?: boolean }): Block[] {
  const list: Block[] = [];
  const listStack: { block: ListBlock; indent: number }[] = [];
  let fence: Extract<Block, { kind: "code" }> | undefined;
  let blankPending = false;
  const rawLines = text.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (fence) {
      if (/^\s*```/.test(line)) fence = undefined;
      else fence.lines.push(line);
      continue;
    }
    const openFence = /^\s*```([\w.+-]*)\s*$/.exec(line);
    if (openFence) {
      listStack.length = 0;
      blankPending = false;
      fence = { kind: "code", ...(openFence[1] ? { lang: openFence[1] } : {}), lines: [] };
      list.push(fence);
      continue;
    }
    if (!line.trim()) {
      blankPending = true;
      continue;
    }
    const directive = options?.directives ? parseChatDirective(line) : undefined;
    if (directive) {
      listStack.length = 0;
      blankPending = false;
      list.push(directive);
      continue;
    }
    const last = list.at(-1);
    const hr = /^\s*(?:[-*_]\s*){3,}$/.test(line);
    const bullet = hr ? null : /^([ \t]*)[-*•]\s+(.*)$/.exec(line);
    const numbered = hr ? null : /^([ \t]*)(\d+)[.)]\s+(.*)$/.exec(line);
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    const quote = /^\s*>\s?(.*)$/.exec(line);
    const tableHeaders = i + 1 < rawLines.length && isTableDivider(rawLines[i + 1]!) ? parseTableRow(line) : undefined;
    if (tableHeaders) {
      listStack.length = 0;
      blankPending = false;
      i++;
      const rows: string[][] = [];
      while (i + 1 < rawLines.length) {
        const nextRow = parseTableRow(rawLines[i + 1]!);
        if (!nextRow) break;
        rows.push(nextRow);
        i++;
      }
      list.push({ kind: "table", headers: tableHeaders, rows });
    } else if (hr) {
      listStack.length = 0;
      blankPending = false;
      list.push({ kind: "hr" });
    } else if (quote) {
      listStack.length = 0;
      if (!blankPending && last?.kind === "quote") last.lines.push(quote[1]!);
      else list.push({ kind: "quote", lines: [quote[1]!] });
      blankPending = false;
    } else if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      const indent = indentOf((bullet ? bullet[1] : numbered![1])!);
      const start = numbered ? Number(numbered[2]) : undefined;
      const itemText = (bullet ? bullet[2] : numbered![3])!;
      const item: ListItem = { lines: [itemText], children: [] };
      const makeList = (): ListBlock => ({ kind, ...(kind === "ol" && start !== undefined && start !== 1 ? { start } : {}), items: [item] });
      const top = listStack.at(-1);
      if (top && indent > top.indent && top.block.items.length > 0) {
        const child = makeList();
        top.block.items.at(-1)!.children.push(child);
        listStack.push({ block: child, indent });
      } else {
        while (listStack.length > 0 && indent < listStack.at(-1)!.indent) listStack.pop();
        const current = listStack.at(-1);
        if (current && current.block.kind === kind) {
          current.block.items.push(item);
        } else {
          if (current) listStack.pop();
          const parent = listStack.at(-1);
          const next = makeList();
          if (parent && parent.block.items.length > 0) parent.block.items.at(-1)!.children.push(next);
          else list.push(next);
          listStack.push({ block: next, indent });
        }
      }
      blankPending = false;
    } else if (heading) {
      listStack.length = 0;
      blankPending = false;
      list.push({ kind: "h", lines: [heading[2]!], level: heading[1]!.length });
    } else if (listStack.length > 0 && /^[ \t]+\S/.test(line)) {
      // An indented line under a list item continues that item (joining on the same line unless separated by a blank line).
      const lineIndent = indentOf(/^([ \t]*)/.exec(line)![1]!);
      while (listStack.length > 1 && lineIndent <= listStack.at(-1)!.indent) listStack.pop();
      const target = listStack.at(-1)!.block.items.at(-1)!;
      if (blankPending) target.lines.push(line.trim());
      else target.lines[target.lines.length - 1] += ` ${line.trim()}`;
      blankPending = false;
    } else {
      listStack.length = 0;
      if (!blankPending && last?.kind === "p") last.lines.push(line);
      else list.push({ kind: "p", lines: [line] });
      blankPending = false;
    }
  }
  return list;
}
