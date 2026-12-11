// Code with line numbers and syntax colours, as OhMyGame's code panel shows a file. The colours come from a worker
// (code-highlight.worker.ts) loaded the first time a file needs them, so the page carries none of Prism; until it
// answers, and for a language it doesn't know or a very large file, the code shows as plain text.
import { useEffect, useMemo, useState } from "react";

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  css: "css",
  gd: "gdscript",
  html: "html",
  htm: "html",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  md: "markdown",
  py: "python",
  svg: "markup",
  ts: "typescript",
  tsx: "tsx",
  xml: "markup",
  yaml: "yaml",
  yml: "yaml",
};
/** Larger files stay plain: colouring them takes long and helps little. */
const MAX_HIGHLIGHT = 200 * 1024;

export function codeLanguage(path: string): string | undefined {
  const extension = path.split(".").pop()?.toLowerCase();
  return extension ? LANGUAGE_BY_EXTENSION[extension] : undefined;
}

function lineNumbers(content: string): string {
  let count = 1;
  for (let index = content.indexOf("\n"); index !== -1; index = content.indexOf("\n", index + 1)) count++;
  return Array.from({ length: count }, (_, index) => index + 1).join("\n");
}

let sharedWorker: Worker | undefined;
let workerChain: Promise<void> = Promise.resolve();

/** Reuses one lazy highlight worker so opening files doesn't reload PrismJS + 8 grammars on every click. */
function highlightInWorker(language: string, code: string, cancelled: () => boolean): Promise<string | undefined> {
  if (typeof Worker === "undefined") return Promise.resolve(undefined);
  const run = workerChain.then(
    () =>
      new Promise<string | undefined>((resolve) => {
        if (cancelled()) {
          resolve(undefined);
          return;
        }
        try {
          sharedWorker ??= new Worker(new URL("./code-highlight.worker.ts", import.meta.url), { type: "module" });
        } catch {
          resolve(undefined);
          return;
        }
        const worker = sharedWorker;
        const finish = (html: string | undefined, broken = false) => {
          worker.onmessage = null;
          worker.onerror = null;
          if (broken) {
            worker.terminate();
            if (sharedWorker === worker) sharedWorker = undefined;
          }
          resolve(html);
        };
        worker.onmessage = (event: MessageEvent<string>) => finish(event.data);
        worker.onerror = () => finish(undefined, true);
        try {
          worker.postMessage(JSON.stringify({ language, code, immediateClose: false }));
        } catch {
          finish(undefined, true);
        }
      }),
  );
  workerChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function HighlightedCode({ path, content: text }: { path: string; content: string }) {
  // A file's final newline would show as an empty, numbered line.
  const content = text.endsWith("\n") ? text.slice(0, -1) : text;
  const language = content.length <= MAX_HIGHLIGHT ? codeLanguage(path) : undefined;
  const gutter = useMemo(() => lineNumbers(content), [content]);
  const [result, setResult] = useState<{ content: string; language: string; html: string }>();

  useEffect(() => {
    if (!language || !content) return;
    let live = true;
    void highlightInWorker(language, content, () => !live).then((html) => {
      if (live && html !== undefined) setResult({ content, language, html });
    });
    return () => {
      live = false;
    };
  }, [content, language]);

  return (
    <pre className="workspace-code workspace-code-plain">
      <span className="workspace-code-gutter" aria-hidden="true">
        {gutter}
      </span>
      {result && result.content === content && result.language === language ? <code dangerouslySetInnerHTML={{ __html: result.html }} /> : <code>{content}</code>}
    </pre>
  );
}
