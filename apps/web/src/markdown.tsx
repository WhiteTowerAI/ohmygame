// The little Markdown agents write in chat replies: paragraphs, lists, headings, code blocks, `code`, **bold**
// and links: http(s) ones open in a tab (right-click: open in browser, or copy it), a project file's
// (`[ship](assets/ship.png)`) opens via its workspace representation (non-hyperlink action with entity context menu),
// and a project picture (`![hero](assets/hero.png)`) shows with copy/save actions. Built as React elements, never as
// HTML, so a reply can't put markup in the page. Anything else stays as the text it is. Half-written replies
// (streaming) render as far as they go.
import { Fragment, memo, type KeyboardEvent, type ReactNode, useEffect, useMemo, useState } from "react";
import { copyText, useCopied } from "./clipboard.ts";
import { download } from "./download.ts";
import { t } from "./i18n.ts";
import { Check, Code2, Copy, Download, ExternalLink, Eye, FolderOpen, Globe2 } from "./icons.ts";
import { fileUrl, isLocal, projectClient } from "./engine.ts";
import { useImageContextMenu } from "./image-viewer.tsx";
import { type Block, blocks, type ListBlock } from "./markdown-blocks.ts";
import { type InlineNode, parseInline, splitPlainTextUrls } from "./markdown-inline.ts";
import { isAppBundle, pathName, projectFile, projectFileTarget } from "./paths.ts";
import { IS_MAC } from "./preferences.ts";
import { ContextMenu, type MenuEntry, useToast } from "./ui/index.ts";

function copyPathEntry(file: string, toast: ReturnType<typeof useToast>): MenuEntry {
  return {
    label: t("files.copyPath"),
    icon: <Copy size="sm" />,
    onSelect: () => {
      void copyText(file).then((ok) => {
        toast(ok ? { title: t("common.copied") } : { title: t("common.copyFailed"), tone: "danger" });
      });
    },
  };
}

export interface ProjectFileLinkController {
  /** Primary action when the user activates a project file reference (with optional `?query`/`#hash` suffix). */
  open: (file: string, suffix?: string) => void;
  /** Entity context menu entries for a project file reference. */
  menu?: (file: string, suffix?: string) => readonly MenuEntry[];
}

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

export function WebLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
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

function ProjectFileLink({
  file,
  suffix,
  root,
  controller,
  onOpen,
  children,
}: {
  file: string;
  suffix?: string;
  root?: string;
  controller?: ProjectFileLinkController;
  onOpen?: (file: string) => void;
  children: ReactNode;
}) {
  const toast = useToast();
  const activate = () => {
    if (controller) controller.open(file, suffix);
    else onOpen?.(file);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate();
    }
  };
  const items = useMemo<readonly MenuEntry[]>(() => {
    if (controller?.menu) return controller.menu(file, suffix);
    const entries: MenuEntry[] = [{ label: t("files.openInCode"), icon: <Code2 size="sm" />, onSelect: () => (controller ? controller.open(file, suffix) : onOpen?.(file)) }];
    const extras: MenuEntry[] = [];
    if (root && !isAppBundle(file)) {
      extras.push({ label: t("files.download"), icon: <Download size="sm" />, onSelect: () => download(fileUrl(root, file), pathName(file)) });
    }
    extras.push(copyPathEntry(file, toast));
    if (root && isLocal()) {
      extras.push({
        label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"),
        icon: <FolderOpen size="sm" />,
        onSelect: () => {
          void projectClient(root)
            .run("file_open", { path: file, with: "reveal" })
            .catch((cause: unknown) => {
              const message = (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
              toast({ title: t("files.openFailed"), description: message, tone: "danger" });
            });
        },
      });
    }
    return [...entries, "separator", ...extras];
  }, [controller, file, onOpen, root, suffix, toast]);
  return (
    <ContextMenu inline items={items}>
      {/* No href: keeps inline text selection and wrapping while preventing WebView/browser hyperlink menus on synthetic hashes. */}
      <a
        role="button"
        tabIndex={0}
        className="markdown-file-link"
        title={suffix ? `${file}${suffix}` : file}
        onClick={(event) => {
          event.preventDefault();
          activate();
        }}
        onKeyDown={onKeyDown}
      >
        {children}
      </a>
    </ContextMenu>
  );
}

/** Project image embedded in Markdown; degrades to the filename instead of a broken-image icon if the file was moved or deleted. */
function MarkdownImage({ root, file, alt, onOpen, inLink = false }: { root: string; file: string; alt: string; onOpen?: (file: string) => void; inLink?: boolean }) {
  const [failed, setFailed] = useState(false);
  const toast = useToast();
  const src = fileUrl(root, file);
  const label = alt || pathName(file) || file;
  useEffect(() => {
    setFailed(false);
  }, [src]);
  const before = useMemo<MenuEntry[] | undefined>(
    () => (onOpen ? [{ label: t("files.preview"), icon: <Eye size="sm" />, onSelect: () => onOpen(file) }] : undefined),
    [file, onOpen],
  );
  const after = useMemo<MenuEntry[]>(() => [copyPathEntry(file, toast)], [file, toast]);
  const { onContextMenu, menu } = useImageContextMenu(src, pathName(file) || "image", {
    disabled: inLink,
    contained: true,
    copyDisabled: failed,
    before,
    after,
  });
  if (failed) {
    return <code title={file}>{label}</code>;
  }
  const img = <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} onContextMenu={onOpen ? undefined : onContextMenu} />;
  return (
    <>
      {onOpen ? (
        <button type="button" className="markdown-image-open" data-markdown-image={file} onClick={() => onOpen(file)} onContextMenu={onContextMenu} aria-label={label}>
          {img}
        </button>
      ) : (
        img
      )}
      {menu}
    </>
  );
}

type Files = { root?: string; baseDir?: string; knownFiles?: ReadonlySet<string>; open?: (file: string) => void; fileLinks?: ProjectFileLinkController };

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
        return file ? <MarkdownImage key={index} root={files.root!} file={file} alt={node.alt} onOpen={inLink ? undefined : files.open} inLink={inLink} /> : node.raw;
      }
      case "link": {
        const resolved = files.fileLinks || files.open ? projectFileTarget(node.target, files.root, files.baseDir, files.knownFiles) : undefined;
        if (!resolved) return node.raw;
        return (
          <ProjectFileLink key={index} file={resolved.file} suffix={resolved.suffix} root={files.root} controller={files.fileLinks} onOpen={files.open}>
            {renderInlineNodes(node.children, files, true)}
          </ProjectFileLink>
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
  fileLinks?: ProjectFileLinkController;
  levels?: boolean;
}

/** Memoized per-block renderer so streaming replies only re-parse inline syntax and reconcile the trailing block. */
const MarkdownBlock = memo(
  function MarkdownBlock({ block, root, baseDir, knownFiles, onFile, fileLinks, levels }: MarkdownBlockProps) {
    const files: Files = { root, baseDir, knownFiles, open: onFile, fileLinks };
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
    prev.fileLinks === next.fileLinks &&
    prev.levels === next.levels &&
    sameBlock(prev.block, next.block),
);

/**
 * `root` and `onFile`/`fileLinks`: links to the project's files open them; without, they stay text. `baseDir`: folder of the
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
  fileLinks,
  levels,
  directives,
}: {
  text: string;
  root?: string;
  baseDir?: string;
  knownFiles?: ReadonlySet<string>;
  onFile?: (file: string) => void;
  fileLinks?: ProjectFileLinkController;
  levels?: boolean;
  directives?: boolean;
}) {
  const parsed = useMemo(() => blocks(text, directives ? { directives: true } : undefined), [text, directives]);
  return (
    // OhMyGame's markdown-content styles the plain elements.
    <div className="markdown-content">
      {parsed.map((block, index) => (
        <MarkdownBlock key={index} block={block} root={root} baseDir={baseDir} knownFiles={knownFiles} onFile={onFile} fileLinks={fileLinks} levels={levels} />
      ))}
    </div>
  );
});
