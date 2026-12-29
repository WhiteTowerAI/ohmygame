// Lazy-loaded Mermaid diagram renderer for fenced ```mermaid blocks in Markdown.
// Loaded on demand so Mermaid stays out of the initial web bundle.
import { useEffect, useId, useState } from "react";
import { t } from "./i18n.ts";
import { Check, Code2, Copy } from "./icons.ts";
import { useCopied } from "./clipboard.ts";
import { useToast } from "./ui/index.ts";

let nextRender = 0;

function isDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
}

export function MermaidBlock({ text }: { text: string }) {
  const reactId = useId();
  const { copied, copy } = useCopied();
  const toast = useToast();
  const [svg, setSvg] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [dark, setDark] = useState(isDarkTheme);

  useEffect(() => {
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => setDark(isDarkTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const source = text.trim();
    if (!source) {
      setSvg(undefined);
      setFailed(false);
      return;
    }
    const id = `omg-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}-${++nextRender}`;
    void import("mermaid")
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "default",
        });
        const rendered = await mermaid.render(id, source);
        if (!cancelled) {
          setSvg(rendered.svg);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSvg(undefined);
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [text, dark, reactId]);

  const copyCode = () => {
    void copy(text).then((ok) => {
      if (!ok) toast({ title: t("common.copyFailed"), tone: "danger" });
    });
  };

  const showingCode = showSource || failed || !svg;

  return (
    <div className="markdown-code-block has-header">
      <div className="markdown-code-header">
        <span>Mermaid</span>
        <div className="markdown-code-actions">
          {svg && !failed ? (
            <button
              type="button"
              className="markdown-code-copy"
              aria-label={showSource ? "Diagram" : "Code"}
              title={showSource ? "Diagram" : "Code"}
              onClick={() => setShowSource((prev) => !prev)}
            >
              <Code2 size="xs" />
            </button>
          ) : null}
          <button
            type="button"
            className={`markdown-code-copy${copied ? " is-copied" : ""}`}
            aria-label={t(copied ? "common.copied" : "common.copy")}
            title={t(copied ? "common.copied" : "common.copy")}
            onClick={copyCode}
          >
            {copied ? <Check size="xs" /> : <Copy size="xs" />}
          </button>
        </div>
      </div>
      {showingCode ? (
        <pre>
          <code>{text}</code>
        </pre>
      ) : (
        <div className="markdown-mermaid" dangerouslySetInnerHTML={{ __html: svg }} />
      )}
    </div>
  );
}
