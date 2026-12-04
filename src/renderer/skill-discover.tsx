import { useEffect, useId, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import { mediaFileInfo } from "../shared/media-files.js";
import type { MarketSkill, SkillMarketListing } from "../shared/skills.js";
import { ApiError, installMarketSkill, readMarketAsset, type SkillTarget } from "./api.js";
import { formatBytes } from "./format-bytes.js";
import { skillDisplayName } from "./composer-mentions.js";
import { appliesToLabels } from "./plugin-catalog.js";
import { t } from "./i18n.js";
import { ChevronRight, Skill } from "./icons.js";
import { SkillIcon } from "./skill-media.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { Alert, Button, Dialog, Empty, Field, Select, Spinner } from "./ui/index.js";

const EVERY_PROJECT = "*";

/**
 * Discover: the Skills market's collections, then all its Skills as tiles, by
 * category; a collection opens to its own. A Skill opens to install it for every project or one project.
 * See docs/skills.md.
 */
export function SkillDiscover({ listing, error, installed, projects, query, onRetry, onInstalled }: {
  listing?: SkillMarketListing;
  error?: string;
  /** Names installed anywhere. */
  installed: ReadonlySet<string>;
  projects: ProjectState[];
  query: string;
  onRetry: () => void;
  /** With the Skill that was opened: the others it links to may have come with it. */
  onInstalled: (name: string, target: SkillTarget) => void;
}): ReactNode {
  const [category, setCategory] = useState<string>();
  const [collection, setCollection] = useState<string>();
  const [open, setOpen] = useState<MarketSkill>();
  const id = useId();

  if (!listing) return error
    ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={onRetry}>{t("common.retry")}</Button>} />
    : <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div>;
  if (listing.status === "off") return <Empty fill title={t("skillDiscover.off")} />;
  if (listing.status === "unavailable") return <Empty fill title={t("skillDiscover.unavailable")} description={t("skillDiscover.unavailableHint")}
    action={<Button onClick={onRetry}>{t("common.retry")}</Button>} />;

  const normalized = query.trim().toLowerCase();
  const matches = (skill: MarketSkill) => !normalized
    || `${skill.name} ${skillDisplayName(skill.name)} ${skill.description}`.toLowerCase().includes(normalized);
  const chosenCollection = collection ? listing.collections.find(({ id }) => id === collection) : undefined;
  const used = new Set(listing.skills.flatMap((skill) => skill.categories));
  const categories = listing.categories.filter(({ id }) => used.has(id));
  const titles = new Map(listing.collections.map((each) => [each.id, each.title]));
  const dialog = open ? <MarketSkillDialog skill={open} listing={listing} projects={projects} installed={installed.has(open.name)}
    onClose={() => setOpen(undefined)} onInstalled={(target) => {
      setOpen(undefined);
      onInstalled(open.name, target);
    }} /> : null;
  const tiles = (skills: MarketSkill[], showCollection: boolean) => <ul className="skills-tiles">
    {skills.map((skill) => <MarketTile key={skill.name} skill={skill} cover={ownCover(skill, listing)} installed={installed.has(skill.name)}
      collection={showCollection && skill.collection ? titles.get(skill.collection) : undefined} onOpen={() => setOpen(skill)} />)}
  </ul>;

  // A collection opens in place of the page, its Skills as tiles under it.
  if (chosenCollection) {
    const shown = listing.skills.filter((skill) => skill.collection === chosenCollection.id && matches(skill));
    return <div className="skills-discover">
      <nav className="skill-detail-breadcrumb" aria-label={t("ui.breadcrumb")}>
        <button type="button" onClick={() => setCollection(undefined)}>{t("skills.discoverTab")}</button>
        <ChevronRight size="sm" aria-hidden="true" />
        <span>{chosenCollection.title}</span>
      </nav>
      <header className="skills-collection-chosen">
        <MarketCover cover={chosenCollection.cover} name={chosenCollection.title} />
        <div>
          <h2>{chosenCollection.title}</h2>
          <span className="skills-collection-count">{t("skills.count", { count: chosenCollection.skills.length })}</span>
          <p>{chosenCollection.description}</p>
        </div>
      </header>
      {shown.length ? tiles(shown, false) : <Empty title={t("skills.noMatch")} />}
      {dialog}
    </div>;
  }

  // Collections stay put above the Skills whatever the category, so choosing one doesn't move the page.
  const collections = listing.collections.filter((each) => !normalized
    || `${each.title} ${each.description}`.toLowerCase().includes(normalized)
    || listing.skills.some((skill) => skill.collection === each.id && matches(skill)));
  const shown = listing.skills.filter((skill) => (!category || skill.categories.includes(category)) && matches(skill));
  return <div className="skills-discover">
    {listing.stale ? <Alert tone="info" title={t("skillDiscover.stale")} /> : null}
    {collections.length ? <section className="skills-section" aria-labelledby={`${id}-collections`}>
      <h2 id={`${id}-collections`} className="skills-section-title">{t("skillDiscover.collections")}</h2>
      <div className="skills-collections">
        {collections.map((each) => <button key={each.id} type="button" className="skills-collection" onClick={() => setCollection(each.id)}>
          <MarketCover cover={each.cover} name={each.title} />
          <span className="skills-collection-text">
            <strong>{each.title}</strong>
            <span className="skills-collection-count">{t("skills.count", { count: each.skills.length })}</span>
            <span className="skills-collection-description">{each.description}</span>
          </span>
        </button>)}
      </div>
    </section> : null}
    <section className="skills-section" aria-labelledby={`${id}-skills`}>
      <h2 id={`${id}-skills`} className="skills-section-title">{t("skillDiscover.skills")}</h2>
      {categories.length ? <div className="skills-chips" role="group" aria-label={t("skillDiscover.categories")}>
        <button type="button" className="skills-chip" aria-pressed={!category} onClick={() => setCategory(undefined)}>{t("skillDiscover.all")}</button>
        {categories.map((each) => <button key={each.id} type="button" className="skills-chip" aria-pressed={category === each.id}
          onClick={() => setCategory(category === each.id ? undefined : each.id)}>{each.name}</button>)}
      </div> : null}
      {shown.length ? tiles(shown, true) : <Empty title={t("skills.noMatch")} />}
    </section>
    {dialog}
  </div>;
}

/**
 * A Skill's own cover: one a collection's Skill only borrows from its
 * collection would be the same picture on every tile.
 */
function ownCover(skill: MarketSkill, listing: SkillMarketListing): string | undefined {
  const borrowed = skill.collection ? listing.collections.find(({ id }) => id === skill.collection)?.cover : undefined;
  return skill.cover && skill.cover !== borrowed ? skill.cover : undefined;
}

function MarketTile({ skill, cover, installed, collection, onOpen }: {
  skill: MarketSkill;
  cover?: string;
  installed: boolean;
  /** Its collection's title, where the tile isn't already under it. */
  collection?: string;
  onOpen: () => void;
}): ReactNode {
  const [playing, setPlaying] = useState(false);
  const media = cover || skill.motion;
  return <li className="skills-tile">
    <button type="button" className="skills-tile-open" onClick={onOpen}
      onPointerEnter={() => setPlaying(true)} onPointerLeave={() => setPlaying(false)} onFocus={() => setPlaying(true)} onBlur={() => setPlaying(false)}>
      {media ? <MarketCover cover={cover} motion={playing ? skill.motion : undefined} name={skill.name} /> : <SkillIcon />}
      <span className="skills-tile-text">
        <span className="skills-tile-title">
          <strong>{skillDisplayName(skill.name)}</strong>
          {installed ? <span className="skills-row-mark">{t("skillDiscover.installed")}</span> : null}
        </span>
        <span className="skills-tile-description">{skill.description}</span>
        {collection ? <span className="skills-tile-collection">{collection}</span> : null}
      </span>
    </button>
  </li>;
}

/** A market Skill's page before it is installed: what it is, and where to put it. */
function MarketSkillDialog({ skill, listing, projects, installed, onClose, onInstalled }: {
  skill: MarketSkill;
  listing: SkillMarketListing;
  projects: ProjectState[];
  installed: boolean;
  onClose: () => void;
  onInstalled: (target: SkillTarget) => void;
}): ReactNode {
  const choices = projects.filter((each) => each.type !== "plugin");
  const [where, setWhere] = useState(EVERY_PROJECT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [taken, setTaken] = useState(false);
  const target: SkillTarget = where === EVERY_PROJECT ? { scope: "global" } : { scope: "project", project: where };
  const collection = skill.collection ? listing.collections.find(({ id }) => id === skill.collection) : undefined;
  const categories = skill.categories.map((id) => listing.categories.find((each) => each.id === id)?.name ?? id);

  async function install(replace: boolean): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await installMarketSkill(skill.name, target, replace);
      onInstalled(target);
    } catch (cause) {
      setTaken(cause instanceof ApiError && cause.code === "skill-taken");
      setError(cause instanceof Error ? cause.message : t("common.somethingWrong"));
      setBusy(false);
    }
  }

  const cover = ownCover(skill, listing);
  // Short facts side by side; the Skills it brings along take a line of their own.
  const facts: [string, ReactNode][] = [
    ...(collection ? [[t("skillDiscover.collection"), collection.title] as [string, ReactNode]] : []),
    ...(categories.length ? [[t("skillDiscover.categories"), categories.join(" · ")] as [string, ReactNode]] : []),
    ...(skill.projectTypes ? [[t("skills.worksWith"), appliesToLabels(skill.projectTypes).join(" · ")] as [string, ReactNode]] : []),
    [t("skills.size"), formatBytes(skill.size)],
    [t("skills.call"), <code>${skill.name}</code>],
  ];
  return <Dialog open size="md" onClose={() => { if (!busy) onClose(); }} title={skillDisplayName(skill.name)} description={skill.description}
    footer={<>
      <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={busy || (where !== EVERY_PROJECT && !choices.length)} icon={busy ? <Spinner size={14} /> : undefined}
        onClick={() => void install(taken)}>{taken ? t("skillAdd.replace") : t("skillDiscover.install")}</Button>
    </>}>
    <div className="skills-market-dialog">
      {cover || skill.motion ? <MarketCover cover={cover} motion={skill.motion} name={skill.name} large /> : null}
      <dl className="skills-market-facts">
        {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        {skill.links?.length ? <div className="skills-market-facts-wide"><dt>{t("skillDiscover.installsWith")}</dt>
          <dd>{skill.links.map(skillDisplayName).join(" · ")}</dd></div> : null}
        {skill.scripts ? <div className="skills-market-facts-wide"><dt>{t("skills.scripts")}</dt><dd>{t("skills.scriptsHint")}</dd></div> : null}
      </dl>
      {installed ? <p className="skills-market-installed">{t("skillDiscover.installedHint")}</p> : null}
      <Field label={t("skillAdd.where")}>{({ id }) => <Select id={id} label={t("skillAdd.where")} value={where} disabled={busy}
        onChange={(next) => { setWhere(next); setTaken(false); setError(undefined); }} options={[
          { value: EVERY_PROJECT, label: t("skills.everyProject") },
          ...choices.map((each) => ({ value: each.id, label: each.name })),
        ]} />}</Field>
      {error ? <Alert tone={taken ? "info" : "danger"} title={error} /> : null}
    </div>
  </Dialog>;
}

/**
 * A market Skill's or collection's cover, and its moving preview while
 * `motion` is given; its initial on a tile without a cover.
 */
function MarketCover({ cover, motion, name, large = false }: { cover?: string; motion?: string; name: string; large?: boolean }): ReactNode {
  const still = useMarketAsset(cover);
  const moving = useMarketAsset(motion);
  const video = motion && mediaFileInfo(motion)?.mediaType === "video";
  return <span className={`skills-market-cover${large ? " skills-market-cover-large" : ""}`} aria-hidden="true">
    {moving && video ? <video src={moving} muted loop autoPlay playsInline />
      : moving ? <img src={moving} alt="" />
      : still ? <img src={still} alt="" />
      : <span className="skill-cover-blank"><Skill size="lg" /><span>{skillDisplayName(name).slice(0, 1)}</span></span>}
  </span>;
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
