import { useEffect, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import { mediaFileInfo } from "../shared/media-files.js";
import type { MarketSkill, MarketSkillCollection, SkillMarketListing } from "../shared/skills.js";
import { ApiError, installMarketSkill, readMarketAsset, type SkillTarget } from "./api.js";
import { formatBytes } from "./format-bytes.js";
import { skillDisplayName } from "./composer-mentions.js";
import { DiscoverDialog } from "./discover-dialog.js";
import { appliesToLabels } from "./plugin-catalog.js";
import { t } from "./i18n.js";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Skill } from "./icons.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { SkillIcon } from "./skill-media.js";
import { Alert, Button, Dialog, DropdownMenu, Empty, Spinner, type MenuEntry } from "./ui/index.js";

/** What Discover has open over its cards. */
export type DiscoverOpen = { collection: string } | { skill: string };

/**
 * Discover: the Skills market as one grid of cards by category, a collection
 * as one card. A card opens over the cards, and a collection's Skills open in
 * there. See docs/skills.md.
 */
export function SkillDiscover({ listing, error, installed, projects, query, opened, onOpen, onRetry, onInstalled }: {
  listing?: SkillMarketListing;
  error?: string;
  /** Names installed anywhere, to mark them. */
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
    || `${skill.name} ${skillDisplayName(skill.name)} ${skill.description}`.toLowerCase().includes(normalized);
  const inCategory = (skill: MarketSkill) => !category || skill.categories.includes(category);
  const used = new Set(listing.skills.flatMap((skill) => skill.categories));
  const categories = listing.categories.filter(({ id }) => used.has(id));
  // A collection shows while one of its Skills is in the category and matches, or the search names it.
  const collections = listing.collections.filter((each) => skillsOf(each, listing).some((skill) => inCategory(skill) && matches(skill))
    || (!category && !!normalized && `${each.title} ${each.description}`.toLowerCase().includes(normalized)));
  const loose = listing.skills.filter((skill) => !skill.collection && inCategory(skill) && matches(skill));
  const allInstalled = (collection: MarketSkillCollection) => skillsOf(collection, listing).every((skill) => installed.has(skill.name));

  // The cards in order, which the open one steps through.
  const cards: DiscoverOpen[] = [...collections.map(({ id }) => ({ collection: id })), ...loose.map(({ name }) => ({ skill: name }))];
  const openSkill = opened && "skill" in opened ? listing.skills.find(({ name }) => name === opened.skill) : undefined;
  const openCollection = opened && "collection" in opened ? listing.collections.find(({ id }) => id === opened.collection) : undefined;
  const position = cards.findIndex((card) => "skill" in card ? card.skill === openSkill?.name : card.collection === openCollection?.id);

  return <div className="skills-discover">
    {listing.stale ? <Alert tone="info" title={t("skillDiscover.stale")} /> : null}
    {categories.length ? <div className="skills-chips" role="group" aria-label={t("skillDiscover.categories")}>
      <button type="button" className="skills-chip" aria-pressed={!category} onClick={() => setCategory(undefined)}>{t("skillDiscover.all")}</button>
      {categories.map((each) => <button key={each.id} type="button" className="skills-chip" aria-pressed={category === each.id}
        onClick={() => setCategory(category === each.id ? undefined : each.id)}>{each.name}</button>)}
    </div> : null}
    {cards.length ? <ul className="skills-cards">
      {collections.map((each) => <MarketCard key={`collection:${each.id}`} title={each.title} description={each.description} cover={each.cover}
        meta={t("skills.count", { count: skillsOf(each, listing).length })} installed={allInstalled(each)} onOpen={() => onOpen({ collection: each.id })} />)}
      {loose.map((skill) => <MarketCard key={skill.name} title={skillDisplayName(skill.name)} description={skill.description} cover={skill.cover} motion={skill.motion}
        meta={categoryNames(skill, listing)} installed={installed.has(skill.name)} onOpen={() => onOpen({ skill: skill.name })} />)}
    </ul> : <Empty title={t("skills.noMatch")} />}
    {openSkill || openCollection ? <DiscoverDialog label={openCollection?.title ?? skillDisplayName(openSkill!.name)} position={position} total={cards.length}
      onStep={(by) => onOpen(cards[position + by])} onClose={() => onOpen()}>
      {openCollection ? <CollectionView key={openCollection.id} collection={openCollection} listing={listing} installed={installed} projects={projects} onInstalled={onInstalled} />
        : <MarketSkillView key={openSkill!.name} skill={openSkill!} listing={listing} installed={installed} projects={projects} hero
          onOpenCollection={(id) => onOpen({ collection: id })} onOpenSkill={(name) => onOpen({ skill: name })}
          onInstalled={(target) => onInstalled(openSkill!.name, target)} />}
    </DiscoverDialog> : null}
  </div>;
}

/** A collection's Skills, the one named as the collection first: installing it brings the rest. */
function skillsOf(collection: MarketSkillCollection, listing: SkillMarketListing): MarketSkill[] {
  const skills = listing.skills.filter((skill) => skill.collection === collection.id);
  return [...skills.filter((skill) => skill.name === collection.id), ...skills.filter((skill) => skill.name !== collection.id)];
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
  const skill = inner ? listing.skills.find(({ name }) => name === inner) : undefined;
  if (skill) return <MarketSkillView key={skill.name} skill={skill} listing={listing} installed={installed} projects={projects}
    back={{ label: collection.title, onBack: () => setInner(undefined) }}
    onOpenSkill={setInner} onInstalled={(target) => onInstalled(skill.name, target)} />;
  const types = [...new Set(skills.flatMap((each) => each.projectTypes ?? []))];
  // Installing the lead Skill brings the others it links to; without one, each is installed.
  const lead = skills.find(({ name }) => name === collection.id);
  const names = lead ? [lead.name] : skills.map(({ name }) => name);
  return <article className="skills-open">
    <div className="skills-open-main">
      <MarketCover cover={collection.cover} large />
      <header className="skills-open-title">
        <h1>{collection.title}</h1>
        <p>{[t("skills.count", { count: skills.length }), appliesToLabels(types).join(" · ")].filter(Boolean).join(" · ")}</p>
      </header>
      <InstallMenu names={names} label={t("skillDiscover.installCollection")} title={collection.title} installed={skills.every((each) => installed.has(each.name))}
        projects={projects} onInstalled={(target) => onInstalled(names[0]!, target)} />
      <p className="skills-open-text">{collection.description}</p>
    </div>
    <div className="skills-open-side">
      <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
        <h2>{t("skillDiscover.collectionSkills")}</h2>
        <SkillRows skills={skills.map((each) => ({ name: each.name, description: each.description, lead: each === lead }))} installed={installed} onOpen={setInner} />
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
  onOpenSkill: (name: string) => void;
  onInstalled: (target: SkillTarget) => void;
}): ReactNode {
  const collection = skill.collection ? listing.collections.find(({ id }) => id === skill.collection) : undefined;
  const name = skillDisplayName(skill.name);
  const links = (skill.links ?? []).flatMap((link) => listing.skills.find(({ name: each }) => each === link) ?? []);
  return <article className="skills-open">
    <div className="skills-open-main">
      {back ? <button type="button" className="skills-open-back" onClick={back.onBack}><ChevronLeft size="sm" />{back.label}</button> : null}
      {hero && skill.cover ? <MarketCover cover={skill.cover} motion={skill.motion} large />
        : <span className="skills-open-mark" aria-hidden="true"><Skill size="lg" /></span>}
      <header className="skills-open-title">
        <h1>{name}</h1>
        <p>{categoryNames(skill, listing)}</p>
      </header>
      <InstallMenu names={[skill.name]} label={t("skillDiscover.install")} title={name} installed={installed.has(skill.name)} projects={projects} onInstalled={onInstalled} />
      <p className="skills-open-text">{skill.description}</p>
    </div>
    <div className="skills-open-side">
      <section className="skills-open-section" aria-label={t("pluginCatalog.information")}>
        <h2>{t("pluginCatalog.information")}</h2>
        <dl className="plugin-props skills-open-props">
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
        <SkillRows skills={links.map((each) => ({ name: each.name, description: each.description }))} installed={installed} onOpen={onOpenSkill} />
      </section> : null}
    </div>
  </article>;
}

/** Skills in one grey group: each opens in place, and a tick says it's installed. */
function SkillRows({ skills, installed, onOpen }: {
  skills: Array<{ name: string; description: string; lead?: boolean }>;
  installed: ReadonlySet<string>;
  onOpen: (name: string) => void;
}): ReactNode {
  return <ul className="skills-open-list">
    {skills.map((each) => <li key={each.name}>
      <button type="button" className="skills-open-row" onClick={() => onOpen(each.name)}>
        <span className="skills-open-row-mark" aria-hidden="true"><Skill size="md" /></span>
        <span className="skills-open-row-text">
          <strong>{skillDisplayName(each.name)}{each.lead ? <em>{t("skillDiscover.lead")}</em> : null}</strong>
          <small>{each.description}</small>
        </span>
        {installed.has(each.name) ? <span className="skills-open-row-done" title={t("skillDiscover.installed")}><Check size="sm" /></span> : null}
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
function InstallMenu({ names, label, title, installed, projects, onInstalled }: {
  /** What to install: the lead Skill of a collection brings the rest. */
  names: string[];
  label: string;
  title: string;
  installed: boolean;
  projects: ProjectState[];
  onInstalled: (target: SkillTarget) => void;
}): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [taken, setTaken] = useState<{ target: SkillTarget; message: string }>();
  const choices = projects.filter((each) => each.type !== "plugin");
  async function install(target: SkillTarget, replace = false): Promise<void> {
    setBusy(true);
    setError(undefined);
    setTaken(undefined);
    try {
      for (const name of names) await installMarketSkill(name, target, replace);
      setBusy(false);
      onInstalled(target);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : t("common.somethingWrong");
      if (cause instanceof ApiError && cause.code === "skill-taken") setTaken({ target, message });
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
    {taken ? <Dialog open size="sm" onClose={() => setTaken(undefined)} title={t("skillDiscover.replaceTitle", { name: title })} description={taken.message}
      footer={<>
        <Button onClick={() => setTaken(undefined)}>{t("common.cancel")}</Button>
        <Button variant="primary" onClick={() => void install(taken.target, true)}>{t("skillAdd.replace")}</Button>
      </>} /> : null}
  </div>;
}

/** A collection or a Skill on Discover: its cover, then its name, what it holds and what it does. */
function MarketCard({ title, description, cover, motion, meta, installed, onOpen }: {
  title: string;
  description: string;
  cover?: string;
  motion?: string;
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
