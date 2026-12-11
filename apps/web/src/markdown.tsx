// The little Markdown agents write in chat replies: paragraphs, lists, headings, code blocks, `code`, **bold**
// and links: http(s) ones open in a tab (right-click: in the project's Browser panel, or copy it), a project file's
// (`[ship](assets/ship.png)`) opens the file, as OhMyGame's replies open workspace files, and a project picture
// (`![hero](assets/hero.png)`) shows. Built as React elements, never as HTML, so a reply can't put markup in the page.
// Anything else stays as the text it is. Half-written replies (streaming) render as far as they go.
import { createContext, Fragment, memo, type ReactNode, useContext, useState } from "react";
import { copyText } from "./clipboard.ts";
import { t } from "./i18n.ts";
import { Check, Copy, ExternalLink, Globe2 } from "./icons.ts";
import { fileUrl } from "./engine.ts";
import { within } from "./paths.ts";
import { ContextMenu } from "./ui/index.ts";

/** In a project: opens a web address in its Browser panel. */
export const Browse = createContext<((url: string) => void) | undefined>(undefined);

function WebLink({ href, children }: { href: string; children: ReactNode }) {
  const browse = useContext(Browse);
  return (
    <ContextMenu
      inline
      items={[
        ...(browse ? [{ label: t("browser.openHere"), icon: <Globe2 size="sm" />, onSelect: () => browse(href) }] : []),
        { label: t("browser.openOutside"), icon: <ExternalLink size="sm" />, onSelect: () => void window.open(href, "_blank", "noreferrer") },
        { label: t("browser.copyAddress"), icon: <Copy size="sm" />, onSelect: () => void copyText(href) },
      ]}
    >
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    </ContextMenu>
  );
}

type Block = { kind: "p"; lines: string[] } | { kind: "h"; lines: string[]; level: number } | { kind: "ul" | "ol"; items: string[] } | { kind: "code"; lines: string[] };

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
    const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
    if (!line.trim()) list.push({ kind: "p", lines: [] });
    else if (bullet || numbered) {
      const kind = bullet ? "ul" : "ol";
      const item = (bullet ?? numbered)![1]!;
      if (last?.kind === kind) last.items.push(item);
      else list.push({ kind, items: [item] });
    } else if (heading) list.push({ kind: "h", lines: [heading[2]!], level: heading[1]!.length });
    // A line under a list item continues it.
    else if ((last?.kind === "ul" || last?.kind === "ol") && /^\s+\S/.test(line)) last.items[last.items.length - 1] += ` ${line.trim()}`;
    else if (last?.kind === "p") last.lines.push(line);
    else list.push({ kind: "p", lines: [line] });
  }
  return list.filter((block) => block.kind === "code" || ("lines" in block ? block.lines.length > 0 : block.items.length > 0));
}

/** A link's file in the project, relative to it: not a URL, not outside the project. */
export function projectFile(target: string, root?: string): string | undefined {
  let file = target.replace(/^<|>$/g, "").replace(/[#?].*$/, "");
  try {
    file = decodeURIComponent(file);
  } catch {}
  if (file.startsWith("file://")) file = file.slice(7);
  if (root) file = within(root, file) ?? file;
  file = file.replace(/^\.\//, "");
  if (!file || /^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith("/") || file.split("/").includes("..")) return undefined;
  return file;
}

type Files = { root?: string; open?: (file: string) => void };

/** Finds the closing `**` for a bold span starting at `from`, skipping inline `code` spans. */
function findBoldEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close > i + 1) {
        i = close;
        continue;
      }
    }
    if (text[i] === "*" && text[i + 1] === "*" && i > from) return i;
  }
  return -1;
}

/** `code`, **bold**, [text](https://… or a project file) and ![a project picture](its path) in one line. */
function inline(text: string, files: Files, inStrong = false): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = inStrong ? /`([^`]+)`|(!?)\[([^\]]*)\]\((<[^>]+>|[^\s)]+)\)/g : /`([^`]+)`|\*\*|(!?)\[([^\]]*)\]\((<[^>]+>|[^\s)]+)\)/g;
  let at = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const key = match.index;
    if (!inStrong && match[0] === "**") {
      const end = findBoldEnd(text, key + 2);
      if (end < 0) continue;
      if (key > at) parts.push(text.slice(at, key));
      parts.push(
        <strong key={key}>
          {inline(text.slice(key + 2, end), files, true)}
        </strong>,
      );
      at = end + 2;
      pattern.lastIndex = at;
      continue;
    }
    if (key > at) parts.push(text.slice(at, key));
    const code = match[1];
    const bang = match[2];
    const label = match[3];
    const href = match[4];
    if (code !== undefined)
      parts.push(
        <code key={key}>
          {code}
        </code>,
      );
    else if (bang) {
      // Only the project's own pictures: one from the web would tell its site the page was read.
      const file = files.root ? projectFile(href!, files.root) : undefined;
      parts.push(file ? <img key={key} src={fileUrl(files.root!, file)} alt={label} loading="lazy" /> : match[0]);
    } else if (!label) parts.push(match[0]);
    else if (/^https?:\/\//.test(href!))
      parts.push(
        <WebLink key={key} href={href!}>
          {label}
        </WebLink>,
      );
    else {
      const file = files.open ? projectFile(href!, files.root) : undefined;
      parts.push(
        file ? (
          <a
            key={key}
            href={`#${file}`}
            title={file}
            onClick={(event) => {
              event.preventDefault();
              files.open!(file);
            }}
          >
            {label}
          </a>
        ) : (
          match[0]
        ),
      );
    }
    at = key + match[0].length;
  }
  if (at < text.length) parts.push(text.slice(at));
  return parts;
}

function CodeBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="markdown-code-block">
      <pre>
        <code>{text}</code>
      </pre>
      <button
        type="button"
        className="markdown-code-copy"
        aria-label={t(copied ? "common.copied" : "common.copy")}
        title={t(copied ? "common.copied" : "common.copy")}
        onClick={() =>
          void copyText(text).then((done) => {
            if (!done) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? <Check size="xs" /> : <Copy size="xs" />}
      </button>
    </div>
  );
}

const lines = (list: string[], files: Files) =>
  list.map((line, index) => (
    <Fragment key={index}>
      {index > 0 && <br />}
      {inline(line, files)}
    </Fragment>
  ));

/**
 * `root` and `onFile`: links to the project's files open them; without, they stay text. `levels`: headings keep their
 * level (h1 to h3), for a document read whole; otherwise each is a plain h3, as a chat reply's.
 */
export const Markdown = memo(function Markdown({ text, root, onFile, levels }: { text: string; root?: string; onFile?: (file: string) => void; levels?: boolean }) {
  const files: Files = { root, open: onFile };
  return (
    // OhMyGame's markdown-content styles the plain elements.
    <div className="markdown-content">
      {blocks(text).map((block, index) =>
        block.kind === "code" ? (
          <CodeBlock key={index} text={block.lines.join("\n")} />
        ) : block.kind === "ul" || block.kind === "ol" ? (
          (() => {
            const List = block.kind;
            return (
              <List key={index}>
                {block.items.map((item, at) => (
                  <li key={at}>{inline(item, files)}</li>
                ))}
              </List>
            );
          })()
        ) : block.kind === "h" ? (
          (() => {
            const Heading = levels ? (`h${Math.min(block.level, 3)}` as "h1" | "h2" | "h3") : "h3";
            return <Heading key={index}>{lines(block.lines, files)}</Heading>;
          })()
        ) : (
          <p key={index}>{lines((block as { lines: string[] }).lines, files)}</p>
        ),
      )}
    </div>
  );
});
