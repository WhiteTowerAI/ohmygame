// The little Markdown agents write in chat replies: paragraphs, lists, headings, code blocks, `code`, **bold**
// and links: http(s) ones open in a tab (right-click: open in browser, or copy it), a project file's
// (`[ship](assets/ship.png)`) opens the file, as OhMyGame's replies open workspace files, and a project picture
// (`![hero](assets/hero.png)`) shows. Built as React elements, never as HTML, so a reply can't put markup in the page.
// Anything else stays as the text it is. Half-written replies (streaming) render as far as they go.
import { Fragment, memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { copyText, useCopied } from "./clipboard.ts";
import { t } from "./i18n.ts";
import { Check, Code2, Copy, ExternalLink, Globe2, Play } from "./icons.ts";
import { fileUrl } from "./engine.ts";
import { type Block, blocks, type ListBlock } from "./markdown-blocks.ts";
import { type InlineNode, parseInline, splitPlainTextUrls } from "./markdown-inline.ts";
import { projectFile } from "./paths.ts";
import { MermaidBlock } from "./mermaid.tsx";
import { ContextMenu, useToast } from "./ui/index.ts";

/** How a fenced block's language reads in its header; anything else shows as written. */
const CODE_LANGUAGE_NAMES: Record<string, string> = {
  bash: "Shell",
  c: "C",
  cpp: "C++",
  "c++": "C++",
  cs: "C#",
  csharp: "C#",
  css: "CSS",
  diff: "Diff",
  gd: "GDScript",
  gdscript: "GDScript",
  glsl: "GLSL",
  go: "Go",
  hlsl: "HLSL",
  html: "HTML",
  java: "Java",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  jsx: "JSX",
  kotlin: "Kotlin",
  lua: "Lua",
  markdown: "Markdown",
  md: "Markdown",
  mermaid: "Mermaid",
  php: "PHP",
  py: "Python",
  python: "Python",
  rb: "Ruby",
  ruby: "Ruby",
  rs: "Rust",
  rust: "Rust",
  sh: "Shell",
  shell: "Shell",
  sql: "SQL",
  swift: "Swift",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TSX",
  typescript: "TypeScript",
  wgsl: "WGSL",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
  zsh: "Shell",
};

/** Readable header label for a fenced code block language tag. */
export function codeLanguageLabel(lang: string): string {
  return CODE_LANGUAGE_NAMES[lang.toLowerCase()] ?? lang;
}

function WebLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  const toast = useToast();
  return (
    <ContextMenu
      inline
      items={[
        { label: t("link.openOutside"), icon: <ExternalLink size="sm" />, onSelect: () => void window.open(href, "_blank", "noreferrer") },
        {
          label: t("link.copyAddress"),
          icon: <Copy size="sm" />,
          onSelect: () => {
            void copyText(href).then((ok) => {
              if (!ok) toast({ title: t("common.copyFailed"), tone: "danger" });
            });
          },
        },
      ]}
    >
      <a className={className} href={href} title={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    </ContextMenu>
  );
}

/** Renders plain terminal/tool output with detected `http(s)` and loopback `host:port` URLs linked inline. */
export function PlainTextWithLinks({ text }: { text: string }) {
  const parts = useMemo(() => splitPlainTextUrls(text), [text]);
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "webLink" ? (
          <WebLink key={index} className="tool-output-link" href={part.href}>
            {part.text}
          </WebLink>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

function ProjectHtmlLink({ file, onOpen, onPreview, children }: { file: string; onOpen: (file: string) => void; onPreview: () => void; children: ReactNode }) {
  const toast = useToast();
  return (
    <ContextMenu
      inline
      items={[
        { label: t("files.previewInGame"), icon: <Play size="sm" />, onSelect: onPreview },
        { label: t("files.openInCode"), icon: <Code2 size="sm" />, onSelect: () => onOpen(file) },
        "separator",
        {
          label: t("files.copyPath"),
          icon: <Copy size="sm" />,
          onSelect: () => {
            void copyText(file).then((ok) => {
              toast(ok ? { title: t("common.copied") } : { title: t("common.copyFailed"), tone: "danger" });
            });
          },
        },
      ]}
    >
      <a
        href={`#${file}`}
        title={file}
        onClick={(event) => {
          event.preventDefault();
          onOpen(file);
        }}
      >
        {children}
      </a>
    </ContextMenu>
  );
}

/** Project image embedded in Markdown; degrades to the filename instead of a broken-image icon if the file was moved or deleted. */
function MarkdownImage({ root, file, alt, onOpen }: { root: string; file: string; alt: string; onOpen?: (file: string) => void }) {
  const [failed, setFailed] = useState(false);
  const src = fileUrl(root, file);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  if (failed) {
    const label = alt || file.split("/").at(-1) || file;
    return <code title={file}>{label}</code>;
  }
  const img = <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />;
  return onOpen ? (
    <button type="button" className="markdown-image-open" onClick={() => onOpen(file)} aria-label={alt || file}>
      {img}
    </button>
  ) : (
    img
  );
}

type Files = { root?: string; baseDir?: string; knownFiles?: ReadonlySet<string>; open?: (file: string) => void; previewHtml?: (file: string) => (() => void) | undefined };

function renderInlineNodes(nodes: InlineNode[], files: Files, inLink = false): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text":
        return node.text;
      case "code":
        return <code key={index}>{node.text}</code>;
      case "strong":
        return <strong key={index}>{renderInlineNodes(node.children, files, inLink)}</strong>;
      case "em":
        return <em key={index}>{renderInlineNodes(node.children, files, inLink)}</em>;
      case "del":
        return <del key={index}>{renderInlineNodes(node.children, files, inLink)}</del>;
      case "webLink":
        return (
          <WebLink key={index} href={node.href}>
            {renderInlineNodes(node.children, files, true)}
          </WebLink>
        );
      case "image": {
        // Only the project's own pictures: one from the web would tell its site the page was read.
        const file = files.root ? projectFile(node.target, files.root, files.baseDir, files.knownFiles) : undefined;
        return file ? <MarkdownImage key={index} root={files.root!} file={file} alt={node.alt} onOpen={inLink ? undefined : files.open} /> : node.raw;
      }
      case "link": {
        const file = files.open ? projectFile(node.target, files.root, files.baseDir, files.knownFiles) : undefined;
        if (!file) return node.raw;
        const preview = files.previewHtml?.(file);
        if (preview) {
          return (
            <ProjectHtmlLink key={index} file={file} onOpen={files.open!} onPreview={preview}>
              {renderInlineNodes(node.children, files, true)}
            </ProjectHtmlLink>
          );
        }
        return (
          <a
            key={index}
            href={`#${file}`}
            title={file}
            onClick={(event) => {
              event.preventDefault();
              files.open!(file);
            }}
          >
            {renderInlineNodes(node.children, files, true)}
          </a>
        );
      }
    }
  });
}

/** `code`, **bold**, *italic*, ~~strike~~, links (including `<https://…>` and bare URLs), and project images in one line. */
function inline(text: string, files: Files): ReactNode[] {
  return renderInlineNodes(parseInline(text), files);
}

function CodeBlock({ text, lang }: { text: string; lang?: string }) {
  if (lang?.toLowerCase() === "mermaid") return <MermaidBlock text={text} />;
  const { copied, copy } = useCopied();
  const toast = useToast();
  const copyCode = () => {
    void copy(text).then((ok) => {
      if (!ok) toast({ title: t("common.copyFailed"), tone: "danger" });
    });
  };
  const copyButton = (
    <button
      type="button"
      className={`markdown-code-copy${copied ? " is-copied" : ""}`}
      aria-label={t(copied ? "common.copied" : "common.copy")}
      title={t(copied ? "common.copied" : "common.copy")}
      onClick={copyCode}
    >
      {copied ? <Check size="xs" /> : <Copy size="xs" />}
    </button>
  );
  return (
    <div className={`markdown-code-block${lang ? " has-header" : ""}`}>
      {lang ? (
        <div className="markdown-code-header">
          <span>{codeLanguageLabel(lang)}</span>
          {copyButton}
        </div>
      ) : null}
      <pre>
        <code>{text}</code>
      </pre>
      {!lang ? copyButton : null}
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

function renderList(block: ListBlock, files: Files, key: number): ReactNode {
  const List = block.kind;
  return (
    <List key={key} {...(block.kind === "ol" && block.start !== undefined && block.start !== 1 ? { start: block.start } : {})}>
      {block.items.map((item, at) => (
        <li key={at}>
          {lines(item.lines, files)}
          {item.children.map((child, childIndex) => renderList(child, files, childIndex))}
        </li>
      ))}
    </List>
  );
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameList(a: ListBlock, b: ListBlock): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.start !== b.start || a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const left = a.items[i]!;
    const right = b.items[i]!;
    if (!sameStrings(left.lines, right.lines) || left.children.length !== right.children.length) return false;
    for (let j = 0; j < left.children.length; j++) if (!sameList(left.children[j]!, right.children[j]!)) return false;
  }
  return true;
}

function sameBlock(a: Block, b: Block): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "hr":
      return true;
    case "directive": {
      const other = b as Extract<Block, { kind: "directive" }>;
      return a.name === other.name && a.title === other.title;
    }
    case "p":
    case "quote":
      return sameStrings(a.lines, (b as Extract<Block, { kind: "p" | "quote" }>).lines);
    case "h": {
      const other = b as Extract<Block, { kind: "h" }>;
      return a.level === other.level && sameStrings(a.lines, other.lines);
    }
    case "code": {
      const other = b as Extract<Block, { kind: "code" }>;
      return a.lang === other.lang && sameStrings(a.lines, other.lines);
    }
    case "ul":
    case "ol":
      return sameList(a, b as ListBlock);
    case "table": {
      const other = b as Extract<Block, { kind: "table" }>;
      if (!sameStrings(a.headers, other.headers) || a.rows.length !== other.rows.length) return false;
      for (let i = 0; i < a.rows.length; i++) if (!sameStrings(a.rows[i]!, other.rows[i]!)) return false;
      return true;
    }
  }
}

interface MarkdownBlockProps {
  block: Block;
  root?: string;
  baseDir?: string;
  knownFiles?: ReadonlySet<string>;
  onFile?: (file: string) => void;
  previewHtml?: (file: string) => (() => void) | undefined;
  levels?: boolean;
}

/** Memoized per-block renderer so streaming replies only re-parse inline syntax and reconcile the trailing block. */
const MarkdownBlock = memo(
  function MarkdownBlock({ block, root, baseDir, knownFiles, onFile, previewHtml, levels }: MarkdownBlockProps) {
    const files: Files = { root, baseDir, knownFiles, open: onFile, previewHtml };
    if (block.kind === "code") return <CodeBlock text={block.lines.join("\n")} lang={block.lang} />;
    if (block.kind === "hr") return <hr />;
    if (block.kind === "directive") {
      return (
        <div className="markdown-directive" role="status">
          <Globe2 size="xs" aria-hidden="true" />
          <span>{block.title}</span>
        </div>
      );
    }
    if (block.kind === "quote")
      return (
        <blockquote>
          <p>{lines(block.lines, files)}</p>
        </blockquote>
      );
    if (block.kind === "table")
      return (
        <div className="markdown-table-wrap">
          <table>
            <thead>
              <tr>
                {block.headers.map((cell, col) => (
                  <th key={col}>{inline(cell, files)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {block.headers.map((_, col) => (
                    <td key={col}>{inline(row[col] ?? "", files)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    if (block.kind === "ul" || block.kind === "ol") return renderList(block, files, 0);
    if (block.kind === "h") {
      const Heading = levels
        ? (`h${Math.min(block.level, 4)}` as "h1" | "h2" | "h3" | "h4")
        : block.level <= 2
          ? "h3"
          : "h4";
      return <Heading>{lines(block.lines, files)}</Heading>;
    }
    return <p>{lines((block as { lines: string[] }).lines, files)}</p>;
  },
  (prev, next) =>
    prev.root === next.root &&
    prev.baseDir === next.baseDir &&
    prev.knownFiles === next.knownFiles &&
    prev.onFile === next.onFile &&
    prev.previewHtml === next.previewHtml &&
    prev.levels === next.levels &&
    sameBlock(prev.block, next.block),
);

/**
 * `root` and `onFile`: links to the project's files open them; without, they stay text. `baseDir`: folder of the
 * Markdown document inside `root` (e.g. `docs/`) so relative links and images resolve against it. `levels`: headings
 * keep their level (h1 to h4), for a document read whole; otherwise h1–h2 render as h3 and h3+ as h4 so chat replies
 * keep a two-tier visual hierarchy without colliding with page headings.
 */
export const Markdown = memo(function Markdown({
  text,
  root,
  baseDir,
  knownFiles,
  onFile,
  previewHtml,
  levels,
  directives,
}: {
  text: string;
  root?: string;
  baseDir?: string;
  knownFiles?: ReadonlySet<string>;
  onFile?: (file: string) => void;
  previewHtml?: (file: string) => (() => void) | undefined;
  levels?: boolean;
  directives?: boolean;
}) {
  const parsed = useMemo(() => blocks(text, directives ? { directives: true } : undefined), [text, directives]);
  return (
    // OhMyGame's markdown-content styles the plain elements.
    <div className="markdown-content">
      {parsed.map((block, index) => (
        <MarkdownBlock key={index} block={block} root={root} baseDir={baseDir} knownFiles={knownFiles} onFile={onFile} previewHtml={previewHtml} levels={levels} />
      ))}
    </div>
  );
});
