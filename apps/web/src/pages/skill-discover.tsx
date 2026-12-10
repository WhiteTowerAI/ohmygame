// Discover on the Skills page: OhMyGame's (skill-discover.tsx) over `omg skill market`, and Add (skill-add-dialog.tsx)
// over `omg skill add`. The market's Skills and collections are one grid of cover cards, by category; a card opens over
// the grid with Install, for every project or one of them. A collection installs all its Skills; a Skill brings the
// ones it links to. One of the same name there already is replaced only after asking.
import { useState } from "react";
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { engine, type Project, projectClient } from "../engine.ts";
import { language, t } from "../i18n.ts";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Search, Skill as SkillMark, Spinner } from "../icons.ts";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, Input, type MenuEntry, Select, Skeleton } from "../ui/index.ts";
import { ModalPanel } from "./plugins.tsx";

export interface MarketSkill {
  id: string;
  name: string;
  publisher: string;
  description: string;
  categories: string[];
  collection?: string;
  links?: string[];
  cover?: string;
  motion?: string;
  scripts: boolean;
  size: number;
}

export interface Market {
  off?: true;
  categories?: { id: string; name: Record<string, string> }[];
  collections?: { id: string; title: string; description: string; cover?: string; skills: string[] }[];
  skills?: MarketSkill[];
  installed?: string[];
  saved?: boolean;
}

/** Where Install puts it: for every project, or one project's own. */
export type Target = { scope: "global" } | { scope: "project"; root: string };

type Open = { collection: string } | { skill: string };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const conflict = (cause: unknown) => (cause as { body?: { code?: string } }).body?.code === "conflict";
const clientFor = (target: Target): EngineClient => (target.scope === "project" ? projectClient(target.root) : engine);
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Installs `sources` (market ids, a folder, a GitHub address) at `target`; returns the names installed. */
async function install(sources: string[], target: Target, replace: boolean): Promise<string[]> {
  const names: string[] = [];
  for (const source of sources) {
    // A Skill brings the ones it links to: a collection's later ones may be in already.
    if (names.includes(source.slice(source.indexOf("/") + 1))) continue;
    const result = await clientFor(target).run("skill_add", { source, ...(target.scope === "project" ? { project: true } : {}), ...(replace ? { replace: true } : {}) }, { yes: true });
    names.push(...(result.data as { skills: { name: string }[] }).skills.map((skill) => skill.name));
  }
  return names;
}

export function SkillDiscover({ market, failed, query, projects, onRetry, onInstalled }: { market?: Market; failed?: string; query: string; projects: Project[]; onRetry: () => void; onInstalled: (name: string, target: Target) => void }) {
  const [category, setCategory] = useState<string>();
  const [open, setOpen] = useState<Open>();
  if (failed && !market)
    return (
      <Empty
        fill
        title={t("skillDiscover.unavailable")}
        description={t("skillDiscover.unavailableHint")}
        details={failed}
        action={
          <Button onClick={onRetry}>{t("common.retry")}</Button>
        }
      />
    );
  // The cards' shapes, the first time the market is read.
  if (!market)
    return (
      <div className="skills-discover">
        <ul className="skills-cards" aria-busy="true" aria-label={t("common.loading")}>
          {Array.from({ length: 8 }, (_, index) => (
            <li key={index} className="skills-card skills-card-skeleton">
              <Skeleton height="auto" radius={12} />
              <Skeleton width="55%" height={14} />
              <Skeleton width="85%" />
            </li>
          ))}
        </ul>
      </div>
    );
  if (market.off) return <Empty fill title={t("skillDiscover.off")} />;

  const skills = market.skills ?? [];
  const installed = new Set(market.installed ?? []);
  const words = query.trim().toLowerCase();
  const matches = (skill: MarketSkill) => !words || `${skill.name} ${skill.publisher} ${skill.description}`.toLowerCase().includes(words);
  const inCategory = (skill: MarketSkill) => !category || skill.categories.includes(category);
  const used = new Set(skills.flatMap((skill) => skill.categories));
  const categories = (market.categories ?? []).filter(({ id }) => used.has(id));
  const nameOf = (id: string) => {
    const names = market.categories?.find((each) => each.id === id)?.name ?? {};
    return names[language()] ?? names.en ?? id;
  };
  const membersOf = (collection: { id: string; skills: string[] }) => {
    const members = collection.skills.flatMap((id) => skills.find((skill) => skill.id === id) ?? []);
    return [...members.filter((skill) => skill.id === collection.id), ...members.filter((skill) => skill.id !== collection.id)];
  };
  // A collection shows while one of its Skills is in the category and matches, or the search names it.
  const collections = (market.collections ?? []).filter((each) => membersOf(each).some((skill) => inCategory(skill) && matches(skill)) || (!category && !!words && `${each.title} ${each.description}`.toLowerCase().includes(words)));
  const inCollections = new Set((market.collections ?? []).flatMap((each) => each.skills));
  const loose = skills.filter((skill) => !inCollections.has(skill.id) && inCategory(skill) && matches(skill));
  const openCollection = open && "collection" in open ? market.collections?.find((each) => each.id === open.collection) : undefined;
  const openSkill = open && "skill" in open ? skills.find((skill) => skill.id === open.skill) : undefined;
  const done = (name: string, target: Target) => {
    setOpen(undefined);
    onInstalled(name, target);
  };

  return (
    <div className="skills-discover">
      {market.saved ? <Alert tone="info" title={t("skillDiscover.stale")} /> : null}
      {categories.length ? (
        <div className="skills-chips" role="group" aria-label={t("skillDiscover.categories")}>
          <button type="button" className="skills-chip" aria-pressed={!category} onClick={() => setCategory(undefined)}>
            {t("skillDiscover.all")}
          </button>
          {categories.map((each) => (
            <button key={each.id} type="button" className="skills-chip" aria-pressed={category === each.id} onClick={() => setCategory(category === each.id ? undefined : each.id)}>
              {nameOf(each.id)}
            </button>
          ))}
        </div>
      ) : null}
      {collections.length || loose.length ? (
        <ul className="skills-cards">
          {collections.map((each) => (
            <MarketCard key={`collection:${each.id}`} title={each.title} description={each.description} cover={each.cover} meta={t("skillDiscover.count", { count: membersOf(each).length })} installed={membersOf(each).every((skill) => installed.has(skill.id))} onOpen={() => setOpen({ collection: each.id })} />
          ))}
          {loose.map((skill) => (
            <MarketCard key={skill.id} title={skill.name} description={skill.description} cover={skill.cover} motion={skill.motion} meta={skill.categories.map(nameOf).join(" · ")} installed={installed.has(skill.id)} onOpen={() => setOpen({ skill: skill.id })} />
          ))}
        </ul>
      ) : (
        <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} />
      )}
      {openCollection ? (
        <ModalPanel label={openCollection.title} onClose={() => setOpen(undefined)}>
          <CollectionView collection={openCollection} members={membersOf(openCollection)} all={skills} installed={installed} projects={projects} nameOf={nameOf} onInstalled={done} />
        </ModalPanel>
      ) : openSkill ? (
        <ModalPanel label={openSkill.name} onClose={() => setOpen(undefined)}>
          <SkillView
            skill={openSkill}
            all={skills}
            installed={installed}
            projects={projects}
            nameOf={nameOf}
            partOf={market.collections?.find((each) => each.skills.includes(openSkill.id))}
            onOpenCollection={(id) => setOpen({ collection: id })}
            onOpenSkill={(id) => setOpen({ skill: id })}
            onInstalled={(target) => done(openSkill.name, target)}
          />
        </ModalPanel>
      ) : null}
    </div>
  );
}

/** A collection, opened: its cover, what it is, Install for all of it, and its Skills, each opening in place. */
function CollectionView({ collection, members, all, installed, projects, nameOf, onInstalled }: { collection: { id: string; title: string; description: string; cover?: string }; members: MarketSkill[]; all: MarketSkill[]; installed: Set<string>; projects: Project[]; nameOf: (id: string) => string; onInstalled: (name: string, target: Target) => void }) {
  const [inner, setInner] = useState<string>();
  const skill = inner ? all.find(({ id }) => id === inner) : undefined;
  if (skill) return <SkillView skill={skill} all={all} installed={installed} projects={projects} nameOf={nameOf} back={{ label: collection.title, onBack: () => setInner(undefined) }} onOpenSkill={setInner} onInstalled={(target) => onInstalled(skill.name, target)} />;
  const lead = members.find(({ id }) => id === collection.id) ?? members[0];
  return (
    <article className="skills-open">
      <div className="skills-open-main">
        <MarketCover cover={collection.cover} large />
        <header className="skills-open-title">
          <h1>{collection.title}</h1>
          <p>{t("skillDiscover.count", { count: members.length })}</p>
        </header>
        <InstallMenu sources={members.map((each) => each.id)} label={t("skillDiscover.installCollection")} title={collection.title} installed={members.every((each) => installed.has(each.id))} projects={projects} onInstalled={(target) => lead && onInstalled(lead.name, target)} />
        <p className="skills-open-text">{collection.description}</p>
      </div>
      <div className="skills-open-side">
        <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
          <h2>{t("skillDiscover.collectionSkills")}</h2>
          <SkillRows skills={members} lead={lead?.id} installed={installed} onOpen={setInner} />
        </section>
      </div>
    </article>
  );
}

/** A market Skill, opened: what it is, Install, and the Skills it brings with it. */
function SkillView({ skill, all, installed, projects, nameOf, partOf, back, onOpenCollection, onOpenSkill, onInstalled }: { skill: MarketSkill; all: MarketSkill[]; installed: Set<string>; projects: Project[]; nameOf: (id: string) => string; partOf?: { id: string; title: string }; back?: { label: string; onBack: () => void }; onOpenCollection?: (id: string) => void; onOpenSkill: (id: string) => void; onInstalled: (target: Target) => void }) {
  const links = (skill.links ?? []).flatMap((id) => all.find((each) => each.id === id) ?? []);
  return (
    <article className="skills-open">
      <div className="skills-open-main">
        {back ? (
          <button type="button" className="skills-open-back" onClick={back.onBack}>
            <ChevronLeft size="sm" />
            {back.label}
          </button>
        ) : null}
        {!back && skill.cover ? (
          <MarketCover cover={skill.cover} motion={skill.motion} large />
        ) : (
          <span className="skills-open-mark" aria-hidden="true">
            <SkillMark size="lg" />
          </span>
        )}
        <header className="skills-open-title">
          <h1>{skill.name}</h1>
          <p>{skill.categories.map(nameOf).join(" · ")}</p>
        </header>
        <InstallMenu sources={[skill.id]} label={t("skillDiscover.install")} title={skill.name} installed={installed.has(skill.id)} projects={projects} onInstalled={onInstalled} />
        <p className="skills-open-text">{skill.description}</p>
      </div>
      <div className="skills-open-side">
        <section className="skills-open-section" aria-label={t("skills.information")}>
          <h2>{t("skills.information")}</h2>
          <dl className="plugin-props skills-open-props">
            <dt>{t("skillDiscover.publisher")}</dt>
            <dd>{skill.publisher}</dd>
            <dt>{t("skillDiscover.size")}</dt>
            <dd>{size(skill.size)}</dd>
            {skill.scripts ? (
              <>
                <dt>{t("skillDiscover.scripts")}</dt>
                <dd>{t("skillDiscover.scriptsHint")}</dd>
              </>
            ) : null}
            {partOf && onOpenCollection ? (
              <>
                <dt>{t("skillDiscover.partOf")}</dt>
                <dd>
                  <button type="button" className="skills-link" onClick={() => onOpenCollection(partOf.id)}>
                    {partOf.title}
                  </button>
                </dd>
              </>
            ) : null}
          </dl>
        </section>
        {links.length ? (
          <section className="skills-open-section" aria-label={t("skillDiscover.installsWith")}>
            <h2>{t("skillDiscover.installsWith")}</h2>
            <SkillRows skills={links} installed={installed} onOpen={onOpenSkill} />
          </section>
        ) : null}
      </div>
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
              <SkillMark size="md" />
            </span>
            <span className="skills-open-row-text">
              <strong>
                {each.name}
                {each.id === lead ? <em>{t("skillDiscover.lead")}</em> : null}
              </strong>
              <small>{each.description}</small>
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
function InstallMenu({ sources, label, title, installed, projects, onInstalled }: { sources: string[]; label: string; title: string; installed: boolean; projects: Project[]; onInstalled: (target: Target) => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [taken, setTaken] = useState<{ target: Target; message: string }>();
  const run = async (target: Target, replace = false) => {
    setBusy(true);
    setFailed(undefined);
    setTaken(undefined);
    try {
      await install(sources, target, replace);
      setBusy(false);
      onInstalled(target);
    } catch (cause) {
      if (conflict(cause)) setTaken({ target, message: failure(cause) });
      else setFailed(failure(cause));
      setBusy(false);
    }
  };
  const where: MenuEntry[] = [
    { label: t("skills.everyProject"), onSelect: () => void run({ scope: "global" }) },
    ...(projects.length ? ["separator" as const, ...projects.map((project) => ({ label: project.name, onSelect: () => void run({ scope: "project", root: project.root }) }))] : []),
  ];
  return (
    <div className="skills-open-install">
      <DropdownMenu
        placement="bottom-end"
        items={where}
        trigger={(props) => (
          <Button {...props} variant={installed ? "secondary" : "primary"} disabled={busy} icon={busy ? <Spinner size="sm" /> : installed ? <Check size="sm" /> : undefined}>
            {installed ? t("skillDiscover.installed") : label}
            <ChevronDown size="sm" aria-hidden="true" />
          </Button>
        )}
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

/** A collection or a Skill on Discover: its cover, then its name, what it holds and what it does. */
function MarketCard({ title, description, cover, motion, meta, installed, onOpen }: { title: string; description: string; cover?: string; motion?: string; meta: string; installed: boolean; onOpen: () => void }) {
  const [playing, setPlaying] = useState(false);
  return (
    <li className="skills-card">
      <button type="button" className="skills-card-open" onClick={onOpen} onPointerEnter={() => setPlaying(true)} onPointerLeave={() => setPlaying(false)} onFocus={() => setPlaying(true)} onBlur={() => setPlaying(false)}>
        <MarketCover cover={cover} motion={playing ? motion : undefined} />
        <span className="skills-card-text">
          <strong className="skills-card-title">{title}</strong>
          <span className="skills-card-meta">{[meta, installed ? t("skillDiscover.installed") : ""].filter(Boolean).join(" · ")}</span>
          <span className="skills-card-description">{description}</span>
        </span>
      </button>
    </li>
  );
}

/** A market cover, and its moving preview while `motion` is given; without a picture, the Skill mark. */
function MarketCover({ cover, motion, large = false }: { cover?: string; motion?: string; large?: boolean }) {
  const [broken, setBroken] = useState(false);
  const video = motion && /\.(?:mp4|webm|mov)$/i.test(motion);
  return (
    <span className={`skills-market-cover${large ? " skills-market-cover-large" : ""}`} aria-hidden="true">
      {motion && video ? (
        <video src={motion} muted loop autoPlay playsInline />
      ) : motion ? (
        <img src={motion} alt="" />
      ) : cover && !broken ? (
        <img src={cover} alt="" onError={() => setBroken(true)} />
      ) : (
        <span className="skills-cover-icon">
          <SkillMark size="lg" />
        </span>
      )}
    </span>
  );
}

/** Add: Skills from a GitHub address, or a folder or ZIP on this computer, shown before they install. */
/** `from`: a GitHub repository's address, or a folder or ZIP on this computer by its path. */
export function AddSkill({ from, projects, onClose, onInstalled }: { from: "github" | "computer"; projects: Project[]; onClose: () => void; onInstalled: (name: string, target: Target) => void }) {
  const [source, setSource] = useState("");
  const [place, setPlace] = useState("global");
  const [preview, setPreview] = useState<{ source: string; folder: string; skills: { name: string; description: string; scripts: boolean; replaces: boolean }[] }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const target: Target = place === "global" ? { scope: "global" } : { scope: "project", root: place };
  const typed = source.trim();

  const review = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      await clientFor(target).run("skill_add", { source: typed, ...(target.scope === "project" ? { project: true } : {}) });
    } catch (cause) {
      if (cause instanceof ConfirmRequired) setPreview(cause.confirm.data as NonNullable<typeof preview>);
      else setFailed(failure(cause));
    }
    setBusy(false);
  };
  const add = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      const names = await install([typed], target, preview?.skills.some((skill) => skill.replaces) ?? false);
      onInstalled(names[0]!, target);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  const replacing = preview?.skills.filter((skill) => skill.replaces) ?? [];
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t(from === "github" ? "skills.addFromGitHub" : "skills.addFromComputer")}
      footer={
        <>
          <Button variant="ghost" onClick={preview ? () => (setPreview(undefined), setFailed(undefined)) : onClose}>
            {preview ? t("skillAdd.back") : t("common.cancel")}
          </Button>
          {preview ? (
            <Button variant="primary" disabled={busy} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void add()}>
              {replacing.length ? t("skillAdd.replace") : t("skillDiscover.install")}
            </Button>
          ) : (
            <Button variant="primary" type="submit" form="add-skill" disabled={busy || !typed} icon={busy ? <Spinner size="sm" /> : undefined}>
              {t("skillAdd.review")}
            </Button>
          )}
        </>
      }
    >
      {preview ? (
        <div className="plugin-add-review">
          <ul className="skills-open-list">
            {preview.skills.map((skill) => (
              <li key={skill.name}>
                <span className="skills-open-row">
                  <span className="skills-open-row-mark" aria-hidden="true">
                    <SkillMark size="md" />
                  </span>
                  <span className="skills-open-row-text">
                    <strong>{skill.name}</strong>
                    <small>{skill.description}</small>
                  </span>
                </span>
              </li>
            ))}
          </ul>
          <dl className="plugin-props">
            <dt>{t("skills.source")}</dt>
            <dd>{preview.source}</dd>
            <dt>{t("skillAdd.to")}</dt>
            <dd>{target.scope === "global" ? t("skills.everyProject") : (projects.find((project) => project.root === target.root)?.name ?? target.root)}</dd>
          </dl>
          {replacing.length ? <p className="plugins-note">{t("skillAdd.replaces", { names: replacing.map((skill) => skill.name).join(", ") })}</p> : null}
          {preview.skills.some((skill) => skill.scripts) ? <p className="plugins-note">{t("skillDiscover.scriptsHint")}</p> : null}
          {failed ? <Alert tone="danger" title={failed} /> : null}
        </div>
      ) : (
        <form
          id="add-skill"
          className="skill-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (typed) void review();
          }}
        >
          <Field label={t(from === "github" ? "skillAdd.github" : "skillAdd.path")} error={failed}>
            {(field) => <Input {...field} value={source} onChange={(event) => setSource(event.target.value)} placeholder={from === "github" ? "https://github.com/owner/repo" : t("skillAdd.pathPlaceholder")} spellCheck={false} />}
          </Field>
          <Field label={t("skillAdd.to")}>
            {({ id }) => <Select id={id} label={t("skillAdd.to")} value={place} onChange={setPlace} options={[{ value: "global", label: t("skills.everyProject") }, ...projects.map((project) => ({ value: project.root, label: project.name }))]} />}
          </Field>
        </form>
      )}
    </Dialog>
  );
}
