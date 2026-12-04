// `t` as OhMyGame's components call it, so src/ui/ stays a copy of OhMyGame's src/renderer/ui/.
// English only for now: a Chinese UI is one of the things the parity table (docs/parity.zh-CN.md) lists.
import en from "./locales/en.ts";

type Tree = { [key: string]: string | Tree };

export function t(key: string, values?: Record<string, string | number>): string {
  let node: string | Tree | undefined = en as Tree;
  for (const part of key.split(".")) node = typeof node === "object" ? node[part] : undefined;
  if (typeof node !== "string") return key;
  return node.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ""));
}
