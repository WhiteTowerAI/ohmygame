import { useEffect, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import { mediaFileInfo } from "../shared/media-files.js";
import type { MarketSkill, SkillMarketListing } from "../shared/skills.js";
import { ApiError, installMarketSkill, readMarketAsset, type SkillTarget } from "./api.js";
import { formatBytes } from "./format-bytes.js";
import { skillDisplayName } from "./composer-mentions.js";
import { appliesToLabels } from "./plugin-catalog.js";
import { t } from "./i18n.js";
import { Lightbulb } from "./icons.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import { Alert, Button, Dialog, Empty, Field, Select, Spinner } from "./ui/index.js";

const EVERY_PROJECT = "*";

/**
 * Discover: the Skills market's collections, then its Skills as covers, by
 * category. A Skill opens to install it for every project or one project.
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

  if (!listing) return error
    ? <Alert tone="danger" title={error} action={<Button size="sm" onClick={onRetry}>{t("common.retry")}</Button>} />
    : <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div>;
  if (listing.status === "off") return <Empty fill title={t("skillDiscover.off")} />;
  if (listing.status === "unavailable") return <Empty fill title={t("skillDiscover.unavailable")} description={t("skillDiscover.unavailableHint")}
    action={<Button onClick={onRetry}>{t("common.retry")}</Button>} />;

  const normalized = query.trim().toLowerCase();
  const browsing = !normalized && !category && !collection;
  // While browsing, a collection's Skills are behind its card above.
  const shown = listing.skills.filter((skill) => (!browsing || !skill.collection) && (!category || skill.categories.includes(category))
    && (!collection || skill.collection === collection)
    && (!normalized || `${skill.name} ${skillDisplayName(skill.name)} ${skill.description}`.toLowerCase().includes(normalized)));
  const used = new Set(listing.skills.flatMap((skill) => skill.categories));
  const categories = listing.categories.filter(({ id }) => used.has(id));
  const chosenCollection = collection ? listing.collections.find(({ id }) => id === collection) : undefined;

  return <div className="skills-discover">
    {listing.stale ? <Alert tone="info" title={t("skillDiscover.stale")} /> : null}
    {browsing && listing.collections.length ? <section className="skills-collections" aria-label={t("skillDiscover.collections")}>
      {listing.collections.map((each) => <button key={each.id} type="button" className="skills-collection" onClick={() => setCollection(each.id)}>
        <MarketCover cover={each.cover} name={each.title} />
        <span className="skills-collection-text">
          <strong>{each.title}</strong>
          <span className="skills-collection-count">{t("skills.count", { count: each.skills.length })}</span>
          <span className="skills-collection-description">{each.description}</span>
        </span>
      </button>)}
    </section> : null}
    {chosenCollection ? <div className="skills-collection-chosen">
      <MarketCover cover={chosenCollection.cover} name={chosenCollection.title} />
      <div><strong>{chosenCollection.title}</strong><span>{chosenCollection.description}</span></div>
      <Button size="sm" variant="ghost" onClick={() => setCollection(undefined)}>{t("skillDiscover.allSkills")}</Button>
    </div> : null}
    {categories.length ? <div className="skills-chips" role="group" aria-label={t("skillDiscover.categories")}>
      <button type="button" className="skills-chip" aria-pressed={!category} onClick={() => setCategory(undefined)}>{t("skillDiscover.all")}</button>
      {categories.map((each) => <button key={each.id} type="button" className="skills-chip" aria-pressed={category === each.id}
        onClick={() => setCategory(category === each.id ? undefined : each.id)}>{each.name}</button>)}
    </div> : null}
    {/* A collection's Skills share its cover, shown once above, so they're rows. */}
    {shown.length ? chosenCollection ? <ul className="skills-list">
      {shown.map((skill) => <li key={skill.name} className="skills-row">
        <button type="button" className="skills-row-open" onClick={() => setOpen(skill)}>
          <span className="skills-row-text">
            <span className="skills-row-title">
              <strong>{skillDisplayName(skill.name)}</strong>
              {installed.has(skill.name) ? <span className="skills-row-mark">{t("skillDiscover.installed")}</span> : null}
            </span>
            <span className="skills-row-description">{skill.description}</span>
          </span>
        </button>
      </li>)}
    </ul> : <ul className="skills-cards">
      {shown.map((skill) => <MarketCard key={skill.name} skill={skill} installed={installed.has(skill.name)} onOpen={() => setOpen(skill)} />)}
    </ul> : browsing && listing.collections.length ? null : <Empty fill title={t("skills.noMatch")} />}
    {open ? <MarketSkillDialog skill={open} listing={listing} projects={projects} installed={installed.has(open.name)}
      onClose={() => setOpen(undefined)} onInstalled={(target) => {
        setOpen(undefined);
        onInstalled(open.name, target);
      }} /> : null}
  </div>;
}

function MarketCard({ skill, installed, onOpen }: { skill: MarketSkill; installed: boolean; onOpen: () => void }): ReactNode {
  const [playing, setPlaying] = useState(false);
  return <li className="skills-card">
    <button type="button" className="skills-card-open" onClick={onOpen}
      onPointerEnter={() => setPlaying(true)} onPointerLeave={() => setPlaying(false)} onFocus={() => setPlaying(true)} onBlur={() => setPlaying(false)}>
      <MarketCover cover={skill.cover} motion={playing ? skill.motion : undefined} name={skill.name} />
      <span className="skills-card-text">
        <span className="skills-card-title">
          <strong>{skillDisplayName(skill.name)}</strong>
          {installed ? <span className="skills-row-mark">{t("skillDiscover.installed")}</span> : null}
        </span>
        <span className="skills-card-description">{skill.description}</span>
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

  const facts: [string, ReactNode][] = [
    ...(collection ? [[t("skillDiscover.collection"), collection.title] as [string, ReactNode]] : []),
    ...(categories.length ? [[t("skillDiscover.categories"), categories.join(" · ")] as [string, ReactNode]] : []),
    ...(skill.links?.length ? [[t("skillDiscover.installsWith"), skill.links.map(skillDisplayName).join(" · ")] as [string, ReactNode]] : []),
    ...(skill.projectTypes ? [[t("skills.worksWith"), appliesToLabels(skill.projectTypes).join(" · ")] as [string, ReactNode]] : []),
    [t("skills.call"), <code>${skill.name}</code>],
    [t("skills.size"), formatBytes(skill.size)],
    ...(skill.scripts ? [[t("skills.scripts"), t("skills.scriptsHint")] as [string, ReactNode]] : []),
  ];
  return <Dialog open size="md" onClose={() => { if (!busy) onClose(); }} title={skillDisplayName(skill.name)} description={skill.description}
    footer={<>
      <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant="primary" disabled={busy || (where !== EVERY_PROJECT && !choices.length)} icon={busy ? <Spinner size={14} /> : undefined}
        onClick={() => void install(taken)}>{taken ? t("skillAdd.replace") : t("skillDiscover.install")}</Button>
    </>}>
    <div className="skills-market-dialog">
      <MarketCover cover={skill.cover} motion={skill.motion} name={skill.name} large />
      <dl className="skill-detail-facts">
        {facts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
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
      : <span className="skill-cover-blank"><Lightbulb size="lg" /><span>{skillDisplayName(name).slice(0, 1)}</span></span>}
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
