// `t` as OhMyGame's components call it, so src/ui/ stays a copy of OhMyGame's src/renderer/ui/. The language follows
// the browser's unless the account menu sets one; the choice is kept for this computer's pages (choices.ts). Text from the engine and for
// agents stays English.
import en from "./locales/en.ts";
import zhCN from "./locales/zh-CN.ts";
import { keepChoice, readChoice } from "./choices.ts";

type Tree = { [key: string]: string | Tree };
export type Language = "en" | "zh-CN";
export type LanguageChoice = Language | "system";

const TEXT: Record<Language, Tree> = { en: en as Tree, "zh-CN": zhCN as Tree };
/** Each language named in itself, as language menus do. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", "zh-CN": "简体中文" };
const KEY = "omg.language";

/** The browser's first language this UI has. */
function systemLanguage(): Language {
  for (const tag of navigator.languages ?? [navigator.language]) {
    if (/^zh\b/i.test(tag)) return "zh-CN";
    if (/^en\b/i.test(tag)) return "en";
  }
  return "en";
}

export function languageChoice(): LanguageChoice {
  const kept = readChoice(KEY);
  return kept === "en" || kept === "zh-CN" ? kept : "system";
}

let current: Language = "en";
const listeners = new Set<() => void>();
function apply(): void {
  const choice = languageChoice();
  const next = choice === "system" ? systemLanguage() : choice;
  document.documentElement.lang = next;
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}
if (typeof document !== "undefined") {
  apply();
  addEventListener("languagechange", apply);
  addEventListener("popstate", apply);
  // Changed in another tab.
  addEventListener("storage", (event) => event.key === KEY && apply());
}

export const language = (): Language => current;

/** What a plugin wrote for people: text, or language → text with "en" among them. */
export type Words = string | Record<string, string>;
/** Words in the page's language, else in English. */
export const wordsIn = (value: Words) => (typeof value === "string" ? value : (value[current] ?? value.en ?? ""));
export function setLanguage(choice: LanguageChoice): void {
  keepChoice(KEY, choice === "system" ? null : choice);
  apply();
}
export function onLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function t(key: string, values?: Record<string, string | number>): string {
  const find = (tree: Tree) => {
    let node: string | Tree | undefined = tree;
    for (const part of key.split(".")) node = typeof node === "object" ? node[part] : undefined;
    return typeof node === "string" ? node : undefined;
  };
  const text = find(TEXT[current]) ?? find(TEXT.en);
  if (text === undefined) return key;
  return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ""));
}
