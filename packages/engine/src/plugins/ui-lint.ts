// Calibrated static advisory UI craft checks for `omg plugin check`.
// Every note is non-blocking and scoped carefully to avoid false positives on creative SVGs, canvases, or ops/config plugins.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PLUGIN_UI_ICONS } from "@omg/protocol";
import type { Manifest } from "./manifest.ts";

const KNOWN_ICONS = new Set<string>(PLUGIN_UI_ICONS);
/** Standalone UI symbol glyphs / emojis used in place of `<omg-icon>` (excludes `×`, `·`, `…`, `—`, `–`, currency). */
const UI_GLYPH_RE = /[\u2190-\u21FF\u2300-\u27BF\u{1F300}-\u{1FAFF}]/u;

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

function nearestIcon(unknown: string): string | undefined {
  const lower = unknown.toLowerCase();
  let best: string | undefined;
  let bestDist = 4;
  for (const name of PLUGIN_UI_ICONS) {
    const dist = levenshtein(lower, name);
    if (dist < bestDist) {
      bestDist = dist;
      best = name;
    }
  }
  return best;
}

function localizedStrings(value: string | Record<string, string> | undefined): string[] {
  if (!value) return [];
  if (typeof value === "string") return [value];
  return Object.values(value).filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

/**
 * Inspects a plugin's page files and returns deduplicated advisory `notes` (never fatal errors).
 * Checks: native `<select>`, `UI_ICON_UNKNOWN`, `UI_ICON_NAME_MISSING`, `UI_GLYPH_AS_TEXT`,
 * `UI_INLINE_CONTROL_SVG`, `UI_DUPLICATE_TITLE`, `UI_VERBOSE_GROUP`, `UI_PRIMARY_MULTIPLE`.
 */
export async function pluginUiNotes(root: string, manifest: Manifest, files: readonly string[]): Promise<string[]> {
  if (!manifest.pages?.length) return [];
  const notes: string[] = [];
  const add = (note: string) => {
    if (!notes.includes(note)) notes.push(note);
  };

  const pageByNormFile = new Map(
    manifest.pages.map((page) => [page.file.replace(/\\/g, "/").replace(/^\.\//, ""), page]),
  );
  const manifestTitles = new Set(
    [...localizedStrings(manifest.displayName), manifest.name].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );

  const sources: { file: string; stripped: string; isHtml: boolean; htmlBody?: string }[] = [];
  for (const file of files) {
    if (file === manifest.entries || !/\.(?:html?|m?js|tsx?)$/i.test(file)) continue;
    const raw = await readFile(path.join(root, file), "utf8").catch(() => "");
    if (!raw) continue;
    const stripped = raw.replace(/<!--[\s\S]*?-->/g, "");
    const isHtml = /\.html?$/i.test(file);
    const htmlBody = isHtml
      ? stripped
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<template[\s\S]*?<\/template>/gi, "")
      : undefined;
    sources.push({ file, stripped, isHtml, htmlBody });
  }

  // Check across all page HTML/JS files so a companion script setting `setAttribute("name", ...)` is recognized.
  const hasDynamicIconName = sources.some(({ stripped }) => /\.setAttribute\(\s*["'`]name["'`]/.test(stripped));

  let flaggedSelect = false;
  let flaggedInlineSvg = false;
  let flaggedGlyph = false;
  let flaggedMissingIconName = false;
  const unknownIconsReported = new Set<string>();

  for (const { file, stripped, isHtml, htmlBody } of sources) {
    // 1. Native <select>
    if (!flaggedSelect && /<select(?=[\s>/])|\bcreateElement\(\s*["'`]select["'`]\s*\)/i.test(stripped)) {
      flaggedSelect = true;
      add("A page uses native <select>; prefer <omg-select> so macOS WebKit opens OhMyGame's dropdown instead of an OS-native menu.");
    }

    // 2. UI_ICON_UNKNOWN: check static literal `<omg-icon name="...">` and `<option data-icon="...">`
    for (const match of stripped.matchAll(/<omg-icon\b[^>]*?(?<![-\w])name=(["'])([^"']+)\1|<option\b[^>]*?(?<![-\w])data-icon=(["'])([^"']+)\3/gi)) {
      const iconName = (match[2] ?? match[4] ?? "").trim();
      if (!iconName || iconName.includes("${") || iconName.includes("{{")) continue;
      if (!KNOWN_ICONS.has(iconName) && !unknownIconsReported.has(iconName)) {
        unknownIconsReported.add(iconName);
        const suggestion = nearestIcon(iconName);
        add(
          `UI_ICON_UNKNOWN: "${iconName}" in ${file} is not one of the 58 curated <omg-icon> names${suggestion ? ` (did you mean "${suggestion}"?)` : ""}.`,
        );
      }
    }

    // 3. UI_ICON_NAME_MISSING: static `<omg-icon>` without a non-empty `name=` in HTML when no script sets `setAttribute("name", ...)`
    if (isHtml && htmlBody && !flaggedMissingIconName && !hasDynamicIconName) {
      for (const match of htmlBody.matchAll(/<omg-icon\b([^>]*)\/?>/gi)) {
        const attrs = match[1] ?? "";
        const nameMatch = /(?<![-\w])name=(?:(["'])([^"']*)\1|([^\s/>]+))/i.exec(attrs);
        const val = (nameMatch?.[2] ?? nameMatch?.[3] ?? "").trim();
        if (!nameMatch || !val) {
          flaggedMissingIconName = true;
          add(`UI_ICON_NAME_MISSING: ${file} renders <omg-icon> without a non-empty "name" attribute.`);
          break;
        }
      }
    }

    // 4. UI_INLINE_CONTROL_SVG: inline <svg> nested directly inside buttons, menus, or popover triggers (ignores creative SVGs and popover body content)
    if (
      !flaggedInlineSvg &&
      (/<(?:button|omg-button|omg-command-button|omg-menu)\b[^>]*>(?:(?!<\/(?:button|omg-button|omg-command-button|omg-menu)>).){0,400}<svg\b/is.test(stripped) ||
        /<svg\b[^>]*\bslot=(["'])trigger\1|<[a-z][\w-]*\b[^>]*\bslot=(["'])trigger\2[^>]*>(?:(?!<\/[a-z][\w-]*>).){0,400}<svg\b/is.test(stripped))
    ) {
      flaggedInlineSvg = true;
      add(
        `UI_INLINE_CONTROL_SVG: ${file} embeds inline <svg> inside a button/control; prefer <omg-icon name="..."> for consistent Solar Linear stroke weight and crisp 16px alignment.`,
      );
    }

    if (!isHtml || !htmlBody) continue;

    // 5. UI_GLYPH_AS_TEXT: Unicode arrows/symbols/emojis inside button labels
    if (!flaggedGlyph) {
      for (const match of htmlBody.matchAll(/<(?:button|omg-button|omg-command-button)\b[^>]*>([^<]+)<\/(?:button|omg-button|omg-command-button)>/gi)) {
        const label = match[1]!.trim();
        if (label && UI_GLYPH_RE.test(label)) {
          flaggedGlyph = true;
          add(
            `UI_GLYPH_AS_TEXT: ${file} uses Unicode/emoji glyph "${label.slice(0, 24)}" inside a button; use <omg-icon name="..."> with aria-label instead.`,
          );
          break;
        }
      }
    }

    // 6. UI_DUPLICATE_TITLE: <h1>/<h2> in a project Dock panel repeating its own tab title or plugin displayName
    const norm = file.replace(/\\/g, "/").replace(/^\.\//, "");
    const pageMeta = pageByNormFile.get(norm);
    if (pageMeta?.place === "project") {
      const titles = new Set([...manifestTitles, ...localizedStrings(pageMeta.title).map((s) => s.trim().toLowerCase())]);
      for (const match of htmlBody.matchAll(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)) {
        const heading = match[1]!.replace(/<[^>]+>/g, "").trim();
        if (heading && titles.has(heading.toLowerCase())) {
          add(
            `UI_DUPLICATE_TITLE: ${file} repeats the Dock tab title "${heading}" as a heading; omit redundant titles on project panels to give the visual stage more room.`,
          );
          break;
        }
      }
    }

    // 7. UI_VERBOSE_GROUP: excessive long section/card descriptions or admin-form section stacks on non-settings pages
    if (pageMeta?.place !== "settings") {
      const longDescriptions = [...htmlBody.matchAll(/<omg-(?:section|card)\b[^>]*\bdescription=(["'])([^"']{91,})\1/gi)].length;
      const sectionCount = [...htmlBody.matchAll(/<omg-section\b/gi)].length;
      const bodyWithoutControls = htmlBody.replace(
        /<(?:button|omg-button|omg-command-button|omg-menu|omg-popover)\b[^>]*>[\s\S]*?<\/(?:button|omg-button|omg-command-button|omg-menu|omg-popover)>/gi,
        "",
      );
      const hasStage = /<(?:canvas|svg|omg-image|omg-tile|omg-grid|video|audio)\b/i.test(bodyWithoutControls);
      if (longDescriptions > 2 || (sectionCount > 3 && !hasStage)) {
        add(
          `UI_VERBOSE_GROUP: ${file} stacks verbose sections/descriptions without a visual centerpiece; lead with the interactive stage and keep secondary controls compact.`,
        );
      }
    }

    // 8. UI_PRIMARY_MULTIPLE: >1 static variant="primary" button outside dialogs/templates
    const withoutDialogs = htmlBody.replace(/<omg-dialog\b[\s\S]*?<\/omg-dialog>/gi, "");
    const primaryCount = [...withoutDialogs.matchAll(/<omg-(?:command-)?button\b[^>]*\bvariant=(["'])primary\1/gi)].length;
    if (primaryCount > 1) {
      add(
        `UI_PRIMARY_MULTIPLE: ${file} renders ${primaryCount} primary buttons outside dialogs; keep at most one variant="primary" action per view so hierarchy stays clear.`,
      );
    }
  }

  return notes;
}
