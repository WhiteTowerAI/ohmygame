import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PluginCategory } from "../shared/plugin-manifest.js";
import type { ProviderCapability } from "../shared/contracts.js";
import { PROVIDER_KINDS, type MarketPlugin } from "../shared/plugins.js";
import { language, t } from "./i18n.js";
import { isGatewayPlugin, pluginRoles, type PluginRole } from "../shared/plugin-roles.js";
import type { PluginsSection } from "./routes.js";
import { isOfficialPlugin, MarketPluginCard, marketSearchText, MarketTile, pluginPublisherName } from "./plugin-catalog.js";
import { PluginMarks } from "./plugin-marks.js";
import { Button, Empty } from "./ui/index.js";
import { ChevronDown, ChevronRight } from "./icons.js";

// Discover: every plugin on the market, in groups by what it is, and inside a
// group by what it's for. A group comes from what the manifest adds
// (`plugin-roles.ts`): engines, agents, AI models, or tools. Tools then go by
// the categories their authors pick, which are general on purpose
// (`PLUGIN_CATEGORIES`), so the list doesn't follow whichever plugins the
// market has today; a section the market has nothing in isn't shown. A plugin
// can be in several sections, as a model service that makes images and sound
// is in both, or one with a Skill for its models is also an art tool.

type GroupId = "engine" | "agent" | "models" | "create" | "ship" | "connect" | "more";
type SectionId = Exclude<PluginsSection, GroupId | "featured">;

interface Section {
  id: SectionId;
  /** AI models: the gateways, or the services that make a kind. */
  gateway?: true;
  kinds?: readonly ProviderCapability[];
  /** Tools: the category that puts one here; `uncategorized` takes the tools no category does. */
  category?: PluginCategory;
  uncategorized?: true;
  /** What search also finds it by, in both languages, so "配音" finds the plugins that say "speech". */
  words: readonly string[];
}

interface Group {
  id: GroupId;
  role: PluginRole;
  sections: readonly Section[];
  words: readonly string[];
}

/** The groups in the order the side list has them, each with its sections in the order a game is made. */
const GROUPS: readonly Group[] = [
  { id: "engine", role: "engines", sections: [], words: ["引擎", "平台", "小游戏", "engine", "platform", "minigame"] },
  { id: "agent", role: "agents", sections: [], words: ["智能体", "编程", "agent", "coding", "cli"] },
  { id: "models", role: "models", words: ["模型", "大模型", "model", "ai"], sections: [
    { id: "models-gateway", gateway: true, words: ["网关", "聚合", "多家", "gateway", "aggregator", "router"] },
    { id: "models-language", kinds: ["language"], words: ["语言", "对话", "llm", "chat", "text"] },
    { id: "models-image", kinds: ["image"], words: ["生图", "图片", "图像", "绘画", "image"] },
    { id: "models-video", kinds: ["video"], words: ["视频", "video"] },
    { id: "models-audio", kinds: ["audio"], words: ["声音", "音频", "配音", "语音", "音效", "音乐", "tts", "voice", "speech", "sound", "audio", "music", "sfx"] },
    { id: "models-3d", kinds: ["3d"], words: ["3d", "建模", "mesh", "glb"] },
  ] },
  { id: "create", role: "tools", words: ["创作", "素材", "资源", "create", "asset"], sections: [
    { id: "create-art", category: "art", words: ["美术", "像素", "贴图", "精灵", "立绘", "pixel", "art", "sprite", "texture", "drawing"] },
    { id: "create-3d", category: "3d", words: ["3d", "建模", "网格", "mesh"] },
    { id: "create-audio", category: "audio", words: ["声音", "音频", "音效", "音乐", "sound", "audio", "music"] },
    { id: "create-video", category: "video", words: ["视频", "过场", "video", "cutscene", "clip"] },
    { id: "create-design", category: "design", words: ["关卡", "玩法", "地图", "策划", "level", "map", "tilemap", "gameplay"] },
    { id: "create-story", category: "story", words: ["剧情", "文本", "对话", "翻译", "story", "dialogue", "narrative", "translation"] },
    { id: "create-templates", category: "templates", words: ["模板", "预设", "template", "preset", "starter"] },
  ] },
  { id: "ship", role: "tools", words: ["上线"], sections: [
    { id: "ship-testing", category: "testing", words: ["测试", "调试", "test", "debug", "qa"] },
    { id: "ship-publishing", category: "publishing", words: ["发布", "上架", "导出", "publish", "release", "export"] },
    { id: "ship-online", category: "online", words: ["联机", "排行", "存档", "运营", "广告", "multiplayer", "online", "leaderboard", "analytics"] },
  ] },
  { id: "connect", role: "tools", words: [], sections: [
    { id: "connect-workflow", category: "workflow", words: ["工作流", "流程", "workflow"] },
    { id: "connect-integration", category: "integration", words: ["连接", "集成", "消息", "机器人", "integration", "connect", "bot", "message"] },
  ] },
  { id: "more", role: "tools", words: [], sections: [
    { id: "more-theme", category: "theme", words: ["外观", "主题", "配色", "theme", "appearance"] },
    { id: "more-learning", category: "learning", words: ["教学", "教程", "课程", "learning", "tutorial", "course"] },
    { id: "other", uncategorized: true, words: [] },
  ] },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections.map((section) => ({ group, section })));
const groupOf = (id: DiscoverShelf): Group | undefined =>
  GROUPS.find((group) => group.id === id || group.sections.some((section) => section.id === id));

/**
 * Featured waits until the market's picks are made: off, the index's `featured`
 * neither adds the section nor moves a plugin up. Turning it on brings both back.
 */
const SHOW_FEATURED = false;

/** A tool's categories put it in a section; one they don't is Uncategorized. */
const categorized = (plugin: MarketPlugin) =>
  SECTIONS.some(({ section }) => section.category && plugin.categories?.includes(section.category));

/**
 * Whether a plugin is in a group's section: a model service in Gateways when it
 * is one and under each kind it makes, a tool under each category it names.
 */
function inSection(plugin: MarketPlugin, group: Group, section: Section): boolean {
  if (!pluginRoles(plugin).includes(group.role)) return false;
  if (section.gateway) return isGatewayPlugin(plugin.categories);
  if (section.kinds) return section.kinds.some((kind) => plugin.providerKinds?.includes(kind));
  if (section.category) return Boolean(plugin.categories?.includes(section.category));
  return !categorized(plugin);
}

const inGroup = (plugin: MarketPlugin, group: Group) => group.sections.length
  ? group.sections.some((section) => inSection(plugin, group, section))
  : pluginRoles(plugin).includes(group.role);

/** A search names a group or section by one of its words, or the start of one. */
const names = (query: string, words: readonly string[]) =>
  words.some((word) => query.includes(word) || (query.length >= 2 && word.startsWith(query)));

/** Featured first, in the market's order, then by name; in a kind's section, gateways last. */
function ordered(plugins: readonly MarketPlugin[], gatewaysLast = false): MarketPlugin[] {
  const featured = SHOW_FEATURED ? plugins.filter((plugin) => plugin.featured) : [];
  const last = (plugin: MarketPlugin) => gatewaysLast && isGatewayPlugin(plugin.categories) ? 1 : 0;
  return [...featured, ...plugins.filter((plugin) => !featured.includes(plugin))
    .sort((a, b) => last(a) - last(b) || a.displayName.localeCompare(b.displayName, language))];
}

type Shelf = { id: PluginsSection; plugins: MarketPlugin[] };

/**
 * The market by group and section, each with what's in it and what a search
 * leaves, empty ones included so the side list can grey them while searching.
 */
export function discoverGroups(plugins: readonly MarketPlugin[], query: string): Array<Shelf & { id: GroupId; sections: Shelf[] }> {
  return GROUPS.map((group) => {
    const named = Boolean(query) && names(query, group.words);
    const matches = (plugin: MarketPlugin, section?: Section) =>
      !query || named || (section ? names(query, section.words) : false) || marketSearchText(plugin).includes(query);
    const sections = group.sections.map((section) => ({
      id: section.id,
      plugins: ordered(plugins.filter((plugin) => inSection(plugin, group, section) && matches(plugin, section)), Boolean(section.kinds)),
    }));
    const all = group.sections.length ? [...new Set(sections.flatMap((section) => section.plugins))]
      : plugins.filter((plugin) => inGroup(plugin, group) && matches(plugin));
    return { id: group.id, plugins: ordered(all), sections };
  });
}

/**
 * What tells a card apart from its neighbours: whose it is when it isn't
 * OhMyGame's, that it is a gateway, and what it makes when that's more than
 * one kind or it is a gateway.
 */
export function marketFact(plugin: MarketPlugin): string | undefined {
  const kinds = PROVIDER_KINDS.filter((kind) => plugin.providerKinds?.includes(kind));
  const gateway = isGatewayPlugin(plugin.categories) && kinds.length > 0;
  return [
    ...(isOfficialPlugin(plugin.id) ? [] : [`${t("pluginCatalog.community")} · ${pluginPublisherName(plugin.id)}`]),
    ...(gateway ? [t("pluginCatalog.gateway")] : []),
    ...(gateway || kinds.length > 1 ? [kinds.map((kind) => t(`capability.${kind}`)).join(" · ")] : []),
  ].join(" · ") || undefined;
}

/** What Discover shows: a section, a group, or All. */
export type DiscoverShelf = PluginsSection | "all";

/** All shows this many of each group, and a way into the rest. */
const SHELF = 6;

/** A section's name says its group, as in "AI models · Image", wherever it stands alone. */
function shelfLabel(id: DiscoverShelf): string {
  const group = groupOf(id);
  if (!group || group.id === id) return t(`pluginCatalog.sections.${id}`);
  return `${t(`pluginCatalog.sections.${group.id}`)} · ${t(`pluginCatalog.sections.${id as SectionId}`)}`;
}

/**
 * What a group or section shows, in sections: a group by its sections, each
 * plugin once, in the first it's in (a gateway under Gateways), or one section.
 */
function shelfContent(groups: ReturnType<typeof discoverGroups>, shelf: DiscoverShelf): Shelf[] {
  const group = groups.find((item) => item.id === shelf);
  if (!group) return groups.flatMap((item) => item.sections).filter((section) => section.id === shelf);
  // One with a single section that has anything is shown as itself.
  if (group.sections.filter((section) => section.plugins.length).length < 2) return [group];
  return onceEach(group.sections);
}

/** Each plugin once, in the first shelf it's in. */
function onceEach(shelves: readonly Shelf[]): Shelf[] {
  const seen = new Set<string>();
  return shelves.map((shelf) => ({ ...shelf, plugins: shelf.plugins.filter((plugin) => {
    if (seen.has(plugin.id)) return false;
    seen.add(plugin.id);
    return true;
  }) })).filter((shelf) => shelf.plugins.length);
}

/** All's few of each group: ones not shown above first, then ones that were, so no group is left out. */
function firstFew(shelves: readonly Shelf[]): Shelf[] {
  const seen = new Set<string>();
  return shelves.filter((shelf) => shelf.plugins.length).map((shelf) => {
    const fresh = shelf.plugins.filter((plugin) => !seen.has(plugin.id)).slice(0, SHELF);
    const again = shelf.plugins.filter((plugin) => seen.has(plugin.id)).slice(0, SHELF - fresh.length);
    const picked = new Set([...fresh, ...again]);
    for (const plugin of fresh) seen.add(plugin.id);
    return { ...shelf, plugins: shelf.plugins.filter((plugin) => picked.has(plugin)) };
  });
}

/**
 * Discover's cards: a side list of All and the groups, a group opening to its
 * sections, and what's picked. All shows a few of each group with a way into the
 * rest; a group shows its sections and a section all of it. A search narrows
 * any of them and greys out what it left empty.
 */
export function DiscoverView({ plugins, installed, query, shelf, onShelf, onOpen }: {
  plugins: readonly MarketPlugin[];
  installed: ReadonlySet<string>;
  /** The page's search, lowercase. */
  query: string;
  shelf: DiscoverShelf;
  onShelf: (shelf: DiscoverShelf) => void;
  onOpen: (id: string) => void;
}): ReactNode {
  const main = useRef<HTMLDivElement>(null);
  const groups = discoverGroups(plugins, query);
  // The group of what's picked is open; the others open and close by hand.
  const [open, setOpen] = useState<ReadonlySet<GroupId>>(() => new Set(groupOf(shelf) ? [groupOf(shelf)!.id] : []));
  useEffect(() => {
    const group = groupOf(shelf);
    if (group) setOpen((current) => current.has(group.id) ? current : new Set([...current, group.id]));
  }, [shelf]);
  // A search lists every match once; otherwise a few of each group, and the group has the rest.
  const shown = shelf === "all" ? (query ? onceEach(groups) : firstFew(groups)) : shelfContent(groups, shelf);
  if (!groups.some((group) => group.plugins.length)) return <Empty title={t("plugins.noMatch")} />;
  const pick = (next: DiscoverShelf) => {
    onShelf(next);
    // A shelf starts at its top, wherever All was scrolled to.
    main.current?.closest<HTMLElement>(".sidebar-page")?.scrollTo({ top: 0 });
  };
  const cards = (list: readonly MarketPlugin[]) => <div className="plugins-grid">
    {list.map((plugin) => <MarketPluginCard key={plugin.id} plugin={plugin} installed={installed.has(plugin.id)} fact={marketFact(plugin)} onOpen={() => onOpen(plugin.id)} />)}
  </div>;
  const everything = groups.flatMap((group) => [group, ...group.sections]);
  const count = (id: DiscoverShelf) => id === "all" ? new Set(groups.flatMap((group) => group.plugins.map((plugin) => plugin.id))).size
    : everything.find((item) => item.id === id)?.plugins.length ?? 0;
  // The side list leaves out what the market has nothing in; a search greys what it left empty.
  const present = new Set(discoverGroups(plugins, "").flatMap((group) => [group, ...group.sections]).filter((item) => item.plugins.length).map((item) => item.id));
  const item = (id: DiscoverShelf, nested = false, toggle?: { expanded: boolean; onToggle: () => void }) =>
    <button key={id} type="button" className="plugins-rail-item" data-nested={nested ? "true" : undefined}
      data-within={toggle && id !== shelf && groupOf(shelf)?.id === id ? "true" : undefined} disabled={!count(id)}
      aria-current={id === shelf ? "true" : undefined} aria-expanded={toggle?.expanded}
      onClick={() => {
        // A group's row opens it on the first click and closes it on the next.
        if (toggle && (shelf === id || !toggle.expanded)) toggle.onToggle();
        if (shelf !== id) pick(id);
      }}>
      {toggle ? <span className="plugins-rail-chevron" aria-hidden="true">{toggle.expanded ? <ChevronDown size="sm" /> : <ChevronRight size="sm" />}</span> : null}
      <span className="plugins-rail-label">{nested ? t(`pluginCatalog.sections.${id as SectionId}`) : shelfLabel(id)}</span>
      {id === "featured" ? null : <span className="plugins-rail-count">{count(id)}</span>}
    </button>;
  return <div className="plugins-browse">
    <nav className="plugins-rail" aria-label={t("pluginCatalog.categoriesLabel")}>
      {item("all")}
      {GROUPS.filter((group) => present.has(group.id)).map((group) => {
        const sections = group.sections.filter((section) => present.has(section.id));
        if (sections.length < 2) return item(group.id);
        const expanded = open.has(group.id);
        const onToggle = () => setOpen((current) => {
          const next = new Set(current);
          if (expanded) next.delete(group.id);
          else next.add(group.id);
          return next;
        });
        return <Fragment key={group.id}>
          {item(group.id, false, { expanded, onToggle })}
          {expanded ? sections.map((section) => item(section.id, true)) : null}
        </Fragment>;
      })}
    </nav>
    <div ref={main} className="plugins-browse-main">
      {shown.length ? shown.map((section) => <section key={section.id} className="plugins-section" aria-label={shelfLabel(section.id)}>
        <div className="plugins-section-head">
          <h2>{shelf === section.id || shelf === "all" ? shelfLabel(section.id) : t(`pluginCatalog.sections.${section.id as SectionId}`)}</h2>
          {shelf === "all" && count(section.id) > section.plugins.length ? <Button variant="ghost" size="sm" onClick={() => pick(section.id)}>
            {t("pluginCatalog.showAllInSection", { count: count(section.id) })}
          </Button> : null}
        </div>
        {section.plugins.length ? cards(section.plugins) : <Empty title={t("plugins.noMatch")} />}
      </section>) : <Empty title={t("plugins.noMatch")} />}
    </div>
  </div>;
}

/**
 * Discover with a plugin open: the cards fold into one column beside its page,
 * from the section they were in, so the next one to compare is a click away.
 * Installed's list looks the same.
 */
export function DiscoverList({ plugins, installed, query, shelf, selected, hidden = false, onOpen }: {
  plugins: readonly MarketPlugin[];
  installed: ReadonlySet<string>;
  query: string;
  shelf: DiscoverShelf;
  selected: string;
  /** A narrow window shows only the plugin's page. */
  hidden?: boolean;
  onOpen: (id: string) => void;
}): ReactNode {
  const list = useRef<HTMLElement>(null);
  const groups = discoverGroups(plugins, query);
  const shown = (shelf === "all" ? onceEach(groups) : shelfContent(groups, shelf)).filter((section) => section.plugins.length);
  // The open plugin stays in view.
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  return <aside ref={list} className="installed-plugin-inventory" aria-label={t("plugins.discoverTab")} hidden={hidden}>
    {shown.length ? shown.map((section) => <section key={section.id} className="installed-plugin-group" aria-label={shelfLabel(section.id)}>
      <div className="installed-plugin-group-head"><h2>{shelfLabel(section.id)}</h2></div>
      <ul className="installed-plugin-list">
        {section.plugins.map((plugin) => <li key={plugin.id} className="installed-plugin-row">
          <button type="button" className="installed-plugin-open" aria-current={plugin.id === selected ? "true" : undefined} onClick={() => onOpen(plugin.id)}>
            <MarketTile plugin={plugin} />
            <span className="installed-plugin-label">
              <span className="installed-plugin-title">
                <span className="installed-plugin-identity"><span className="installed-plugin-name" title={plugin.displayName}>{plugin.displayName}</span></span>
                <PluginMarks marks={[installed.has(plugin.id) && "installed"]} />
              </span>
              <span className="installed-plugin-meta"><span className="discover-row-text">{marketFact(plugin) ?? plugin.description}</span></span>
            </span>
          </button>
        </li>)}
      </ul>
    </section>) : <Empty title={t("plugins.noMatch")} />}
  </aside>;
}
