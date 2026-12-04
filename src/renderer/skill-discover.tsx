import { useEffect, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import { mediaFileInfo } from "../shared/media-files.js";
import { OFFICIAL_SKILL_PUBLISHER, type InstallSkillsResult, type MarketSkill, type MarketSkillCollection, type SkillMarketListing } from "../shared/skills.js";
import { ApiError, installMarketSkill, readMarketAsset, type SkillTarget } from "./api.js";
import { formatBytes } from "./format-bytes.js";
import { skillDisplayName } from "./composer-mentions.js";
import { DiscoverDialog } from "./discover-dialog.js";
import { appliesToLabels, repositoryLabel, useMarketAvatar } from "./plugin-catalog.js";
import { t } from "./i18n.js";
import { Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink, Skill } from "./icons.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { SkillIcon } from "./skill-media.js";
import { Alert, Button, Dialog, DropdownMenu, Empty, Spinner, type MenuEntry } from "./ui/index.js";

/** What Discover has open over its cards. */
/** A collection or a Skill, by its market id. */
export type DiscoverOpen = { collection: string } | { skill: string };

/**
 * Discover: the Skills market as one grid of cards by category, a collection
 * as one card. A card opens over the cards, and a collection's Skills open in
 * there. See docs/skills.md.
 */
export function SkillDiscover({ listing, error, installed, projects, query, opened, onOpen, onRetry, onInstalled }: {
  listing?: SkillMarketListing;
  error?: string;
  /** The ids of the market's Skills installed anywhere, to mark them. */
  installed: ReadonlySet<string>;
  projects: ProjectState[];
  query: string;
  opened?: DiscoverOpen;
  onOpen: (open?: DiscoverOpen) => void;
  onRetry: () => void;
  onInstalled: (name: string, target: SkillTarget) => void;
}): ReactNode {
  const [category, setCategory] = useState<string>();
  if (!listing) return error
    ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={onRetry}>{t("common.retry")}</Button>} />
    : <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div>;
  if (listing.status === "off") return <Empty fill title={t("skillDiscover.off")} />;
  if (listing.status === "unavailable") return <Empty fill title={t("skillDiscover.unavailable")} description={t("skillDiscover.unavailableHint")}
    action={<Button onClick={onRetry}>{t("common.retry")}</Button>} />;

  const normalized = query.trim().toLowerCase();
  const matches = (skill: MarketSkill) => !normalized
    || `${skill.id} ${skillDisplayName(skill.name)} ${skill.description}`.toLowerCase().includes(normalized);
  const inCategory = (skill: MarketSkill) => !category || skill.categories.includes(category);
  const used = new Set(listing.skills.flatMap((skill) => skill.categories));
  const categories = listing.categories.filter(({ id }) => used.has(id));
  // A collection shows while one of its Skills is in the category and matches, or the search names it.
  const collections = listing.collections.filter((each) => skillsOf(each, listing).some((skill) => inCategory(skill) && matches(skill))
    || (!category && !!normalized && `${each.id} ${each.title} ${each.description}`.toLowerCase().includes(normalized)));
  const loose = listing.skills.filter((skill) => !skill.collection && inCategory(skill) && matches(skill));
  const allInstalled = (collection: MarketSkillCollection) => skillsOf(collection, listing).every((skill) => installed.has(skill.id));

  // The cards in order, which the open one steps through.
  const cards: DiscoverOpen[] = [...collections.map(({ id }) => ({ collection: id })), ...loose.map(({ id }) => ({ skill: id }))];
  const openSkill = opened && "skill" in opened ? listing.skills.find(({ id }) => id === opened.skill) : undefined;
  const openCollection = opened && "collection" in opened ? listing.collections.find(({ id }) => id === opened.collection) : undefined;
  const position = cards.findIndex((card) => "skill" in card ? card.skill === openSkill?.id : card.collection === openCollection?.id);

  return <div className="skills-discover">
    {listing.stale ? <Alert tone="info" title={t("skillDiscover.stale")} /> : null}
    {categories.length ? <div className="skills-chips" role="group" aria-label={t("skillDiscover.categories")}>
      <button type="button" className="skills-chip" aria-pressed={!category} onClick={() => setCategory(undefined)}>{t("skillDiscover.all")}</button>
      {categories.map((each) => <button key={each.id} type="button" className="skills-chip" aria-pressed={category === each.id}
        onClick={() => setCategory(category === each.id ? undefined : each.id)}>{each.name}</button>)}
    </div> : null}
    {cards.length ? <ul className="skills-cards">
      {collections.map((each) => <MarketCard key={`collection:${each.id}`} title={each.title} description={each.description} cover={each.cover} publisher={each}
        meta={t("skills.count", { count: skillsOf(each, listing).length })} installed={allInstalled(each)} onOpen={() => onOpen({ collection: each.id })} />)}
      {loose.map((skill) => <MarketCard key={skill.id} title={skillDisplayName(skill.name)} description={skill.description} cover={skill.cover} motion={skill.motion} publisher={skill}
        meta={categoryNames(skill, listing)} installed={installed.has(skill.id)} onOpen={() => onOpen({ skill: skill.id })} />)}
    </ul> : <Empty title={t("skills.noMatch")} />}
    {openSkill || openCollection ? <DiscoverDialog label={openCollection?.title ?? skillDisplayName(openSkill!.name)} position={position} total={cards.length}
      onStep={(by) => onOpen(cards[position + by])} onClose={() => onOpen()}>
      {openCollection ? <CollectionView key={openCollection.id} collection={openCollection} listing={listing} installed={installed} projects={projects} onInstalled={onInstalled} />
        : <MarketSkillView key={openSkill!.id} skill={openSkill!} listing={listing} installed={installed} projects={projects} hero
          onOpenCollection={(id) => onOpen({ collection: id })} onOpenSkill={(id) => onOpen({ skill: id })}
          onInstalled={(target, result) => onInstalled(installedName(result, openSkill!), target)} />}
    </DiscoverDialog> : null}
  </div>;
}

/** A collection's Skills, its main one, of the collection's id, first. */
function skillsOf(collection: MarketSkillCollection, listing: SkillMarketListing): MarketSkill[] {
  const skills = listing.skills.filter((skill) => skill.collection === collection.id);
  return [...skills.filter((skill) => skill.id === collection.id), ...skills.filter((skill) => skill.id !== collection.id)];
}

/** The name a market Skill was installed under: its own, or another beside a Skill of its name. */
function installedName(result: InstallSkillsResult, skill: MarketSkill): string {
  return result.installed.find(({ source }) => source?.type === "market" && source.id === skill.id)?.name ?? skill.name;
}

function categoryNames(skill: MarketSkill, listing: SkillMarketListing): string {
  return skill.categories.map((id) => listing.categories.find((each) => each.id === id)?.name ?? id).join(" · ");
}

/** A collection, opened: its cover, what it is, Install for all of it, and its Skills, each opening in place. */
function CollectionView({ collection, listing, installed, projects, onInstalled }: {
  collection: MarketSkillCollection;
  listing: SkillMarketListing;
  installed: ReadonlySet<string>;
  projects: ProjectState[];
  onInstalled: (name: string, target: SkillTarget) => void;
}): ReactNode {
  const [inner, setInner] = useState<string>();
  const skills = skillsOf(collection, listing);
  const skill = inner ? listing.skills.find(({ id }) => id === inner) : undefined;
  if (skill) return <MarketSkillView key={skill.id} skill={skill} listing={listing} installed={installed} projects={projects}
    back={{ label: collection.title, onBack: () => setInner(undefined) }}
    onOpenSkill={setInner} onInstalled={(target, result) => onInstalled(installedName(result, skill), target)} />;
  const types = [...new Set(skills.flatMap((each) => each.projectTypes ?? []))];
  const lead = skills.find(({ id }) => id === collection.id);
  return <article className="skills-open">
    <div className="skills-open-main">
      <MarketCover cover={collection.cover} large />
      <header className="skills-open-title">
        <h1>{collection.title}</h1>
        <p>{[t("skills.count", { count: skills.length }), appliesToLabels(types).join(" · ")].filter(Boolean).join(" · ")}</p>
      </header>
      <InstallMenu item={{ id: collection.id, collection: true }} label={t("skillDiscover.installCollection")} title={collection.title} installed={skills.every((each) => installed.has(each.id))}
        projects={projects} onInstalled={(target, result) => onInstalled(installedName(result, lead ?? skills[0]!), target)} />
      <p className="skills-open-text">{collection.description}</p>
    </div>
    <div className="skills-open-side">
      <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
        <h2>{t("skillDiscover.collectionSkills")}</h2>
        <SkillRows skills={skills.map((each) => ({ id: each.id, name: each.name, description: each.description, lead: each === lead }))} installed={installed} onOpen={setInner} />
      </section>
      <section className="skills-open-section" aria-label={t("pluginCatalog.information")}>
        <h2>{t("pluginCatalog.information")}</h2>
        <dl className="plugin-props skills-open-props">
          <dt>{t("pluginCatalog.publisher")}</dt><dd><Publisher of={collection} /></dd>
          {collection.repository ? <><dt>{t("plugins.repository")}</dt><dd><Repository repository={collection.repository} /></dd></> : null}
        </dl>
      </section>
    </div>
  </article>;
}

/** A market Skill, opened: what it is, Install, and the Skills it brings with it. */
function MarketSkillView({ skill, listing, installed, projects, hero = false, back, onOpenCollection, onOpenSkill, onInstalled }: {
  skill: MarketSkill;
  listing: SkillMarketListing;
  installed: ReadonlySet<string>;
  projects: ProjectState[];
  /** Its cover above it, when it was opened by itself. */
  hero?: boolean;
  /** Back to the collection it was opened from. */
  back?: { label: string; onBack: () => void };
  onOpenCollection?: (id: string) => void;
  onOpenSkill: (id: string) => void;
  onInstalled: (target: SkillTarget, result: InstallSkillsResult) => void;
}): ReactNode {
  const collection = skill.collection ? listing.collections.find(({ id }) => id === skill.collection) : undefined;
  const name = skillDisplayName(skill.name);
  const links = (skill.links ?? []).flatMap((link) => listing.skills.find(({ id }) => id === link) ?? []);
  return <article className="skills-open">
    <div className="skills-open-main">
      {back ? <button type="button" className="skills-open-back" onClick={back.onBack}><ChevronLeft size="sm" />{back.label}</button> : null}
      {hero && skill.cover ? <MarketCover cover={skill.cover} motion={skill.motion} large />
        : <span className="skills-open-mark" aria-hidden="true"><Skill size="lg" /></span>}
      <header className="skills-open-title">
        <h1>{name}</h1>
        <p>{categoryNames(skill, listing)}</p>
      </header>
      <InstallMenu item={{ id: skill.id }} label={t("skillDiscover.install")} title={name} installed={installed.has(skill.id)} projects={projects} onInstalled={onInstalled} />
      <p className="skills-open-text">{skill.description}</p>
    </div>
    <div className="skills-open-side">
      <section className="skills-open-section" aria-label={t("pluginCatalog.information")}>
        <h2>{t("pluginCatalog.information")}</h2>
        <dl className="plugin-props skills-open-props">
          <dt>{t("pluginCatalog.publisher")}</dt><dd><Publisher of={skill} /></dd>
          {skill.repository ? <><dt>{t("plugins.repository")}</dt><dd><Repository repository={skill.repository} /></dd></> : null}
          {skill.projectTypes ? <><dt>{t("skills.worksWith")}</dt><dd>{appliesToLabels(skill.projectTypes).join(" · ")}</dd></> : null}
          <dt>{t("skills.call")}</dt><dd className="plugins-mono">${skill.name}</dd>
          <dt>{t("skills.size")}</dt><dd>{formatBytes(skill.size)}</dd>
          {skill.scripts ? <><dt>{t("skills.scripts")}</dt><dd>{t("skills.scriptsHint")}</dd></> : null}
          {collection && !back && onOpenCollection ? <><dt>{t("skillDiscover.partOf")}</dt><dd>
            <button type="button" className="skills-link" onClick={() => onOpenCollection(collection.id)}>{collection.title}</button>
          </dd></> : null}
        </dl>
      </section>
      {links.length ? <section className="skills-open-section" aria-label={t("skillDiscover.installsWith")}>
        <h2>{t("skillDiscover.installsWith")}</h2>
        <SkillRows skills={links.map((each) => ({ id: each.id, name: each.name, description: each.description }))} installed={installed} onOpen={onOpenSkill} />
      </section> : null}
    </div>
  </article>;
}

/** Skills in one grey group: each opens in place, and a tick says it's installed. */
function SkillRows({ skills, installed, onOpen }: {
  skills: Array<{ id: string; name: string; description: string; lead?: boolean }>;
  installed: ReadonlySet<string>;
  onOpen: (id: string) => void;
}): ReactNode {
  return <ul className="skills-open-list">
    {skills.map((each) => <li key={each.id}>
      <button type="button" className="skills-open-row" onClick={() => onOpen(each.id)}>
        <span className="skills-open-row-mark" aria-hidden="true"><Skill size="md" /></span>
        <span className="skills-open-row-text">
          <strong>{skillDisplayName(each.name)}{each.lead ? <em>{t("skillDiscover.lead")}</em> : null}</strong>
          <small>{each.description}</small>
        </span>
        {installed.has(each.id) ? <span className="skills-open-row-done" title={t("skillDiscover.installed")}><Check size="sm" /></span> : null}
        <ChevronRight size="sm" className="skills-open-row-go" />
      </button>
    </li>)}
  </ul>;
}

/**
 * Install, for every project or one project. Installed already, it reads so
 * and still installs somewhere else. A Skill of the name there already is
 * replaced only after asking.
 */
function InstallMenu({ item, label, title, installed, projects, onInstalled }: {
  /** A Skill, or a collection, whose Skills not there yet are installed. */
  item: { id: string; collection?: boolean };
  label: string;
  title: string;
  installed: boolean;
  projects: ProjectState[];
  onInstalled: (target: SkillTarget, result: InstallSkillsResult) => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Taken there: by this Skill, which only a replace installs again, or by others of its name, `names`,
  // which it replaces or installs beside under the publisher's name.
  const [taken, setTaken] = useState<{ target: SkillTarget; names: string[] }>();
  const publisher = item.id.slice(0, item.id.indexOf("/"));
  const choices = projects.filter((each) => each.type !== "plugin");
  async function install(target: SkillTarget, choice?: "replace" | "rename"): Promise<void> {
    setBusy(true);
    setError(undefined);
    setTaken(undefined);
    try {
      const result = await installMarketSkill(item, target, choice);
      setBusy(false);
      onInstalled(target, result);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : t("common.somethingWrong");
      if (cause instanceof ApiError && cause.code === "skill-taken") setTaken({ target, names: cause.conflicts ?? [] });
      else setError(message);
      setBusy(false);
    }
  }
  const where: MenuEntry[] = [
    { label: t("skills.everyProject"), onSelect: () => void install({ scope: "global" }) },
    ...(choices.length ? ["separator" as const, ...choices.map((each) => ({ label: each.name, onSelect: () => void install({ scope: "project", project: each.id }) }))] : []),
  ];
  return <div className="skills-open-install">
    <DropdownMenu placement="bottom-end" items={where} trigger={(props) => installed
      ? <Button {...props} variant="secondary" disabled={busy} icon={busy ? <Spinner size={14} /> : <Check size="sm" />}>
        {t("skillDiscover.installed")}<ChevronDown size="sm" aria-hidden="true" />
      </Button>
      : <Button {...props} variant="primary" disabled={busy} icon={busy ? <Spinner size={14} /> : undefined}>
        {label}<ChevronDown size="sm" aria-hidden="true" />
      </Button>} />
    {error ? <p className="skills-open-error" role="alert">{error}</p> : null}
    {taken && !taken.names.length ? <Dialog open size="sm" onClose={() => setTaken(undefined)} title={t("skillDiscover.replaceTitle", { name: title })}
      footer={<>
        <Button onClick={() => setTaken(undefined)}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => void install(taken.target, "replace")}>{t("skillAdd.replace")}</Button>
      </>} /> : null}
    {taken?.names.length ? <Dialog open size="sm" onClose={() => setTaken(undefined)}
      title={t("skillDiscover.takenTitle", { count: taken.names.length, name: taken.names[0], names: taken.names.join(", ") })}
      description={t("skillDiscover.keepBothHint", { count: taken.names.length, name: `${taken.names[0]}-${publisher}`, names: taken.names.map((name) => `${name}-${publisher}`).join(", ") })}
      footer={<>
        <Button onClick={() => setTaken(undefined)}>{t("common.cancel")}</Button>
        <Button onClick={() => void install(taken.target, "replace")}>{t("skillAdd.replace")}</Button>
        <Button variant="primary" onClick={() => void install(taken.target, "rename")}>{t("skillDiscover.keepBoth")}</Button>
      </>} /> : null}
  </div>;
}

/** Who published a market Skill or collection. */
type Published = Pick<MarketSkill, "publisher" | "avatar">;

/** Who published it, after their GitHub avatar when the index has one and it can be read. */
function Publisher({ of, className = "" }: { of: Published; className?: string }): ReactNode {
  const avatar = useMarketAvatar(of.avatar, "skill");
  return <span className={`plugin-publisher ${className}`.trim()}>
    {avatar ? <img src={avatar} alt="" aria-hidden="true" /> : null}
    <span className="plugin-publisher-name">@{of.publisher}</span>
  </span>;
}

/** Where it's published from, as a link to the repository. */
function Repository({ repository }: { repository: string }): ReactNode {
  return <a href={`https://github.com/${repository}`} target="_blank" rel="noreferrer">{repositoryLabel(repository)}<ExternalLink size="xs" /></a>;
}

/**
 * A collection or a Skill on Discover: its cover, then its name, what it
 * holds and what it does, and who published it when that isn't OhMyGame.
 */
function MarketCard({ title, description, cover, motion, publisher, meta, installed, onOpen }: {
  title: string;
  description: string;
  cover?: string;
  motion?: string;
  publisher: Published;
  meta: string;
  installed: boolean;
  onOpen: () => void;
}): ReactNode {
  const [playing, setPlaying] = useState(false);
  return <li className="skills-card">
    <button type="button" className="skills-card-open" onClick={onOpen}
      onPointerEnter={() => setPlaying(true)} onPointerLeave={() => setPlaying(false)} onFocus={() => setPlaying(true)} onBlur={() => setPlaying(false)}>
      <MarketCover cover={cover} motion={playing ? motion : undefined} />
      <span className="skills-card-text">
        <strong className="skills-card-title">{title}</strong>
        <span className="skills-card-meta">{[meta, installed ? t("skillDiscover.installed") : ""].filter(Boolean).join(" · ")}</span>
        <span className="skills-card-description">{description}</span>
        {publisher.publisher === OFFICIAL_SKILL_PUBLISHER ? null : <Publisher of={publisher} className="skills-card-publisher" />}
      </span>
    </button>
  </li>;
}

/** A market cover, and its moving preview while `motion` is given; without a picture, the Skill mark. */
function MarketCover({ cover, motion, large = false }: { cover?: string; motion?: string; large?: boolean }): ReactNode {
  const still = useMarketAsset(cover);
  const moving = useMarketAsset(motion);
  const video = motion && mediaFileInfo(motion)?.mediaType === "video";
  return <span className={`skills-market-cover${large ? " skills-market-cover-large" : ""}`} aria-hidden="true">
    {moving && video ? <video src={moving} muted loop autoPlay playsInline />
      : moving ? <img src={moving} alt="" />
      : still ? <img src={still} alt="" />
      : <span className="skills-cover-icon"><Skill size="lg" /></span>}
  </span>;
}

/** A collection's logo: the middle of its cover, where its object sits; the Skill mark without one. */
export function CollectionLogo({ cover, large = false }: { cover?: string; large?: boolean }): ReactNode {
  const url = useMarketAsset(cover);
  return <SkillIcon large={large} icon={url ? <img src={url} alt="" /> : undefined} />;
}

function useMarketAsset(path: string | undefined): string | undefined {
  const runtime = useReadyRuntimeGeneration();
  const [state, setState] = useState<{ key?: string; url?: string }>({});
  const key = path ? `${path}:${runtime}` : undefined;
  useEffect(() => {
    if (!path || !key) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    readMarketAsset(path, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setState({ key, url: objectUrl });
    }, () => undefined);
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key]);
  return state.key === key ? state.url : undefined;
}
