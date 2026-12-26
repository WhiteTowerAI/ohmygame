// Discover on the Skills page: OhMyGame's (skill-discover.tsx) over `omg skill market`, and Add (AddSkill)
// over `omg skill add`. Collections and standalone Skills share one peer-level 2-column borderless store list,
// filtered by category pills. Each row opens a README-first detail modal with a borderless 264px right hairline rail
// (holding the 3:2 cover/motion stage when present so the header never duplicates it) and Install for every project
// or one of them. A collection installs all its Skills; a Skill brings the ones it links to.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine, isGameProject, type Project, projectClient, projectDisplayName, upload } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { language, t, wordsIn } from "../i18n.ts";
import {
  Bolt,
  Book,
  Box,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code2,
  Compass,
  ExternalLink,
  FolderOpen,
  Gamepad2,
  Image as ImageIcon,
  LayoutGrid,
  Music2,
  Pencil,
  Rocket,
  Search,
  ShieldCheck,
  Skill as SkillMark,
  Spinner,
} from "../icons.ts";
import { Markdown } from "../markdown.tsx";
import { Alert, Button, Checkbox, Dialog, DropdownMenu, Empty, Field, Input, type MenuEntry, SegmentedControl, Select, Skeleton, Tabs } from "../ui/index.ts";
import { GitHubRateLimitNotice, type GitHubRetryError, rateLimitKind } from "./github-rate-limit.tsx";
import { ModalPanel } from "./plugins.tsx";

export interface MarketSkill {
  id: string;
  name: string;
  displayName?: Record<string, string>;
  publisher: string;
  repository?: string;
  description: string;
  summary?: Record<string, string>;
  categories: string[];
  collection?: string;
  links?: string[];
  cover?: string;
  motion?: string;
  readme?: string;
  readmes?: Record<string, string>;
  scripts: boolean;
  size: number;
}

export interface MarketCollection {
  id: string;
  publisher?: string;
  repository?: string;
  title: string;
  displayName?: Record<string, string>;
  description: string;
  summary?: Record<string, string>;
  cover?: string;
  readme?: string;
  readmes?: Record<string, string>;
  skills: string[];
}

export interface Market {
  off?: true;
  categories?: { id: string; name: Record<string, string> }[];
  collections?: MarketCollection[];
  skills?: MarketSkill[];
  installed?: string[];
  saved?: boolean;
}

/** Picks localized UI text from a Skill or collection locale map, falling back to its canonical string. */
export const localizedText = (map: Record<string, string> | undefined, fallback: string) => (map ? wordsIn(map) : "") || fallback;
/** Joins every locale entry so search matches English, Chinese, and canonical slugs alike. */
export const searchableWords = (map: Record<string, string> | undefined) => (map ? Object.values(map).join(" ") : "");

const GITHUB_REPO_SLUG = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** Formats a Skill market publisher handle with a single leading `@`. */
export const publisherHandle = (publisher: string) => (publisher.startsWith("@") ? publisher : `@${publisher}`);

/** Validated GitHub repository link from `owner/repo` or `https://github.com/owner/repo`. */
export function skillRepoLink(repository: string | undefined): { href: string; label: string } | undefined {
  if (!repository) return undefined;
  const trimmed = repository.trim();
  if (!trimmed) return undefined;
  if (GITHUB_REPO_SLUG.test(trimmed)) return { href: `https://github.com/${trimmed}`, label: trimmed };
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "github.com") return undefined;
    const slug = parsed.pathname.replace(/^\/+|\/+$/g, "");
    return GITHUB_REPO_SLUG.test(slug) ? { href: `https://github.com/${slug}`, label: slug } : undefined;
  } catch {
    return undefined;
  }
}

interface SkillSuperGroup {
  id: string;
  labelKey?: "skillDiscover.groupDesign" | "skillDiscover.groupArt" | "skillDiscover.groupEngineering" | "skillDiscover.groupLaunch";
  categories: readonly string[];
}

/** Game-dev discipline super-groups aggregating the marketplace's fine-grained category tags. */
const SKILL_SUPER_GROUPS: readonly SkillSuperGroup[] = [
  { id: "design", labelKey: "skillDiscover.groupDesign", categories: ["genres", "levels", "story"] },
  { id: "art", labelKey: "skillDiscover.groupArt", categories: ["art-style", "assets"] },
  { id: "engineering", labelKey: "skillDiscover.groupEngineering", categories: ["engines", "feel"] },
  { id: "launch", labelKey: "skillDiscover.groupLaunch", categories: ["testing", "publishing"] },
];

/** Specific style tags folded into their parent marketplace category rather than shown as standalone tabs. */
const SKILL_CATEGORY_ALIASES: Record<string, string> = {
  "pixel-art": "art-style",
};

/** Folds aliased style tags into their parent category without overriding a Skill's own primary categories. */
function normalizeSkillCategories(categories: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const deferred: string[] = [];
  for (const id of categories) {
    const alias = SKILL_CATEGORY_ALIASES[id];
    if (alias) deferred.push(alias);
    else if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const alias of deferred) {
    if (!seen.has(alias)) {
      seen.add(alias);
      out.push(alias);
    }
  }
  return out;
}

function SkillGroupIcon({ id, size = "sm" }: { id: string; size?: "xs" | "sm" | "md" | "lg" }) {
  if (id === "design") return <Pencil size={size} />;
  if (id === "art") return <ImageIcon size={size} />;
  if (id === "engineering") return <Code2 size={size} />;
  if (id === "launch") return <Rocket size={size} />;
  return <SkillCategoryIcon categories={[id]} size={size} />;
}

/** Semantic linear icon for a Skill category id so coverless Skills keep distinct visual cues. */
export function SkillCategoryIcon({ categories, size = "md" }: { categories?: readonly string[]; size?: "xs" | "sm" | "md" | "lg" }) {
  const first = categories?.[0]?.toLowerCase() ?? "";
  if (first.includes("art") || first.includes("style") || first.includes("visual")) return <Pencil size={size} />;
  if (first.includes("asset") || first.includes("ui") || first.includes("sprite")) return <ImageIcon size={size} />;
  if (first.includes("engine") || first.includes("3d")) return <Box size={size} />;
  if (first.includes("feel") || first.includes("juice") || first.includes("polish")) return <Bolt size={size} />;
  if (first.includes("genre") || first.includes("gameplay") || first.includes("combat")) return <Gamepad2 size={size} />;
  if (first.includes("level") || first.includes("world") || first.includes("map")) return <Compass size={size} />;
  if (first.includes("story") || first.includes("narrative") || first.includes("dialog")) return <Book size={size} />;
  if (first.includes("audio") || first.includes("music") || first.includes("sound")) return <Music2 size={size} />;
  if (first.includes("test") || first.includes("qa") || first.includes("debug")) return <ShieldCheck size={size} />;
  if (first.includes("publish") || first.includes("release") || first.includes("store")) return <Rocket size={size} />;
  return <SkillMark size={size} />;
}

/** Where Install puts it: for every project, or one project's own. */
export type Target = { scope: "global" } | { scope: "project"; root: string };

type Open = { collection: string; member?: string } | { skill: string };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const conflict = (cause: unknown) => (cause as { body?: { code?: string } }).body?.code === "conflict";
const clientFor = (target: Target): EngineClient => (target.scope === "project" ? projectClient(target.root) : engine);

const marketReadmeCache = new Map<string, string | null>();
const MAX_MARKET_README_CHARS = 120_000;
const MAX_MARKET_README_CACHE = 200;

function cacheMarketReadme(url: string, text: string | null): void {
  if (marketReadmeCache.has(url)) marketReadmeCache.delete(url);
  marketReadmeCache.set(url, text);
  if (marketReadmeCache.size > MAX_MARKET_README_CACHE) {
    const oldest = marketReadmeCache.keys().next().value;
    if (oldest !== undefined) marketReadmeCache.delete(oldest);
  }
}

export interface MarketReadmeTarget {
  kind: "skill" | "collection";
  id: string;
  readme?: string;
  readmes?: Record<string, string>;
}

function pickMarketReadmeUrl(target: MarketReadmeTarget | undefined, locale: string): string | undefined {
  if (!target) return undefined;
  const map = target.readmes;
  if (map) {
    const lower = locale.trim().toLowerCase();
    const entries = Object.entries(map);
    const exact = entries.find(([key]) => key.toLowerCase() === lower);
    if (exact) return exact[1];
    const base = lower.split("-")[0];
    if (base) {
      const neutral = entries.find(([key]) => key.toLowerCase() === base);
      if (neutral) return neutral[1];
      const regional = entries.find(([key]) => key.toLowerCase().startsWith(`${base}-`));
      if (regional) return regional[1];
    }
  }
  if (target.readme) return target.readme;
  if (map) {
    const english = Object.entries(map).find(([key]) => key.toLowerCase() === "en");
    if (english) return english[1];
    const first = Object.entries(map)[0];
    if (first) return first[1];
  }
  return undefined;
}

/** Lazily loads a market README through the engine (`skill_readme`) so R2 CORS and proxy rules work transparently. */
export function useMarketReadme(target: MarketReadmeTarget | undefined): { text?: string; loading: boolean } {
  const locale = language();
  const url = pickMarketReadmeUrl(target, locale);
  const id = target?.id;
  const kind = target?.kind;
  const cached = url ? marketReadmeCache.get(url) : undefined;
  const [loaded, setLoaded] = useState<{ url: string; text: string | null } | undefined>(() =>
    url && cached !== undefined ? { url, text: cached } : undefined,
  );
  useEffect(() => {
    if (!url || !id || !kind) return;
    if (marketReadmeCache.has(url)) {
      setLoaded({ url, text: marketReadmeCache.get(url) ?? null });
      return;
    }
    let active = true;
    engine
      .run("skill_readme", { id, kind, locale })
      .then(
        (result): { cacheUrl?: string; text: string | null } => {
          const data = result.data as { readme?: string; url?: string };
          const raw = (data.readme ?? "").slice(0, MAX_MARKET_README_CHARS).trim();
          return { cacheUrl: data.url ?? url, text: raw || null };
        },
        () => ({ cacheUrl: undefined as string | undefined, text: null }),
      )
      .then(({ cacheUrl, text }) => {
        if (!active) return;
        if (cacheUrl) cacheMarketReadme(cacheUrl, text);
        setLoaded({ url, text });
      });
    return () => {
      active = false;
    };
  }, [url, id, kind, locale]);
  if (!url) return { loading: false };
  if (loaded?.url === url) return { text: loaded.text ?? undefined, loading: false };
  if (cached !== undefined) return { text: cached ?? undefined, loading: false };
  return { loading: true };
}

/** Strips unresolved relative images and degrades relative links so market/global Skill READMEs render cleanly without a project root. */
export function cleanSkillReadme(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!fence) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length && /^\s*$/.test(line.slice(fenceMatch[0].length))) fence = undefined;
      out.push(line);
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    // Drop standalone relative image lines (e.g. `![Title](cover.webp)` already shown in the right rail).
    if (/^\s*!\[[^\]]*\]\(\s*<?(?!(?:https?:|mailto:|data:))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)\s*$/i.test(line)) continue;
    // Strip inline relative images and degrade relative Markdown links (`[label](path/SKILL.md)`) to their label.
    const cleaned = line
      .replace(/!\[[^\]]*\]\(\s*<?(?!(?:https?:|mailto:|data:))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)/gi, "")
      .replace(/\[([^\]]+)\]\(\s*<?(?!(?:https?:|mailto:|#))[^)\s>]+>?(?:\s+["'][^)]*["'])?\s*\)/gi, "$1");
    out.push(cleaned);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Installs `sources` (market ids, a folder, a GitHub address) at `target`; returns the names installed. */
async function install(sources: string[], target: Target, replace: boolean, names?: string[]): Promise<string[]> {
  const installed: string[] = [];
  for (const source of sources) {
    // A Skill brings the ones it links to: a collection's later ones may be in already.
    if (!names && installed.includes(source.slice(source.indexOf("/") + 1))) continue;
    const result = await clientFor(target).run(
      "skill_add",
      {
        source,
        ...(target.scope === "project" ? { project: true } : {}),
        ...(names?.length ? { names } : {}),
        ...(replace ? { replace: true } : {}),
      },
      { yes: true },
    );
    installed.push(...(result.data as { skills: { name: string }[] }).skills.map((skill) => skill.name));
  }
  return installed;
}

export function SkillDiscover({
  market,
  failed,
  query,
  projects,
  initialOpen,
  onInitialOpenConsumed,
  onRetry,
  onInstalled,
  onOpenInstalled,
}: {
  market?: Market;
  failed?: string;
  query: string;
  projects: Project[];
  initialOpen?: Open;
  onInitialOpenConsumed?: () => void;
  onRetry: () => void;
  onInstalled: (name: string, target: Target, collectionId?: string) => Promise<void> | void;
  onOpenInstalled: (target: { kind: "pack"; collectionId: string } | { kind: "skill"; name: string }) => void;
}) {
  const [group, setGroup] = useState<string>();
  const [subCategory, setSubCategory] = useState<string>();
  const [open, setOpen] = useState<Open>();
  useEffect(() => {
    if (!initialOpen || !market) return;
    const exists =
      "collection" in initialOpen
        ? (market.collections ?? []).some((each) => each.id === initialOpen.collection)
        : (market.skills ?? []).some((each) => each.id === initialOpen.skill);
    if (!exists) return;
    setOpen(initialOpen);
    onInitialOpenConsumed?.();
  }, [initialOpen, market, onInitialOpenConsumed]);
  if (failed && !market)
    return (
      <Empty
        fill
        tone="error"
        title={t("skillDiscover.unavailable")}
        description={t("skillDiscover.unavailableHint")}
        details={failed}
        action={<Button onClick={onRetry}>{t("common.retry")}</Button>}
      />
    );
  // Skeleton matching the category bar and 2-column store list while loading for the first time.
  if (!market)
    return (
      <div className="skills-discover" aria-busy="true" aria-label={t("common.loading")}>
        <div className="skills-chips-skeleton" aria-hidden="true">
          {[56, 78, 88, 72, 82].map((width, index) => (
            <Skeleton key={index} width={width} height={28} radius={999} />
          ))}
        </div>
        <div className="skills-store-list" aria-hidden="true">
          {Array.from({ length: 8 }, (_, index) => (
            <div key={index} className="skills-store-row skills-row-skeleton">
              <Skeleton width={84} height={56} radius={10} />
              <div className="skills-row-body">
                <Skeleton width="48%" height={14} />
                <Skeleton width="86%" height={13} />
                <Skeleton width="36%" height={11} />
              </div>
              <Skeleton width={60} height={28} radius={999} />
            </div>
          ))}
        </div>
      </div>
    );
  if (market.off) return <Empty fill title={t("skillDiscover.off")} />;

  const rawSkills = market.skills ?? [];
  const rawCategoriesById = new Map(rawSkills.map((skill) => [skill.id, skill.categories]));
  const skills = rawSkills.map((skill) => ({ ...skill, categories: normalizeSkillCategories(skill.categories) }));
  const installed = new Set(market.installed ?? []);
  const words = query.trim().toLowerCase();
  const used = new Set(skills.flatMap((skill) => skill.categories));
  const marketCategories = (market.categories ?? []).filter(({ id }) => !SKILL_CATEGORY_ALIASES[id] && used.has(id));
  const nameOf = (id: string) => localizedText(market.categories?.find((each) => each.id === id)?.name, id);
  const categoryWords = (id: string) => `${id} ${searchableWords(market.categories?.find((each) => each.id === id)?.name)}`;

  // Build active discipline super-groups (plus any unknown future marketplace category as a passthrough group).
  const groupedCategoryIds = new Set(SKILL_SUPER_GROUPS.flatMap((each) => each.categories));
  const groups = [
    ...SKILL_SUPER_GROUPS.map((each) => ({
      id: each.id,
      title: each.labelKey ? t(each.labelKey) : each.id,
      categories: each.categories.filter((catId) => used.has(catId)),
    })).filter((each) => each.categories.length > 0),
    ...marketCategories
      .filter(({ id }) => !groupedCategoryIds.has(id))
      .map((each) => ({ id: each.id, title: nameOf(each.id), categories: [each.id] })),
  ];
  const activeGroup = group ? groups.find((each) => each.id === group) : undefined;
  const activeSubCategories = activeGroup && activeGroup.categories.length > 1 ? activeGroup.categories : [];
  const activeSub = subCategory && activeSubCategories.includes(subCategory) ? subCategory : undefined;
  const groupTitleForCat = (catId: string) => groups.find((each) => each.categories.includes(catId))?.title ?? "";

  const matches = (skill: MarketSkill) => {
    if (!words) return true;
    const rawCats = rawCategoriesById.get(skill.id) ?? skill.categories;
    const catText = new Set([...skill.categories, ...rawCats]);
    return `${skill.name} ${skill.publisher} ${skill.description} ${searchableWords(skill.displayName)} ${searchableWords(skill.summary)} ${[...catText].map((id) => `${categoryWords(id)} ${groupTitleForCat(id)}`).join(" ")}`.toLowerCase().includes(words);
  };
  const inFilter = (skill: MarketSkill) => {
    if (activeSub) return skill.categories.includes(activeSub);
    if (activeGroup) return skill.categories.some((id) => activeGroup.categories.includes(id));
    return true;
  };
  const membersOf = (collection: { id: string; skills: string[] }) => {
    const members = collection.skills.flatMap((id) => skills.find((skill) => skill.id === id) ?? []);
    return [...members.filter((skill) => skill.id === collection.id), ...members.filter((skill) => skill.id !== collection.id)];
  };
  const collectionCategories = (collection: MarketCollection) => {
    const seen = new Set<string>();
    for (const member of membersOf(collection)) {
      for (const cat of member.categories) seen.add(cat);
    }
    return [...seen];
  };
  // A collection shows while one of its Skills is in the active group/subcategory and matches, or the search names it.
  const collections = (market.collections ?? []).filter(
    (each) =>
      membersOf(each).some((skill) => inFilter(skill) && matches(skill)) ||
      (!activeGroup && !!words && `${each.title} ${each.description} ${each.publisher ?? ""} ${searchableWords(each.displayName)} ${searchableWords(each.summary)}`.toLowerCase().includes(words)),
  );
  const inCollections = new Set((market.collections ?? []).flatMap((each) => each.skills));
  const loose = skills.filter((skill) => !inCollections.has(skill.id) && inFilter(skill) && matches(skill));
  type DiscoverItem =
    | { kind: "collection"; collection: MarketCollection; categories: string[] }
    | { kind: "skill"; skill: MarketSkill; categories: string[] };

  const allItems: DiscoverItem[] = [
    ...collections.map((each): DiscoverItem => ({ kind: "collection", collection: each, categories: collectionCategories(each) })),
    ...loose.map((skill): DiscoverItem => ({ kind: "skill", skill, categories: skill.categories })),
  ];

  // Primary super-group for an item in the All view (deduplicated so each item appears once).
  const primaryGroupIdOf = (item: DiscoverItem) => {
    for (const catId of item.categories) {
      const found = groups.find((each) => each.categories.includes(catId));
      if (found) return found.id;
    }
    return undefined;
  };
  // Primary sub-category within an active super-group (deduplicated so an item tagged art-style+assets shows once).
  const primarySubIdInGroup = (item: DiscoverItem, allowed: readonly string[]) => item.categories.find((id) => allowed.includes(id));

  // Default All view: 4 discipline sections (with clickable section links).
  // Active super-group with multiple sub-categories (and no sub-pill/search): grouped by sub-category subsections.
  const topSections =
    !activeGroup && !words && groups.length > 0
      ? (() => {
          const sections: { id?: string; title: string; items: DiscoverItem[] }[] = [];
          for (const each of groups) {
            const items = allItems.filter((item) => primaryGroupIdOf(item) === each.id);
            if (items.length) sections.push({ id: each.id, title: each.title, items });
          }
          const rest = allItems.filter((item) => !primaryGroupIdOf(item));
          if (rest.length) sections.push({ title: t("skills.moreGroup"), items: rest });
          return sections;
        })()
      : undefined;

  const subSections =
    activeGroup && !activeSub && !words && activeSubCategories.length > 1
      ? (() => {
          const sections: { id: string; title: string; items: DiscoverItem[] }[] = [];
          for (const catId of activeSubCategories) {
            const items = allItems.filter((item) => primarySubIdInGroup(item, activeSubCategories) === catId);
            if (items.length) sections.push({ id: catId, title: nameOf(catId), items });
          }
          return sections.length > 1 ? sections : undefined;
        })()
      : undefined;

  // Match visible Discover row order (and member order inside a collection) for ← / → stepping in ModalPanel.
  const orderedItems = topSections
    ? topSections.flatMap((section) => section.items)
    : subSections
      ? subSections.flatMap((section) => section.items)
      : allItems;
  const entries: Open[] = orderedItems.map((item): Open => (item.kind === "collection" ? { collection: item.collection.id } : { skill: item.skill.id }));
  const openCollection = open && "collection" in open ? market.collections?.find((each) => each.id === open.collection) : undefined;
  const openCollectionMembers = openCollection ? membersOf(openCollection) : [];
  const openMember = open && "collection" in open && open.member ? openCollectionMembers.find((skill) => skill.id === open.member) : undefined;
  const openSkill = open && "skill" in open ? skills.find((skill) => skill.id === open.skill) : undefined;
  let hasNav = false;
  let onPrev: (() => void) | undefined;
  let onNext: (() => void) | undefined;
  if (openCollection && openMember) {
    const memberIdx = openCollectionMembers.findIndex((each) => each.id === openMember.id);
    if (openCollectionMembers.length > 1 && memberIdx >= 0) {
      hasNav = true;
      onPrev = memberIdx > 0 ? () => setOpen({ collection: openCollection.id, member: openCollectionMembers[memberIdx - 1]!.id }) : undefined;
      onNext = memberIdx < openCollectionMembers.length - 1 ? () => setOpen({ collection: openCollection.id, member: openCollectionMembers[memberIdx + 1]!.id }) : undefined;
    }
  } else if (openCollection || openSkill) {
    const entryIdx = entries.findIndex((entry) =>
      "collection" in entry ? Boolean(openCollection && entry.collection === openCollection.id) : Boolean(openSkill && entry.skill === openSkill.id),
    );
    if (entries.length > 1 && entryIdx >= 0) {
      hasNav = true;
      onPrev = entryIdx > 0 ? () => setOpen(entries[entryIdx - 1]) : undefined;
      onNext = entryIdx < entries.length - 1 ? () => setOpen(entries[entryIdx + 1]) : undefined;
    }
  }

  const renderDiscoverItem = (item: DiscoverItem, omitCategoryMeta = false) => {
    if (item.kind === "collection") {
      const each = item.collection;
      const members = membersOf(each);
      const lead = members.find(({ id }) => id === each.id) ?? members[0];
      const isInstalled = members.length > 0 && members.every((skill) => installed.has(skill.id));
      const title = localizedText(each.displayName, each.title);
      const cats = collectionCategories(each);
      const meta = [each.publisher ? publisherHandle(each.publisher) : undefined, !omitCategoryMeta && cats[0] ? nameOf(cats[0]) : undefined].filter(Boolean).join(" · ");
      return (
        <MarketRow
          key={`collection:${each.id}`}
          title={title}
          description={localizedText(each.summary, each.description)}
          cover={each.cover}
          categories={cats}
          count={members.length}
          meta={meta}
          sources={members.map((skill) => skill.id)}
          installed={isInstalled}
          projects={projects}
          onOpen={() => setOpen({ collection: each.id })}
          onInstalled={(target) => lead && onInstalled(lead.name, target, each.id)}
          onOpenInstalled={() => onOpenInstalled({ kind: "pack", collectionId: each.id })}
        />
      );
    }
    const skill = item.skill;
    const title = localizedText(skill.displayName, skill.name);
    const isInstalled = installed.has(skill.id);
    const meta = [publisherHandle(skill.publisher), !omitCategoryMeta && skill.categories[0] ? nameOf(skill.categories[0]) : undefined].filter(Boolean).join(" · ");
    return (
      <MarketRow
        key={skill.id}
        title={title}
        description={localizedText(skill.summary, skill.description)}
        cover={skill.cover}
        motion={skill.motion}
        categories={skill.categories}
        meta={meta}
        sources={[skill.id]}
        installed={isInstalled}
        projects={projects}
        onOpen={() => setOpen({ skill: skill.id })}
        onInstalled={(target) => onInstalled(skill.name, target)}
        onOpenInstalled={() => onOpenInstalled({ kind: "skill", name: skill.name })}
      />
    );
  };

  const openModalHeader = () => {
    if (openCollection && openMember) {
      return (
        <div className="discover-dialog-crumb">
          <button type="button" className="discover-dialog-back" onClick={() => setOpen({ collection: openCollection.id })}>
            <ChevronLeft size="xs" />
            <span>{localizedText(openCollection.displayName, openCollection.title)}</span>
          </button>
        </div>
      );
    }
    if (openCollection) {
      return (
        <span className="discover-dialog-crumb">
          {t("skillDiscover.collectionCrumb", { count: openCollectionMembers.length })}
        </span>
      );
    }
    if (openSkill) {
      const cats = openSkill.categories.slice(0, 2).map(nameOf).filter(Boolean).join(" · ");
      return <span className="discover-dialog-crumb">{cats || t("skills.title")}</span>;
    }
    return undefined;
  };

  return (
    <div className="skills-discover">
      {market.saved ? (
        <Alert
          tone="info"
          title={t("skillDiscover.stale")}
          action={
            <Button size="sm" variant="secondary" onClick={onRetry}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : null}
      {groups.length ? (
        <div className="skills-cats" role="group" aria-label={t("skillDiscover.categories")}>
          <button
            type="button"
            className={`skills-cat-pill${!activeGroup ? " is-active" : ""}`}
            aria-pressed={!activeGroup}
            onClick={() => {
              setGroup(undefined);
              setSubCategory(undefined);
            }}
          >
            <LayoutGrid size="sm" aria-hidden="true" />
            <span>{t("skillDiscover.all")}</span>
          </button>
          {groups.map((each) => (
            <button
              key={each.id}
              type="button"
              className={`skills-cat-pill${activeGroup?.id === each.id ? " is-active" : ""}`}
              aria-pressed={activeGroup?.id === each.id}
              onClick={() => {
                const next = activeGroup?.id === each.id ? undefined : each.id;
                setGroup(next);
                setSubCategory(undefined);
              }}
            >
              <SkillGroupIcon id={each.id} size="sm" />
              <span>{each.title}</span>
            </button>
          ))}
        </div>
      ) : null}
      {allItems.length ? (
        topSections ? (
          <div className="skills-sections-stack">
            {topSections.map((section) => (
              <section key={section.id ?? "more"} className="skills-section" aria-label={section.title}>
                {section.id ? (
                  <button
                    type="button"
                    className="skills-section-link"
                    onClick={() => {
                      setGroup(section.id);
                      setSubCategory(undefined);
                    }}
                  >
                    <span>{section.title}</span>
                    <ChevronRight size="sm" aria-hidden="true" />
                  </button>
                ) : (
                  <h2 className="skills-section-title">{section.title}</h2>
                )}
                <div className="skills-store-list" role="list">
                  {section.items.map((item) => renderDiscoverItem(item, false))}
                </div>
              </section>
            ))}
          </div>
        ) : activeGroup && !words ? (
          <div className="skills-group-view">
            <div className="skills-group-bar">
              <h2 className="skills-section-title">{activeGroup.title}</h2>
              {activeSubCategories.length ? (
                <SegmentedControl
                  size="sm"
                  label={activeGroup.title}
                  value={activeSub ?? ""}
                  onChange={(next) => setSubCategory(next || undefined)}
                  options={[
                    { value: "", label: t("skillDiscover.all") },
                    ...activeSubCategories.map((catId) => ({
                      value: catId,
                      label: nameOf(catId),
                    })),
                  ]}
                />
              ) : null}
            </div>
            {subSections ? (
              <div className="skills-sections-stack">
                {subSections.map((section) => (
                  <section key={section.id} className="skills-section" aria-label={section.title}>
                    <h3 className="skills-subsection-title">{section.title}</h3>
                    <div className="skills-store-list" role="list">
                      {section.items.map((item) => renderDiscoverItem(item, true))}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <div className="skills-store-list" role="list">
                {allItems.map((item) => renderDiscoverItem(item, Boolean(activeSub)))}
              </div>
            )}
          </div>
        ) : (
          <div className="skills-store-list" role="list">
            {allItems.map((item) => renderDiscoverItem(item, Boolean(activeSub)))}
          </div>
        )
      ) : (
        <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} />
      )}
      {openCollection ? (
        <ModalPanel
          label={openMember ? localizedText(openMember.displayName, openMember.name) : localizedText(openCollection.displayName, openCollection.title)}
          headerLeft={openModalHeader()}
          hasNav={hasNav}
          onPrev={onPrev}
          onNext={onNext}
          onClose={() => setOpen(undefined)}
        >
          <CollectionView
            collection={openCollection}
            members={openCollectionMembers}
            member={openMember}
            all={skills}
            installed={installed}
            projects={projects}
            nameOf={nameOf}
            categories={collectionCategories(openCollection)}
            onOpenMember={(id) => setOpen({ collection: openCollection.id, ...(id ? { member: id } : {}) })}
            onOpenSkill={(id) => setOpen({ skill: id })}
            onInstalled={onInstalled}
            onOpenInstalled={(target) => {
              setOpen(undefined);
              onOpenInstalled(target);
            }}
          />
        </ModalPanel>
      ) : openSkill ? (
        <ModalPanel
          label={localizedText(openSkill.displayName, openSkill.name)}
          headerLeft={openModalHeader()}
          hasNav={hasNav}
          onPrev={onPrev}
          onNext={onNext}
          onClose={() => setOpen(undefined)}
        >
          <SkillView
            skill={openSkill}
            all={skills}
            installed={installed}
            projects={projects}
            nameOf={nameOf}
            partOf={market.collections?.find((each) => each.skills.includes(openSkill.id))}
            onOpenCollection={(id) => setOpen({ collection: id })}
            onOpenSkill={(id) => setOpen({ skill: id })}
            onInstalled={(target) => onInstalled(openSkill.name, target)}
            onOpenInstalled={() => {
              setOpen(undefined);
              onOpenInstalled({ kind: "skill", name: openSkill.name });
            }}
          />
        </ModalPanel>
      ) : null}
    </div>
  );
}

/** A peer-level Discover row (Collection or standalone Skill): 84×56 3:2 media/icon, copy, and monochrome action pill. */
function MarketRow({
  title,
  description,
  cover,
  motion,
  categories,
  count,
  meta,
  sources,
  installed,
  projects,
  onOpen,
  onInstalled,
  onOpenInstalled,
}: {
  title: string;
  description: string;
  cover?: string;
  motion?: string;
  categories?: readonly string[];
  count?: number;
  meta?: string;
  sources: string[];
  installed: boolean;
  projects: Project[];
  onOpen: () => void;
  onInstalled: (target: Target) => Promise<void> | void;
  onOpenInstalled: () => void;
}) {
  const [playing, setPlaying] = useState(false);
  return (
    <div
      className="skills-store-row"
      role="listitem"
      onPointerEnter={() => motion && setPlaying(true)}
      onPointerLeave={() => motion && setPlaying(false)}
    >
      <button type="button" className="skills-row-main" onClick={onOpen} onFocus={() => motion && setPlaying(true)} onBlur={() => motion && setPlaying(false)}>
        <SkillThumb cover={cover} motion={playing ? motion : undefined} categories={categories} variant="wide" />
        <span className="skills-row-body">
          <span className="skills-row-title-line">
            <strong className="skills-row-name">{title}</strong>
            {count !== undefined ? <span className="skills-pack-pill">{t("skillDiscover.count", { count })}</span> : null}
          </span>
          <span className="skills-row-desc">{description}</span>
          {meta ? <span className="skills-row-meta">{meta}</span> : null}
        </span>
      </button>
      <div className="skills-row-action">
        {installed ? (
          <button type="button" className="skills-action-pill is-open" onClick={onOpenInstalled}>
            {t("skills.open")}
          </button>
        ) : (
          <InstallMenu
            sources={sources}
            label={t("skillDiscover.install")}
            title={title}
            installed={false}
            projects={projects}
            compact
            onInstalled={onInstalled}
          />
        )}
      </div>
    </div>
  );
}

/** A collection opened in MD3: README first (tabbed with Skills in it when README exists), cover in right hairline rail. */
function CollectionView({
  collection,
  members,
  member,
  all,
  installed,
  projects,
  nameOf,
  categories,
  onOpenMember,
  onOpenSkill,
  onInstalled,
  onOpenInstalled,
}: {
  collection: MarketCollection;
  members: MarketSkill[];
  member?: MarketSkill;
  all: MarketSkill[];
  installed: Set<string>;
  projects: Project[];
  nameOf: (id: string) => string;
  categories: string[];
  onOpenMember: (id?: string) => void;
  onOpenSkill: (id: string) => void;
  onInstalled: (name: string, target: Target, collectionId?: string) => Promise<void> | void;
  onOpenInstalled: (target: { kind: "pack"; collectionId: string } | { kind: "skill"; name: string }) => void;
}) {
  const [section, setSection] = useState<"about" | "skills">("about");
  const readme = useMarketReadme({ kind: "collection", id: collection.id, readme: collection.readme, readmes: collection.readmes });
  useEffect(() => {
    setSection("about");
  }, [collection.id]);

  if (member) {
    return (
      <SkillView
        skill={member}
        all={all}
        installed={installed}
        projects={projects}
        nameOf={nameOf}
        partOf={collection}
        inCollection
        onOpenSkill={(id) => (members.some((each) => each.id === id) ? onOpenMember(id) : onOpenSkill(id))}
        onInstalled={(target) => onInstalled(member.name, target)}
        onOpenInstalled={() => onOpenInstalled({ kind: "skill", name: member.name })}
      />
    );
  }

  const title = localizedText(collection.displayName, collection.title);
  const description = localizedText(collection.summary, collection.description);
  const lead = members.find(({ id }) => id === collection.id) ?? members[0];
  const isInstalled = members.length > 0 && members.every((each) => installed.has(each.id));
  const repo = skillRepoLink(collection.repository);
  const hasCover = Boolean(collection.cover);

  return (
    <article className="skills-m2-layout">
      <div className="skills-m2-main">
        <header className="skills-m2-head">
          {!hasCover ? <SkillThumb categories={categories} variant="square" /> : null}
          <div className="skills-m2-head-copy">
            <h1>{title}</h1>
            <p>{description}</p>
          </div>
          <div className="skills-m2-head-actions">
            {isInstalled ? (
              <Button variant="secondary" onClick={() => onOpenInstalled({ kind: "pack", collectionId: collection.id })}>
                {t("skills.open")}
              </Button>
            ) : null}
            <InstallMenu
              sources={members.map((each) => each.id)}
              label={t("skillDiscover.installCollection")}
              title={title}
              installed={isInstalled}
              projects={projects}
              onInstalled={(target) => lead && onInstalled(lead.name, target, collection.id)}
            />
          </div>
        </header>

        {readme.text ? (
          <>
            <div className="skills-m2-tabs">
              <Tabs<"about" | "skills">
                variant="underline"
                label={title}
                value={section}
                onChange={setSection}
                tabs={[
                  { value: "about", label: t("skills.about") },
                  { value: "skills", label: t("skillDiscover.collectionSkills"), count: members.length },
                ]}
              />
            </div>
            {section === "about" ? (
              <div className="skill-markdown skills-m2-markdown">
                <Markdown text={cleanSkillReadme(readme.text)} levels />
              </div>
            ) : (
              <SkillRows skills={members} lead={lead?.id} installed={installed} onOpen={(id) => onOpenMember(id)} />
            )}
          </>
        ) : readme.loading ? (
          <div className="skills-m2-readme-skeleton" aria-hidden="true">
            <Skeleton width="42%" height={18} />
            <Skeleton width="100%" height={14} />
            <Skeleton width="92%" height={14} />
            <Skeleton width="76%" height={14} />
          </div>
        ) : (
          <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
            <h2>{t("skillDiscover.collectionSkills")}</h2>
            <SkillRows skills={members} lead={lead?.id} installed={installed} onOpen={(id) => onOpenMember(id)} />
          </section>
        )}
      </div>

      <aside className="skills-m2-rail" aria-label={t("skills.information")}>
        {hasCover ? <MarketCover cover={collection.cover} large /> : null}
        <section className="skills-rail-section">
          <h3>{t("skills.information")}</h3>
          <dl className="plugin-props">
            {collection.publisher ? (
              <>
                <dt>{t("skillDiscover.publisher")}</dt>
                <dd>{publisherHandle(collection.publisher)}</dd>
              </>
            ) : null}
            <dt>{t("skills.title")}</dt>
            <dd>{t("skillDiscover.count", { count: members.length })}</dd>
            {repo ? (
              <>
                <dt>{t("skills.source")}</dt>
                <dd>
                  <a href={repo.href} title={repo.href} target="_blank" rel="noreferrer" className="skills-rail-link">
                    <span>{repo.label}</span>
                    <ExternalLink size="xs" aria-hidden="true" />
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
        </section>
      </aside>
    </article>
  );
}

/** A market Skill opened in MD3: README first, cover/motion stage in right hairline rail, Installs with below. */
function SkillView({
  skill,
  all,
  installed,
  projects,
  nameOf,
  partOf,
  inCollection = false,
  onOpenCollection,
  onOpenSkill,
  onInstalled,
  onOpenInstalled,
}: {
  skill: MarketSkill;
  all: MarketSkill[];
  installed: Set<string>;
  projects: Project[];
  nameOf: (id: string) => string;
  partOf?: MarketCollection;
  inCollection?: boolean;
  onOpenCollection?: (id: string) => void;
  onOpenSkill: (id: string) => void;
  onInstalled: (target: Target) => Promise<void> | void;
  onOpenInstalled: () => void;
}) {
  const readme = useMarketReadme({ kind: "skill", id: skill.id, readme: skill.readme, readmes: skill.readmes });
  const links = (skill.links ?? []).flatMap((id) => all.find((each) => each.id === id) ?? []);
  const title = localizedText(skill.displayName, skill.name);
  const description = localizedText(skill.summary, skill.description);
  const isInstalled = installed.has(skill.id);
  const repo = skillRepoLink(skill.repository ?? partOf?.repository);
  const hasCover = Boolean(skill.cover || skill.motion);
  // When a Skill has a README or linked Skills, the cover moves into the right rail so the main column
  // stays dedicated to documentation. Otherwise place the cover in the main column so there is no empty void.
  const hasRichBody = Boolean(readme.text || readme.loading || links.length);
  const coverInMain = hasCover && !hasRichBody;
  const coverInRail = hasCover && hasRichBody;

  return (
    <article className={`skills-m2-layout${!coverInRail ? " is-slim-rail" : ""}`}>
      <div className="skills-m2-main">
        <header className="skills-m2-head">
          {!hasCover ? <SkillThumb categories={skill.categories} variant="square" /> : null}
          <div className="skills-m2-head-copy">
            <h1>
              <span>{title}</span>
              {title !== skill.name ? <span className="skill-slug">{skill.name}</span> : null}
            </h1>
            <p>{description}</p>
          </div>
          <div className="skills-m2-head-actions">
            {isInstalled ? (
              <Button variant="secondary" onClick={onOpenInstalled}>
                {t("skills.open")}
              </Button>
            ) : null}
            <InstallMenu
              sources={[skill.id]}
              label={t("skillDiscover.install")}
              title={title}
              installed={isInstalled}
              projects={projects}
              onInstalled={onInstalled}
            />
          </div>
        </header>

        {coverInMain ? <MarketCover cover={skill.cover} motion={skill.motion} large /> : null}

        {readme.text ? (
          <div className="skill-markdown skills-m2-markdown">
            <Markdown text={cleanSkillReadme(readme.text)} levels />
          </div>
        ) : readme.loading ? (
          <div className="skills-m2-readme-skeleton" aria-hidden="true">
            <Skeleton width="42%" height={18} />
            <Skeleton width="100%" height={14} />
            <Skeleton width="92%" height={14} />
            <Skeleton width="76%" height={14} />
          </div>
        ) : null}

        {links.length ? (
          <section className="skills-open-section" aria-label={t("skillDiscover.installsWith")}>
            <h2>{t("skillDiscover.installsWith")}</h2>
            <SkillRows skills={links} installed={installed} onOpen={onOpenSkill} />
          </section>
        ) : null}
      </div>

      <aside className="skills-m2-rail" aria-label={t("skills.information")}>
        {coverInRail ? <MarketCover cover={skill.cover} motion={skill.motion} large /> : null}
        <section className="skills-rail-section">
          <h3>{t("skills.information")}</h3>
          <dl className="plugin-props">
            <dt>{t("skillDiscover.publisher")}</dt>
            <dd>{publisherHandle(skill.publisher)}</dd>
            {skill.categories.length ? (
              <>
                <dt>{t("skillDiscover.categories")}</dt>
                <dd>{skill.categories.map(nameOf).join(" · ")}</dd>
              </>
            ) : null}
            <dt>{t("skillDiscover.size")}</dt>
            <dd>{formatBytes(skill.size)}</dd>
            {skill.scripts ? (
              <>
                <dt>{t("skillDiscover.scripts")}</dt>
                <dd>{t("skillDiscover.scriptsHint")}</dd>
              </>
            ) : null}
            {partOf && !inCollection && onOpenCollection ? (
              <>
                <dt>{t("skillDiscover.partOf")}</dt>
                <dd>
                  <button type="button" className="skills-link" onClick={() => onOpenCollection(partOf.id)}>
                    {localizedText(partOf.displayName, partOf.title)}
                  </button>
                </dd>
              </>
            ) : null}
            {repo ? (
              <>
                <dt>{t("skills.source")}</dt>
                <dd>
                  <a href={repo.href} title={repo.href} target="_blank" rel="noreferrer" className="skills-rail-link">
                    <span>{repo.label}</span>
                    <ExternalLink size="xs" aria-hidden="true" />
                  </a>
                </dd>
              </>
            ) : null}
          </dl>
        </section>
      </aside>
    </article>
  );
}

/** Skills in one group: each opens in place, and a tick says it's installed. */
function SkillRows({ skills, lead, installed, onOpen }: { skills: MarketSkill[]; lead?: string; installed: Set<string>; onOpen: (id: string) => void }) {
  return (
    <ul className="skills-open-list">
      {skills.map((each) => (
        <li key={each.id}>
          <button type="button" className="skills-open-row" onClick={() => onOpen(each.id)}>
            <span className="skills-open-row-mark" aria-hidden="true">
              <SkillCategoryIcon categories={each.categories} size="sm" />
            </span>
            <span className="skills-open-row-text">
              <strong>
                {localizedText(each.displayName, each.name)}
                {each.id === lead ? <em>{t("skillDiscover.lead")}</em> : null}
              </strong>
              <small>{localizedText(each.summary, each.description)}</small>
            </span>
            {installed.has(each.id) ? (
              <span className="skills-open-row-done" title={t("skillDiscover.installed")}>
                <Check size="sm" />
              </span>
            ) : null}
            <ChevronRight size="sm" className="skills-open-row-go" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Install, for every project or one project; installed already, it says so and still installs somewhere else. */
function InstallMenu({
  sources,
  label,
  title,
  installed,
  projects,
  compact = false,
  onInstalled,
}: {
  sources: string[];
  label: string;
  title: string;
  installed: boolean;
  projects: Project[];
  compact?: boolean;
  onInstalled: (target: Target) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [taken, setTaken] = useState<{ target: Target; message: string }>();
  const run = async (target: Target, replace = false) => {
    setBusy(true);
    setFailed(undefined);
    setTaken(undefined);
    try {
      await install(sources, target, replace);
      await onInstalled(target);
      setBusy(false);
    } catch (cause) {
      if (conflict(cause)) setTaken({ target, message: failure(cause) });
      else setFailed(failure(cause));
      setBusy(false);
    }
  };
  const where: MenuEntry[] = [
    { label: t("skills.everyProject"), onSelect: () => void run({ scope: "global" }) },
    ...(projects.length ? ["separator" as const, ...projects.map((project) => ({ label: projectDisplayName(project), onSelect: () => void run({ scope: "project", root: project.root }) }))] : []),
  ];
  return (
    <div className={`skills-open-install${compact ? " is-compact" : ""}`}>
      <DropdownMenu
        placement="bottom-end"
        items={where}
        trigger={(props) =>
          compact ? (
            <button {...props} type="button" className="skills-action-pill is-get" disabled={busy}>
              {busy ? <Spinner size="xs" /> : label}
            </button>
          ) : (
            <Button {...props} variant={installed ? "secondary" : "primary"} disabled={busy} icon={busy ? <Spinner size="sm" /> : installed ? <Check size="sm" /> : undefined}>
              {installed ? t("skillDiscover.installed") : label}
              <ChevronDown size="sm" aria-hidden="true" />
            </Button>
          )
        }
      />
      {failed ? (
        <p className="skills-open-error" role="alert">
          {failed}
        </p>
      ) : null}
      {taken ? (
        <Dialog
          open
          size="sm"
          onClose={() => setTaken(undefined)}
          title={t("skillDiscover.replaceTitle", { name: title })}
          description={taken.message}
          footer={
            <>
              <Button onClick={() => setTaken(undefined)}>{t("common.cancel")}</Button>
              <Button variant="primary" onClick={() => void run(taken.target, true)}>
                {t("skillDiscover.replace")}
              </Button>
            </>
          }
        />
      ) : null}
    </div>
  );
}

/** Whether a motion preview URL points at a video format, ignoring any query string or hash. */
export function isMotionVideo(url: string): boolean {
  return /\.(?:mp4|webm|mov)$/i.test(url.replace(/[?#].*$/, ""));
}

/** Mounted motion layer whose readiness resets per element instance so re-hover never flashes an unloaded video frame. */
function MotionOverlay({ src, onReady, onError }: { src: string; onReady: () => void; onError: () => void }) {
  const [ready, setReady] = useState(false);
  const video = isMotionVideo(src);
  const imgRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  useEffect(() => {
    const alreadyReady = video
      ? (videoRef.current?.readyState ?? 0) >= 2
      : Boolean(imgRef.current?.complete && imgRef.current.naturalWidth > 0);
    if (alreadyReady) {
      setReady(true);
      onReadyRef.current();
    }
  }, [src, video]);
  const handleReady = () => {
    setReady(true);
    onReady();
  };
  const className = `skills-market-motion${ready ? " is-ready" : ""}`;
  return video ? (
    <video ref={videoRef} className={className} src={src} muted loop autoPlay playsInline onLoadedData={handleReady} onError={onError} />
  ) : (
    <img ref={imgRef} className={className} src={src} alt="" onLoad={handleReady} onError={onError} />
  );
}

/** Shared cover + hover/modal motion layering: keeps cover or fallback underneath until the active motion frame loads. */
function useSkillMedia(cover?: string, motion?: string) {
  const [brokenCover, setBrokenCover] = useState<string>();
  const [brokenMotion, setBrokenMotion] = useState<string>();
  const [readyMotion, setReadyMotion] = useState<string>();
  const showCover = Boolean(cover && brokenCover !== cover);
  const activeMotion = motion && brokenMotion !== motion ? motion : undefined;
  useEffect(() => {
    setReadyMotion(undefined);
  }, [activeMotion]);
  const motionReady = Boolean(activeMotion && readyMotion === activeMotion);
  const hasMedia = showCover || Boolean(activeMotion);
  const renderLayers = (fallback: ReactNode) => (
    <>
      {showCover ? (
        <img src={cover} alt="" onError={() => setBrokenCover(cover)} />
      ) : (
        <span className={`skills-media-fallback${motionReady ? " is-hidden" : ""}`}>{fallback}</span>
      )}
      {activeMotion ? (
        <MotionOverlay
          key={activeMotion}
          src={activeMotion}
          onReady={() => setReadyMotion(activeMotion)}
          onError={() => {
            setReadyMotion(undefined);
            setBrokenMotion(activeMotion);
          }}
        />
      ) : null}
    </>
  );
  return { hasMedia, renderLayers };
}

/** 84×56 3:2 thumbnail (Discover/Mine) or 48×48 square tile (modal fallback); renders cover/motion or semantic icon. */
export function SkillThumb({
  cover,
  motion,
  categories,
  variant = "wide",
}: {
  cover?: string;
  motion?: string;
  categories?: readonly string[];
  variant?: "wide" | "square";
}) {
  const { hasMedia, renderLayers } = useSkillMedia(cover, motion);
  return (
    <span className={`skills-thumb is-${variant}${hasMedia ? " has-media" : ""}`} aria-hidden="true">
      {renderLayers(<SkillCategoryIcon categories={categories} size={variant === "wide" ? "md" : "lg"} />)}
    </span>
  );
}

/** A 3:2 market cover/motion preview used in the MD3 right rail and Installed reader when a Skill has media. */
export function MarketCover({ cover, motion, large = false }: { cover?: string; motion?: string; large?: boolean }) {
  const { renderLayers } = useSkillMedia(cover, motion);
  return (
    <span className={`skills-market-cover${large ? " skills-market-cover-large" : ""}`} aria-hidden="true">
      {renderLayers(
        <span className="skills-cover-icon">
          <SkillMark size="lg" />
        </span>,
      )}
    </span>
  );
}

/** Add: Skills from a GitHub address, or a folder or ZIP on this computer, shown before they install. */
/** `from`: a GitHub repository's address, or a folder or ZIP on this computer by its path or file picker. */
export function AddSkill({ from, projects, onClose, onInstalled }: { from: "github" | "computer"; projects: Project[]; onClose: () => void; onInstalled: (name: string, target: Target) => void }) {
  const [source, setSource] = useState("");
  const [zipFile, setZipFile] = useState<File>();
  const zipInput = useRef<HTMLInputElement>(null);
  const [place, setPlace] = useState("global");
  const [preview, setPreview] = useState<{ source: string; folder: string; skills: { name: string; description: string; scripts: boolean; replaces: boolean }[] }>();
  const [reviewed, setReviewed] = useState<{ source: string; target: Target }>();
  const [selectedNames, setSelectedNames] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<GitHubRetryError>();
  const desktop = inShell();
  const choices = projects.filter((project) => isGameProject(project));
  const target: Target = place === "global" ? { scope: "global" } : { scope: "project", root: place };
  const typed = source.trim();
  const canContinue = Boolean(typed || (from === "computer" && zipFile));

  const pickFolder = async () => {
    try {
      const picked = (await shellInvoke("pick_folder", { initial: typed || null })) as string | null;
      if (picked) {
        setSource(picked);
        setZipFile(undefined);
        setFailed(undefined);
      }
    } catch (cause) {
      setFailed({ error: cause });
    }
  };

  const review = async (override?: { source: string; target: Target }) => {
    setBusy(true);
    setFailed(undefined);
    const activeTarget = override?.target ?? target;
    let resolvedSource = override?.source ?? typed;
    try {
      if (!override && from === "computer" && zipFile && !typed) resolvedSource = await upload(zipFile, zipFile.name);
      await clientFor(activeTarget).run("skill_add", { source: resolvedSource, ...(activeTarget.scope === "project" ? { project: true } : {}) });
    } catch (cause) {
      if (cause instanceof ConfirmRequired) {
        const data = cause.confirm.data as NonNullable<typeof preview>;
        setPreview(data);
        setReviewed({ source: resolvedSource, target: activeTarget });
        setSelectedNames(new Set(data.skills.map((skill) => skill.name)));
      } else setFailed({ error: cause, retry: () => void review({ source: resolvedSource, target: activeTarget }) });
    }
    setBusy(false);
  };
  const selectable = Boolean(preview && preview.skills.length > 1 && !preview.source.startsWith("market:"));
  const add = async () => {
    if (!preview || !reviewed) return;
    const chosen = selectable ? preview.skills.filter((skill) => selectedNames.has(skill.name)) : preview.skills;
    if (!chosen.length) return;
    setBusy(true);
    setFailed(undefined);
    try {
      const names = await install(
        [reviewed.source],
        reviewed.target,
        chosen.some((skill) => skill.replaces),
        selectable ? chosen.map((skill) => skill.name) : undefined,
      );
      onInstalled(names[0]!, reviewed.target);
    } catch (cause) {
      setFailed({ error: cause, retry: () => void add() });
      setBusy(false);
    }
  };
  const chosenSkills = preview ? (selectable ? preview.skills.filter((skill) => selectedNames.has(skill.name)) : preview.skills) : [];
  const replacing = chosenSkills.filter((skill) => skill.replaces);
  const reviewTarget = reviewed?.target ?? target;
  return (
    <Dialog
      open
      onClose={() => !busy && onClose()}
      size="sm"
      title={t(from === "github" ? "skills.addFromGitHub" : "skills.addFromComputer")}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={preview ? () => (setPreview(undefined), setReviewed(undefined), setFailed(undefined)) : onClose}>
            {preview ? t("skillAdd.back") : t("common.cancel")}
          </Button>
          {preview ? (
            <Button variant="primary" disabled={busy || !chosenSkills.length} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void add()}>
              {replacing.length ? t("skillAdd.replace") : chosenSkills.length > 1 ? t("skillAdd.installCount", { count: chosenSkills.length }) : t("skillDiscover.install")}
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="add-skill" disabled={busy || !canContinue} icon={busy ? <Spinner size="sm" /> : undefined}>
              {t("skillAdd.review")}
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        <div className="plugin-add-review">
          <ul className="skills-open-list">
            {preview.skills.map((skill) => {
              const row = (
                <span className="skills-open-row">
                  <span className="skills-open-row-mark" aria-hidden="true">
                    <SkillMark size="md" />
                  </span>
                  <span className="skills-open-row-text">
                    <strong>{skill.name}</strong>
                    <small>{skill.description || t("skills.noDescription")}</small>
                  </span>
                </span>
              );
              return (
                <li key={skill.name} className={selectable ? "skill-add-check-item" : undefined}>
                  {selectable ? (
                    <Checkbox
                      checked={selectedNames.has(skill.name)}
                      disabled={busy}
                      label={row}
                      onChange={(on) => {
                        setSelectedNames((current) => {
                          const next = new Set(current);
                          if (on) next.add(skill.name);
                          else next.delete(skill.name);
                          return next;
                        });
                        setFailed(undefined);
                      }}
                    />
                  ) : (
                    row
                  )}
                </li>
              );
            })}
          </ul>
          <dl className="plugin-props">
            <dt>{t("skills.source")}</dt>
            <dd>{zipFile && !typed ? zipFile.name : preview.source}</dd>
            <dt>{t("skillAdd.to")}</dt>
            <dd>{reviewTarget.scope === "global" ? t("skills.everyProject") : (choices.find((project) => project.root === reviewTarget.root)?.name ?? reviewTarget.root)}</dd>
          </dl>
          {replacing.length ? <p className="plugins-note">{t("skillAdd.replaces", { names: replacing.map((skill) => skill.name).join(", ") })}</p> : null}
          {chosenSkills.some((skill) => skill.scripts) ? <p className="plugins-note">{t("skillDiscover.scriptsHint")}</p> : null}
          {failed && rateLimitKind(failed.error) ? <GitHubRateLimitNotice failed={failed} disabled={busy} /> : failed ? <Alert tone="danger" title={failure(failed.error)} /> : null}
        </div>
      ) : (
        <form
          id="add-skill"
          className="skill-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canContinue) void review();
          }}
        >
          <Field label={t(from === "github" ? "skillAdd.github" : "skillAdd.path")} error={failed && !rateLimitKind(failed.error) ? failure(failed.error) : undefined}>
            {(field) => (
              <div className="plugin-add-source-row">
                <Input
                  {...field}
                  value={source}
                  disabled={busy}
                  onChange={(event) => {
                    setSource(event.target.value);
                    if (event.target.value.trim()) setZipFile(undefined);
                    setFailed(undefined);
                  }}
                  placeholder={from === "github" ? "https://github.com/owner/repo" : t("skillAdd.pathPlaceholder")}
                  spellCheck={false}
                />
                {from === "computer" && desktop ? (
                  <Button variant="secondary" icon={<FolderOpen size="sm" />} disabled={busy} onClick={() => void pickFolder()}>
                    {t("plugins.chooseFolder")}
                  </Button>
                ) : null}
              </div>
            )}
          </Field>
          {failed && rateLimitKind(failed.error) ? <GitHubRateLimitNotice failed={failed} disabled={busy} /> : null}
          {from === "computer" ? (
            <div className="plugin-file-picker">
              <span className="plugin-file-picker-label">{t("skillAdd.zip")}</span>
              <div className="plugin-file-picker-control">
                <button className="plugin-file-picker-button" type="button" disabled={busy} onClick={() => zipInput.current?.click()}>
                  {t("skillAdd.chooseZip")}
                </button>
                <span className={`plugin-file-picker-name${zipFile ? "" : " is-empty"}`}>{zipFile?.name ?? t("skillAdd.noZip")}</span>
                {zipFile ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setZipFile(undefined)}>
                    {t("plugins.clearKey")}
                  </Button>
                ) : null}
              </div>
              <input
                ref={zipInput}
                type="file"
                accept=".zip,application/zip"
                hidden
                onChange={(event) => {
                  const picked = event.target.files?.[0];
                  if (picked) {
                    setZipFile(picked);
                    setSource("");
                    setFailed(undefined);
                  }
                  event.target.value = "";
                }}
              />
            </div>
          ) : null}
          <Field label={t("skillAdd.to")}>
            {({ id }) => <Select id={id} label={t("skillAdd.to")} value={place} disabled={busy} onChange={(next) => { setPlace(next); setFailed(undefined); }} options={[{ value: "global", label: t("skills.everyProject") }, ...choices.map((project) => ({ value: project.root, label: projectDisplayName(project) }))]} />}
          </Field>
        </form>
      )}
    </Dialog>
  );
}
