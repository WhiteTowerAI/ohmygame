import { Fragment, useLayoutEffect, useRef, type ReactNode } from "react";
import type { PluginCategory } from "../shared/plugin-manifest.js";
import type { ProviderCapability } from "../shared/contracts.js";
import { PROVIDER_KINDS, type MarketPlugin } from "../shared/plugins.js";
import { language, t } from "./i18n.js";
import { isGatewayPlugin, pluginRoles, type PluginRole } from "../shared/plugin-roles.js";
import type { PluginsSection } from "./routes.js";
import { isOfficialPlugin, MarketPluginCard, marketSearchText, MarketTile, pluginPublisherName } from "./plugin-catalog.js";
import { PluginMarks } from "./plugin-marks.js";
import { Button, Empty } from "./ui/index.js";

// Discover: every plugin on the market, in sections by what it is and then
// what someone wants to do with it, rather than by the categories authors
// pick. Model services, agents, engines and tools never share a section
// (`plugin-roles.ts`), so a plugin that only adds an image model isn't listed
// among art tools. A model service can be in several sections, as one that
// makes images and sound is in both; All shows it once.

type Section = {
  id: Exclude<PluginsSection, "featured" | "other">;
  role: PluginRole;
  /** Model services: the gateways, or what a service makes. */
  gateway?: true;
  kinds?: readonly ProviderCapability[];
  /** Tools: the categories that put one here. */
  categories?: readonly PluginCategory[];
  /** What search also finds the section by, in both languages, so "配音" finds the plugins that say "speech". */
  words: readonly string[];
};

/** The sections, grouped by role in `PLUGIN_ROLES` order, then in the order a game is made. */
const SECTIONS: readonly Section[] = [
  { id: "engine", role: "engines", words: ["引擎", "平台", "小游戏", "engine", "platform", "minigame"] },
  { id: "agent", role: "agents", words: ["智能体", "编程", "agent", "coding", "cli"] },
  { id: "models-gateway", role: "models", gateway: true, words: ["网关", "聚合", "多家", "gateway", "aggregator", "router"] },
  { id: "models-language", role: "models", kinds: ["language"], words: ["大模型", "语言模型", "对话", "llm", "chat"] },
  { id: "models-image", role: "models", kinds: ["image"], words: ["生图", "图片", "图像", "绘画", "image"] },
  { id: "models-video", role: "models", kinds: ["video"], words: ["视频", "video"] },
  { id: "models-audio", role: "models", kinds: ["audio"], words: ["声音", "音频", "配音", "语音", "音效", "音乐", "tts", "voice", "speech", "sound", "audio", "music", "sfx"] },
  { id: "models-3d", role: "models", kinds: ["3d"], words: ["3d", "建模", "mesh", "glb"] },
  { id: "art", role: "tools", categories: ["art"], words: ["美术", "像素", "贴图", "精灵", "立绘", "pixel", "art", "sprite", "texture", "drawing"] },
  { id: "3d", role: "tools", categories: ["3d"], words: ["3d", "建模", "网格", "mesh"] },
  { id: "audio", role: "tools", categories: ["audio"], words: ["声音", "音频", "音效", "音乐", "sound", "audio", "music"] },
  { id: "video", role: "tools", categories: ["video"], words: ["视频", "过场", "video", "cutscene", "clip"] },
  { id: "design", role: "tools", categories: ["design", "story", "workflow", "templates"], words: ["关卡", "玩法", "地图", "剧情", "策划", "模板", "level", "map", "tilemap", "gameplay", "story", "template", "workflow"] },
  { id: "ship", role: "tools", categories: ["testing", "publishing", "online"], words: ["测试", "发布", "上架", "联机", "test", "publish", "release", "multiplayer", "online"] },
  { id: "connect", role: "tools", categories: ["integration"], words: ["连接", "集成", "消息", "机器人", "integration", "connect", "bot", "message"] },
];

/** The side list's groups that hold several sections, under a heading. */
const isGrouped = (role: PluginRole | undefined): role is "models" | "tools" => role === "models" || role === "tools";

/**
 * Featured waits until the market's picks are made: off, the index's `featured`
 * neither adds the section nor moves a plugin up. Turning it on brings both back.
 */
const SHOW_FEATURED = false;

/**
 * A model service is in Gateways when it is one, and in the section for each
 * kind it makes, a gateway after the services that make their own models. A
 * tool is in the sections its categories name.
 */
function inSection(plugin: MarketPlugin, section: Section): boolean {
  if (!pluginRoles(plugin).includes(section.role)) return false;
  if (section.gateway) return isGatewayPlugin(plugin.categories);
  if (section.kinds) return section.kinds.some((kind) => plugin.providerKinds?.includes(kind));
  if (section.categories) return section.categories.some((category) => plugin.categories?.includes(category));
  return true;
}

/** A search names a section by one of its words, or the start of one. */
const namesSection = (query: string, section: Section) =>
  section.words.some((word) => query.includes(word) || (query.length >= 2 && word.startsWith(query)));

/** Featured first, in the market's order, then by name; in a kind's section, gateways last. */
function ordered(plugins: readonly MarketPlugin[], section?: Section): MarketPlugin[] {
  const featured = SHOW_FEATURED ? plugins.filter((plugin) => plugin.featured) : [];
  const last = (plugin: MarketPlugin) => section?.kinds && isGatewayPlugin(plugin.categories) ? 1 : 0;
  return [...featured, ...plugins.filter((plugin) => !featured.includes(plugin))
    .sort((a, b) => last(a) - last(b) || a.displayName.localeCompare(b.displayName, language))];
}

/**
 * The market in sections, each with what's in it, empty ones included so the
 * side list can show them greyed while searching. Featured, once shown, comes
 * first when nothing is searched; Other holds what's in no section.
 */
export function discoverSections(plugins: readonly MarketPlugin[], query: string): { id: PluginsSection; plugins: MarketPlugin[] }[] {
  const matches = (plugin: MarketPlugin, named: boolean) => !query || named || marketSearchText(plugin).includes(query);
  const sections: { id: PluginsSection; plugins: MarketPlugin[] }[] = SECTIONS.map((section) => {
    const named = Boolean(query) && namesSection(query, section);
    return { id: section.id, plugins: ordered(plugins.filter((plugin) => inSection(plugin, section) && matches(plugin, named)), section) };
  });
  const other = plugins.filter((plugin) => !SECTIONS.some((section) => inSection(plugin, section)) && matches(plugin, false));
  return [
    ...(query || !SHOW_FEATURED ? [] : [{ id: "featured" as const, plugins: plugins.filter((plugin) => plugin.featured) }]),
    ...sections,
    { id: "other", plugins: ordered(other) },
  ];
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

/** What Discover shows: one section, or All. */
export type DiscoverShelf = PluginsSection | "all";

/** All shows this many of each section, and a way into the rest. */
const SHELF = 4;

const shelfLabel = (id: DiscoverShelf) => t(`pluginCatalog.sections.${id}`);

/** Each plugin once, in the first section it's in, so one that makes images and sound isn't listed twice. */
function onceEach(sections: readonly { id: PluginsSection; plugins: MarketPlugin[] }[]): { id: PluginsSection; plugins: MarketPlugin[] }[] {
  const seen = new Set<string>();
  return sections.map((section) => ({ ...section, plugins: section.plugins.filter((plugin) => {
    if (seen.has(plugin.id)) return false;
    seen.add(plugin.id);
    return true;
  }) })).filter((section) => section.plugins.length);
}

/** All's few of each section: ones not shown above first, then ones that were, so no section is left out. */
function shelves(sections: readonly { id: PluginsSection; plugins: MarketPlugin[] }[]): { id: PluginsSection; plugins: MarketPlugin[] }[] {
  const seen = new Set<string>();
  return sections.filter((section) => section.plugins.length).map((section) => {
    const fresh = section.plugins.filter((plugin) => !seen.has(plugin.id)).slice(0, SHELF);
    const again = section.plugins.filter((plugin) => seen.has(plugin.id)).slice(0, SHELF - fresh.length);
    const picked = new Set([...fresh, ...again]);
    for (const plugin of fresh) seen.add(plugin.id);
    return { ...section, plugins: section.plugins.filter((plugin) => picked.has(plugin)) };
  });
}

/**
 * Discover's cards: a side list of All and the sections, and what's picked.
 * All shows a few of each section with a way into the rest; a section shows all
 * of it. A search narrows either and greys out the sections it left empty.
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
  const sections = discoverSections(plugins, query);
  // A search lists every match once; otherwise a few of each section, and the section has the rest.
  // All shows a gateway under Gateways only; a kind's own section lists it too.
  const overview = query ? onceEach(sections) : shelves(sections.map((section) => SECTIONS.find((item) => item.id === section.id)?.kinds
    ? { ...section, plugins: section.plugins.filter((plugin) => !isGatewayPlugin(plugin.categories)) } : section));
  if (!overview.length) return <Empty title={t("plugins.noMatch")} />;
  const picked = shelf === "all" ? undefined : sections.find((section) => section.id === shelf);
  const pick = (next: DiscoverShelf) => {
    onShelf(next);
    // A section starts at its top, wherever All was scrolled to.
    main.current?.closest<HTMLElement>(".sidebar-page")?.scrollTo({ top: 0 });
  };
  const cards = (list: readonly MarketPlugin[]) => <div className="plugins-grid">
    {list.map((plugin) => <MarketPluginCard key={plugin.id} plugin={plugin} installed={installed.has(plugin.id)} fact={marketFact(plugin)} onOpen={() => onOpen(plugin.id)} />)}
  </div>;
  const count = (id: DiscoverShelf) => id === "all" ? new Set(sections.flatMap((section) => section.plugins.map((plugin) => plugin.id))).size
    : sections.find((section) => section.id === id)?.plugins.length ?? 0;
  // The side list leaves out what the market has nothing in; a search greys what it left empty.
  const present = new Set(discoverSections(plugins, "").filter((section) => section.plugins.length).map((section) => section.id));
  const items: DiscoverShelf[] = ["all", ...sections.filter((section) => present.has(section.id)).map((section) => section.id)];
  const group = (id: DiscoverShelf) => SECTIONS.find((section) => section.id === id)?.role;
  return <div className="plugins-browse">
    <nav className="plugins-rail" aria-label={t("pluginCatalog.categoriesLabel")}>
      {items.map((id, index) => {
        const role = group(id);
        const heading = isGrouped(role) && group(items[index - 1]!) !== role ? role : undefined;
        return <Fragment key={id}>
          {heading ? <div className="plugins-rail-heading" role="presentation">{t(`pluginCatalog.roles.${heading}`)}</div> : null}
          <button type="button" className="plugins-rail-item" disabled={!count(id)}
            aria-current={id === shelf ? "true" : undefined} onClick={() => pick(id)}>
            <span>{shelfLabel(id)}</span>
            {id === "featured" ? null : <span className="plugins-rail-count">{count(id)}</span>}
          </button>
        </Fragment>;
      })}
    </nav>
    <div ref={main} className="plugins-browse-main">
      {picked ? <section className="plugins-section" aria-label={shelfLabel(picked.id)}>
        <div className="plugins-section-head"><h2>{shelfLabel(picked.id)}</h2></div>
        {picked.plugins.length ? cards(picked.plugins) : <Empty title={t("plugins.noMatch")} />}
      </section>
      : overview.map((section) => <section key={section.id} className="plugins-section" aria-label={shelfLabel(section.id)}>
        <div className="plugins-section-head">
          <h2>{shelfLabel(section.id)}</h2>
          {count(section.id) > section.plugins.length ? <Button variant="ghost" size="sm" onClick={() => pick(section.id)}>
            {t("pluginCatalog.showAllInSection", { count: count(section.id) })}
          </Button> : null}
        </div>
        {cards(section.plugins)}
      </section>)}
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
  const sections = discoverSections(plugins, query);
  const shown = shelf === "all" ? onceEach(sections) : sections.filter((section) => section.id === shelf && section.plugins.length);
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
