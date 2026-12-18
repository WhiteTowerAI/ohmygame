// Highlights a file for the code panel off the page's thread (highlighted-code.tsx), as OhMyGame's does: Prism answers
// a JSON message `{ language, code, immediateClose }` with the highlighted HTML. Only the grammars the panel offers
// are bundled (prismjs brings markup, CSS, C-like and JavaScript); GDScript is our own, for Godot projects.
import "prismjs";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-markdown.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-gdscript.js";

type PrismToken = { type: string; content: PrismTokenStream; alias?: string | string[] };
type PrismTokenStream = string | PrismToken | PrismTokenStream[];

interface PrismGlobal {
  Token: new (type: string, content: PrismTokenStream, alias?: string | string[]) => PrismToken;
  languages: Record<string, unknown>;
  util: { encode: (tokens: PrismTokenStream) => PrismTokenStream };
  highlight: (text: string, grammar: unknown, language: string) => string;
}

const prism = (globalThis as { Prism?: PrismGlobal }).Prism;
if (prism) {
  // Prism's default `util.encode` turns `\u00a0` (NBSP) into an ASCII space, altering code with literal NBSPs.
  const encodePreservingNbsp = (tokens: PrismTokenStream): PrismTokenStream => {
    if (typeof tokens === "string") return tokens.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    if (Array.isArray(tokens)) return tokens.map(encodePreservingNbsp);
    if (tokens instanceof prism.Token) {
      return new prism.Token(tokens.type, encodePreservingNbsp(tokens.content), tokens.alias);
    }
    return tokens;
  };
  prism.util.encode = encodePreservingNbsp;
}

/** Highlights `code` in `language` with Prism's bundled grammars, preserving literal NBSP (`\u00a0`) characters. */
export function highlightCode(language: string, code: string): string | undefined {
  const grammar = prism?.languages[language];
  return prism && grammar ? prism.highlight(code, grammar, language) : undefined;
}
