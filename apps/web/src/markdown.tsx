// The little Markdown agents write in chat replies: paragraphs, lists, headings, code blocks, `code`, **bold**
// and http(s) links. Built as React elements, never as HTML, so a reply can't put markup in the page. Anything
// else stays as the text it is. Half-written replies (streaming) render as far as they go.
import { Fragment, type ReactNode } from "react";

type Block = { kind: "p" | "h"; lines: string[] } | { kind: "ul" | "ol"; items: string[] } | { kind: "code"; lines: string[] };

function blocks(text: string): Block[] {
  const list: Block[] = [];
  let fence: Block | undefined;
  for (const line of text.split("\n")) {
    if (fence) {
      if (/^\s*```/.test(line)) fence = undefined;
      else (fence as { lines: string[] }).lines.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) {
      fence = { kind: "code", lines: [] };
      list.push(fence);
      continue;
    }
    const last = list.at(-1);
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (!line.trim()) list.push({ kind: "p", lines: [] });
    else if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      const item = (bullet ?? numbered)![1]!;
      if (last?.kind === kind) last.items.push(item);
      else list.push({ kind, items: [item] });
    } else if (heading) list.push({ kind: "h", lines: [heading[1]!] });
    // A line under a list item continues it.
    else if ((last?.kind === "ul" || last?.kind === "ol") && /^\s+\S/.test(line)) last.items[last.items.length - 1] += ` ${line.trim()}`;
    else if (last?.kind === "p") last.lines.push(line);
    else list.push({ kind: "p", lines: [line] });
  }
  return list.filter((block) => block.kind === "code" || ("lines" in block ? block.lines.length > 0 : block.items.length > 0));
}

/** `code`, **bold** and [text](https://…) in one line. */
function inline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > at) parts.push(text.slice(at, match.index));
    const key = match.index;
    if (match[1] !== undefined)
      parts.push(
        <code key={key}>
          {match[1]}
        </code>,
      );
    else if (match[2] !== undefined)
      parts.push(
        <strong key={key}>
          {match[2]}
        </strong>,
      );
    else
      parts.push(
        <a key={key} href={match[4]} target="_blank" rel="noreferrer">
          {match[3]}
        </a>,
      );
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

const lines = (list: string[]) =>
  list.map((line, index) => (
    <Fragment key={index}>
      {index > 0 && <br />}
      {inline(line)}
    </Fragment>
  ));

export function Markdown({ text }: { text: string }) {
  return (
    // OhMyGame's markdown-content styles the plain elements.
    <div className="markdown-content">
      {blocks(text).map((block, index) =>
        block.kind === "code" ? (
          <pre key={index}>
            <code>{block.lines.join("\n")}</code>
          </pre>
        ) : block.kind === "ul" || block.kind === "ol" ? (
          (() => {
            const List = block.kind;
            return (
              <List key={index}>
                {block.items.map((item, at) => (
                  <li key={at}>{inline(item)}</li>
                ))}
              </List>
            );
          })()
        ) : block.kind === "h" ? (
          <h3 key={index}>{lines(block.lines)}</h3>
        ) : (
          <p key={index}>{lines((block as { lines: string[] }).lines)}</p>
        ),
      )}
    </div>
  );
}
