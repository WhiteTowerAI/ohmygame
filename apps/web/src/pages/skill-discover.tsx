// Discover on the Skills page: OhMyGame's (skill-discover.tsx) over `omg skill market`, and Add (skill-add-dialog.tsx)
// over `omg skill add`. The market's Skills and collections are one grid of cover cards, by category; a card opens over
// the grid with Install, for every project or one of them. A collection installs all its Skills; a Skill brings the
// ones it links to. One of the same name there already is replaced only after asking.
import { useRef, useState } from "react";
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { inShell, shellInvoke } from "../appearance.ts";
import { engine, isGameProject, type Project, projectClient, projectDisplayName, upload } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { t, wordsIn } from "../i18n.ts";
import { Check, ChevronDown, ChevronLeft, ChevronRight, FolderOpen, Search, Skill as SkillMark, Spinner } from "../icons.ts";
import { Alert, Button, Checkbox, Dialog, DropdownMenu, Empty, Field, Input, type MenuEntry, Select, Skeleton } from "../ui/index.ts";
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

/** Where Install puts it: for every project, or one project's own. */
export type Target = { scope: "global" } | { scope: "project"; root: string };

type Open = { collection: string; member?: string } | { skill: string };

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const conflict = (cause: unknown) => (cause as { body?: { code?: string } }).body?.code === "conflict";
const clientFor = (target: Target): EngineClient => (target.scope === "project" ? projectClient(target.root) : engine);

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

export function SkillDiscover({ market, failed, query, projects, onRetry, onInstalled }: { market?: Market; failed?: string; query: string; projects: Project[]; onRetry: () => void; onInstalled: (name: string, target: Target, collectionId?: string) => void }) {
  const [category, setCategory] = useState<string>();
  const [open, setOpen] = useState<Open>();
  if (failed && !market)
    return (
      <Empty
        fill
        tone="error"
        title={t("skillDiscover.unavailable")}
        description={t("skillDiscover.unavailableHint")}
        details={failed}
        action={
          <Button onClick={onRetry}>{t("common.retry")}</Button>
        }
      />
    );
  // The chips and cards' shapes, the first time the market is read.
  if (!market)
    return (
      <div className="skills-discover" aria-busy="true" aria-label={t("common.loading")}>
        <div className="skills-chips-skeleton" aria-hidden="true">
          {[52, 74, 86, 68, 78].map((width, index) => (
            <Skeleton key={index} width={width} height={28} radius={999} />
          ))}
        </div>
        <ul className="skills-cards">
          {Array.from({ length: 8 }, (_, index) => (
            <li key={index} className="skills-card skills-card-skeleton">
              <Skeleton height="auto" radius={12} />
              <span className="skills-card-skeleton-copy">
                <Skeleton width="55%" height={16} />
                <Skeleton width="90%" height={14} />
                <Skeleton width="68%" height={14} />
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  if (market.off) return <Empty fill title={t("skillDiscover.off")} />;

  const skills = market.skills ?? [];
  const installed = new Set(market.installed ?? []);
  const words = query.trim().toLowerCase();
  const used = new Set(skills.flatMap((skill) => skill.categories));
  const categories = (market.categories ?? []).filter(({ id }) => used.has(id));
  const nameOf = (id: string) => localizedText(market.categories?.find((each) => each.id === id)?.name, id);
  const categoryWords = (id: string) => `${id} ${searchableWords(market.categories?.find((each) => each.id === id)?.name)}`;
  const matches = (skill: MarketSkill) =>
    !words ||
    `${skill.name} ${skill.publisher} ${skill.description} ${searchableWords(skill.displayName)} ${searchableWords(skill.summary)} ${skill.categories.map(categoryWords).join(" ")}`.toLowerCase().includes(words);
  const inCategory = (skill: MarketSkill) => !category || skill.categories.includes(category);
  const membersOf = (collection: { id: string; skills: string[] }) => {
    const members = collection.skills.flatMap((id) => skills.find((skill) => skill.id === id) ?? []);
    return [...members.filter((skill) => skill.id === collection.id), ...members.filter((skill) => skill.id !== collection.id)];
  };
  // A collection shows while one of its Skills is in the category and matches, or the search names it.
  const collections = (market.collections ?? []).filter(
    (each) =>
      membersOf(each).some((skill) => inCategory(skill) && matches(skill)) ||
      (!category && !!words && `${each.title} ${each.description} ${searchableWords(each.displayName)} ${searchableWords(each.summary)}`.toLowerCase().includes(words)),
  );
  const inCollections = new Set((market.collections ?? []).flatMap((each) => each.skills));
  const loose = skills.filter((skill) => !inCollections.has(skill.id) && inCategory(skill) && matches(skill));
  const openCollection = open && "collection" in open ? market.collections?.find((each) => each.id === open.collection) : undefined;
  const openCollectionMembers = openCollection ? membersOf(openCollection) : [];
  const openMember = open && "collection" in open && open.member ? openCollectionMembers.find((skill) => skill.id === open.member) : undefined;
  const openSkill = open && "skill" in open ? skills.find((skill) => skill.id === open.skill) : undefined;
  // Visible Discover card order (and member order inside a collection) for ← / → navigation in ModalPanel.
  const cards: Open[] = [...collections.map((each): Open => ({ collection: each.id })), ...loose.map((skill): Open => ({ skill: skill.id }))];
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
    const cardIdx = cards.findIndex((card) =>
      "collection" in card ? Boolean(openCollection && card.collection === openCollection.id) : Boolean(openSkill && card.skill === openSkill.id),
    );
    if (cards.length > 1 && cardIdx >= 0) {
      hasNav = true;
      onPrev = cardIdx > 0 ? () => setOpen(cards[cardIdx - 1]) : undefined;
      onNext = cardIdx < cards.length - 1 ? () => setOpen(cards[cardIdx + 1]) : undefined;
    }
  }
  const done = (name: string, target: Target, collectionId?: string) => {
    setOpen(undefined);
    onInstalled(name, target, collectionId);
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
            <MarketCard
              key={`collection:${each.id}`}
              title={localizedText(each.displayName, each.title)}
              description={localizedText(each.summary, each.description)}
              cover={each.cover}
              count={membersOf(each).length}
              installed={membersOf(each).every((skill) => installed.has(skill.id))}
              onOpen={() => setOpen({ collection: each.id })}
            />
          ))}
          {loose.map((skill) => (
            <MarketCard
              key={skill.id}
              title={localizedText(skill.displayName, skill.name)}
              description={localizedText(skill.summary, skill.description)}
              cover={skill.cover}
              motion={skill.motion}
              meta={skill.categories.slice(0, 1).map(nameOf).join("")}
              installed={installed.has(skill.id)}
              onOpen={() => setOpen({ skill: skill.id })}
            />
          ))}
        </ul>
      ) : (
        <Empty fill icon={<Search size="md" />} title={t("skills.noMatch")} />
      )}
      {openCollection ? (
        <ModalPanel
          label={openMember ? localizedText(openMember.displayName, openMember.name) : localizedText(openCollection.displayName, openCollection.title)}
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
            onOpenMember={(id) => setOpen({ collection: openCollection.id, ...(id ? { member: id } : {}) })}
            onOpenSkill={(id) => setOpen({ skill: id })}
            onInstalled={done}
          />
        </ModalPanel>
      ) : openSkill ? (
        <ModalPanel label={localizedText(openSkill.displayName, openSkill.name)} hasNav={hasNav} onPrev={onPrev} onNext={onNext} onClose={() => setOpen(undefined)}>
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
function CollectionView({
  collection,
  members,
  member,
  all,
  installed,
  projects,
  nameOf,
  onOpenMember,
  onOpenSkill,
  onInstalled,
}: {
  collection: MarketCollection;
  members: MarketSkill[];
  member?: MarketSkill;
  all: MarketSkill[];
  installed: Set<string>;
  projects: Project[];
  nameOf: (id: string) => string;
  onOpenMember: (id?: string) => void;
  onOpenSkill: (id: string) => void;
  onInstalled: (name: string, target: Target, collectionId?: string) => void;
}) {
  const title = localizedText(collection.displayName, collection.title);
  const description = localizedText(collection.summary, collection.description);
  if (member) {
    return (
      <SkillView
        skill={member}
        all={all}
        installed={installed}
        projects={projects}
        nameOf={nameOf}
        partOf={collection}
        back={{ label: title, onBack: () => onOpenMember(undefined) }}
        onOpenSkill={(id) => (members.some((each) => each.id === id) ? onOpenMember(id) : onOpenSkill(id))}
        onInstalled={(target) => onInstalled(member.name, target)}
      />
    );
  }
  const lead = members.find(({ id }) => id === collection.id) ?? members[0];
  const subtitle = [collection.publisher ? publisherHandle(collection.publisher) : undefined, t("skillDiscover.count", { count: members.length })].filter(Boolean).join(" · ");
  const repo = skillRepoLink(collection.repository);
  return (
    <article className="skills-open">
      <div className="skills-open-main">
        <MarketCover cover={collection.cover} large />
        <header className="skills-open-title">
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </header>
        <InstallMenu sources={members.map((each) => each.id)} label={t("skillDiscover.installCollection")} title={title} installed={members.every((each) => installed.has(each.id))} projects={projects} onInstalled={(target) => lead && onInstalled(lead.name, target, collection.id)} />
        <p className="skills-open-text">{description}</p>
        {repo ? (
          <p className="skills-open-text">
            <a href={repo.href} title={repo.href} target="_blank" rel="noreferrer">
              {repo.label}
            </a>
          </p>
        ) : null}
      </div>
      <div className="skills-open-side">
        <section className="skills-open-section" aria-label={t("skillDiscover.collectionSkills")}>
          <h2>{t("skillDiscover.collectionSkills")}</h2>
          <SkillRows skills={members} lead={lead?.id} installed={installed} onOpen={(id) => onOpenMember(id)} />
        </section>
      </div>
    </article>
  );
}

/** A market Skill, opened: what it is, Install, and the Skills it brings with it. */
function SkillView({ skill, all, installed, projects, nameOf, partOf, back, onOpenCollection, onOpenSkill, onInstalled }: { skill: MarketSkill; all: MarketSkill[]; installed: Set<string>; projects: Project[]; nameOf: (id: string) => string; partOf?: MarketCollection; back?: { label: string; onBack: () => void }; onOpenCollection?: (id: string) => void; onOpenSkill: (id: string) => void; onInstalled: (target: Target) => void }) {
  const links = (skill.links ?? []).flatMap((id) => all.find((each) => each.id === id) ?? []);
  const title = localizedText(skill.displayName, skill.name);
  const description = localizedText(skill.summary, skill.description);
  const subtitle = [...(title !== skill.name ? [skill.name] : []), ...skill.categories.map(nameOf)].join(" · ");
  const repo = skillRepoLink(skill.repository ?? partOf?.repository);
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
          <h1>{title}</h1>
          <p>{subtitle}</p>
        </header>
        <InstallMenu sources={[skill.id]} label={t("skillDiscover.install")} title={title} installed={installed.has(skill.id)} projects={projects} onInstalled={onInstalled} />
        <p className="skills-open-text">{description}</p>
      </div>
      <div className="skills-open-side">
        <section className="skills-open-section" aria-label={t("skills.information")}>
          <h2>{t("skills.information")}</h2>
          <dl className="plugin-props skills-open-props">
            <dt>{t("skillDiscover.publisher")}</dt>
            <dd>{publisherHandle(skill.publisher)}</dd>
            {repo ? (
              <>
                <dt>{t("skills.source")}</dt>
                <dd>
                  <a href={repo.href} title={repo.href} target="_blank" rel="noreferrer">
                    {repo.label}
                  </a>
                </dd>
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
            {partOf && !back && onOpenCollection ? (
              <>
                <dt>{t("skillDiscover.partOf")}</dt>
                <dd>
                  <button type="button" className="skills-link" onClick={() => onOpenCollection(partOf.id)}>
                    {localizedText(partOf.displayName, partOf.title)}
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
    ...(projects.length ? ["separator" as const, ...projects.map((project) => ({ label: projectDisplayName(project), onSelect: () => void run({ scope: "project", root: project.root }) }))] : []),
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

/** A collection or a Skill on Discover: its cover, then its title row (with count / installed mark) and description. */
function MarketCard({ title, description, cover, motion, count, meta, installed, onOpen }: { title: string; description: string; cover?: string; motion?: string; count?: number; meta?: string; installed: boolean; onOpen: () => void }) {
  const [playing, setPlaying] = useState(false);
  return (
    <li className="skills-card">
      <button type="button" className="skills-card-open" onClick={onOpen} onPointerEnter={() => setPlaying(true)} onPointerLeave={() => setPlaying(false)} onFocus={() => setPlaying(true)} onBlur={() => setPlaying(false)}>
        <MarketCover cover={cover} motion={playing ? motion : undefined} />
        <span className="skills-card-text">
          <span className="skills-card-head">
            <strong className="skills-card-title">{title}</strong>
            {installed || count !== undefined || meta ? (
              <span className="skills-card-badges">
                {installed ? (
                  <span className="skills-card-installed" title={t("skillDiscover.installed")} aria-label={t("skillDiscover.installed")}>
                    <Check size="xs" aria-hidden="true" />
                  </span>
                ) : null}
                {count !== undefined ? (
                  <span className="skills-card-count" title={t("skillDiscover.count", { count })} aria-label={t("skillDiscover.count", { count })}>
                    <SkillMark size="xs" aria-hidden="true" />
                    {count}
                  </span>
                ) : meta ? (
                  <span className="skills-card-meta-inline">{meta}</span>
                ) : null}
              </span>
            ) : null}
          </span>
          <span className="skills-card-description">{description}</span>
        </span>
      </button>
    </li>
  );
}

/** A market cover, and its moving preview while `motion` is given; without a picture, the Skill mark. */
function MarketCover({ cover, motion, large = false }: { cover?: string; motion?: string; large?: boolean }) {
  const [brokenUrl, setBrokenUrl] = useState<string>();
  const video = motion && /\.(?:mp4|webm|mov)$/i.test(motion);
  return (
    <span className={`skills-market-cover${large ? " skills-market-cover-large" : ""}`} aria-hidden="true">
      {motion && video ? (
        <video src={motion} muted loop autoPlay playsInline />
      ) : motion ? (
        <img src={motion} alt="" />
      ) : cover && brokenUrl !== cover ? (
        <img src={cover} alt="" onError={() => setBrokenUrl(cover)} />
      ) : (
        <span className="skills-cover-icon">
          <SkillMark size="lg" />
        </span>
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
