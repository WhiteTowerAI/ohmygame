// `t` as OhMyGame's components call it, so src/ui/ stays a copy of OhMyGame's src/renderer/ui/. The language follows
// the browser's unless the account menu sets one; the choice is kept for this computer's pages (choices.ts). Text from
// the engine and for agents stays English. Locale modules load on demand so only the active language is fetched at startup.
import { tellShellLanguage } from "./appearance.ts";
import { keepChoice, readChoice } from "./choices.ts";

type Tree = { [key: string]: string | Tree };
export type Language = "en" | "zh-CN";
export type LanguageChoice = Language | "system";

const LOADERS: Record<Language, () => Promise<{ default: Tree }>> = {
  en: () => import("./locales/en.ts") as Promise<{ default: Tree }>,
  "zh-CN": () => import("./locales/zh-CN.ts") as Promise<{ default: Tree }>,
};

/** Each language named in itself, as language menus do. */
export const LANGUAGE_NAMES: Record<Language, string> = { en: "English", "zh-CN": "简体中文" };
const KEY = "omg.language";

const loaded = new Map<Language, Tree>();
const loading = new Map<Language, Promise<Tree>>();

function loadLocale(lang: Language): Promise<Tree> {
  const cached = loaded.get(lang);
  if (cached) return Promise.resolve(cached);
  const inflight = loading.get(lang);
  if (inflight) return inflight;
  const promise = LOADERS[lang]()
    .then((mod) => {
      loaded.set(lang, mod.default);
      return mod.default;
    })
    .finally(() => {
      loading.delete(lang);
    });
  loading.set(lang, promise);
  return promise;
}

/** The browser's first language this UI has. */
function systemLanguage(): Language {
  const tags = typeof navigator !== "undefined" ? (navigator.languages ?? (navigator.language ? [navigator.language] : [])) : [];
  for (const tag of tags) {
    if (/^zh\b/i.test(tag)) return "zh-CN";
    if (/^en\b/i.test(tag)) return "en";
  }
  return "en";
}

export function languageChoice(): LanguageChoice {
  const kept = readChoice(KEY);
  return kept === "en" || kept === "zh-CN" ? kept : "system";
}

function resolveLanguage(): Language {
  const choice = languageChoice();
  return choice === "system" ? systemLanguage() : choice;
}

let current: Language = "en";
let applySeq = 0;
let listening = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}
async function apply(): Promise<void> {
  const seq = ++applySeq;
  const next = resolveLanguage();
  if (typeof document !== "undefined") document.documentElement.lang = next;
  const wasLoaded = loaded.has(next);
  try {
    await loadLocale(next);
  } catch {
    // If the very first locale load fails on a non-English locale, try English before giving up.
    if (seq === applySeq && loaded.size === 0 && next !== "en") {
      try {
        await loadLocale("en");
        if (seq !== applySeq) return;
        current = "en";
        if (typeof document !== "undefined") document.documentElement.lang = "en";
        tellShellLanguage(current);
        notify();
        return;
      } catch {
        // Fall through to restoring document lang.
      }
    }
    if (seq === applySeq && typeof document !== "undefined") document.documentElement.lang = current;
    return;
  }
  if (seq !== applySeq) return;
  const changed = next !== current || !wasLoaded;
  current = next;
  tellShellLanguage(current);
  if (changed) notify();
}

/** Loads the active language chunk before first render and subscribes to browser/tab language changes. */
export async function initLanguage(): Promise<void> {
  if (typeof document !== "undefined" && !listening) {
    listening = true;
    addEventListener("languagechange", () => void apply());
    addEventListener("popstate", () => void apply());
    // Changed in another tab or synced from the engine (/v1/ui).
    addEventListener("storage", (event) => {
      if (event.key === KEY || event.key === null) void apply();
    });
  }
  await apply();
}

export const language = (): Language => current;

/** What a plugin wrote for people: text, or language → text with "en" among them. */
export type Words = string | Record<string, string>;
/** Words in the page's language, else in English. */
export const wordsIn = (value: Words) => (typeof value === "string" ? value : (value[current] ?? value.en ?? ""));
/** Every non-empty localized string in `value` (deduplicated), for cross-locale search. */
export function wordValues(value: Words | undefined): string[] {
  if (!value) return [];
  if (typeof value === "string") return [value];
  return [...new Set(Object.values(value).filter(Boolean))];
}
/** Flattens every localized string in `value` into a single space-separated search string. */
export const allWords = (value: Words | undefined): string => wordValues(value).join(" ");
export function setLanguage(choice: LanguageChoice): Promise<void> {
  keepChoice(KEY, choice === "system" ? null : choice);
  return apply();
}
export function onLanguage(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function find(tree: Tree | undefined, key: string): string | undefined {
  let node: string | Tree | undefined = tree;
  for (const part of key.split(".")) node = typeof node === "object" ? node[part] : undefined;
  return typeof node === "string" ? node : undefined;
}

export function t(key: string, values?: Record<string, string | number>): string {
  const text = find(loaded.get(current), key) ?? (current !== "en" ? find(loaded.get("en"), key) : undefined);
  if (text === undefined) return key;
  return text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? ""));
}
