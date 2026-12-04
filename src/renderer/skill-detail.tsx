import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ProjectState } from "../shared/contracts.js";
import { mediaFileInfo } from "../shared/media-files.js";
import type { InstalledSkill, SkillFileEntry } from "../shared/skills.js";
import { listSkillFiles, readSkillFile } from "./api.js";
import { skillDisplayName } from "./composer-mentions.js";
import { appliesToLabels } from "./plugin-catalog.js";
import { formatBytes } from "./format-bytes.js";
import { language, t } from "./i18n.js";
import { ExternalLink, FileText, Folder, MoreHorizontal, Play } from "./icons.js";
import { MarkdownContent } from "./markdown-content.js";
import { usePluginTry, type TryPlugin } from "./plugin-try.js";
import { PluginHead } from "./plugin-summary.js";
import { resolveSkillPath, SkillIcon, SkillMedia, skillSourceLabel, type SkillRef } from "./skill-media.js";
import { Alert, Badge, Button, DropdownMenu, IconButton, Spinner, Tabs, type MenuEntry } from "./ui/index.js";

/** A SKILL.md's frontmatter, which the page shows as the name and description. */
const FRONTMATTER = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/;
/** Text larger than this is listed, not shown. */
const TEXT_PREVIEW_BYTES = 512 * 1024;
const TEXT_FILE = /\.(?:md|markdown|txt|json|ya?ml|toml|csv|py|m?js|cjs|ts|sh|gd|cs|lua|html|css|xml)$/i;
/** Local images and other media a README shows, Markdown or HTML. */
const README_MEDIA = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<(?:img|video|source|audio)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;

type Section = "about" | "files";

/**
 * An installed Skill's page, laid out as a plugin's: its name and next step,
 * its pictures, its README and files, and what it is beside them.
 */
export function SkillDetail({ skill, project, logo, error, actions, update, onTryPlugin }: {
  skill: InstalledSkill;
  /** Its collection's logo, in place of the Skill mark. */
  logo?: ReactNode;
  /** The project it is in, for a project's own Skill. */
  project?: ProjectState;
  error?: string;
  actions: MenuEntry[];
  /** Its update from the market, when there is one: the head's first button. */
  update?: ReactNode;
  onTryPlugin: TryPlugin;
}): ReactNode {
  const refTo: SkillRef = useMemo(() => ({ skill, project: project?.id }), [skill.scope, skill.name, project?.id]);
  const name = skillDisplayName(skill.name);
  const [files, setFiles] = useState<{ entries: SkillFileEntry[]; truncated: boolean }>();
  const [about, setAbout] = useState<{ text: string; file: string }>();
  const [loadError, setLoadError] = useState<string>();
  const [section, setSection] = useState<Section>("about");
  const [shown, setShown] = useState<string>();
  const [file, setFile] = useState<string>();

  // Read again when the Skill is replaced, as an install can add or drop its README.
  useEffect(() => {
    let current = true;
    setLoadError(undefined);
    void (async () => {
      const listed = await listSkillFiles(skill, project?.id);
      // The README as the library found it, in whatever case it is written.
      const readme = listed.entries.find((entry) => entry.kind === "file" && entry.path.toLowerCase() === "readme.md")?.path ?? "SKILL.md";
      const text = await readSkillFile(skill, project?.id, readme).then((blob) => blob.text());
      if (!current) return;
      setFiles(listed);
      setAbout({ text: readme === "SKILL.md" ? text.replace(FRONTMATTER, "") : text, file: readme });
    })().catch((cause: unknown) => {
      if (current) setLoadError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => { current = false; };
  }, [refTo, skill.installedAt, skill.size]);

  // The cover, then what the README shows, then the rest of `preview/`.
  const gallery = useMemo(() => {
    const paths = new Set<string>();
    const add = (path: string | undefined) => {
      const kind = path ? mediaFileInfo(path)?.mediaType : undefined;
      if (path && kind && kind !== "audio") paths.add(path);
    };
    add(skill.cover);
    if (about && about.file !== "SKILL.md") for (const match of about.text.matchAll(README_MEDIA)) add(resolveSkillPath("", match[1] ?? match[2]));
    for (const entry of files?.entries ?? []) if (entry.kind === "file" && entry.path.startsWith("preview/")) add(entry.path);
    return [...paths].slice(0, 12);
  }, [skill.cover, about, files]);
  const big = shown && gallery.includes(shown) ? shown : gallery[0];

  const tryIn = usePluginTry({
    displayName: name,
    suits: (each) => each.type !== "plugin",
    emptyLabel: t("skills.noProjects"),
    target: {},
    onTry: onTryPlugin,
  });
  const prompt = `$${skill.name} `;
  const source = skillSourceLabel(skill.source);
  const sourceLink = skill.source?.type === "github"
    ? `https://github.com/${skill.source.repository}${skill.source.path ? `/tree/${skill.source.commit}/${skill.source.path}` : ""}`
    : undefined;

  return <div className="plugin-page skill-page">
    <PluginHead tile={logo ?? <SkillIcon large />} title={name} description={skill.description || t("skills.noDescription")}
      badges={skill.on === false ? <Badge tone="outline">{t("skills.off")}</Badge> : undefined}>
      <div className="plugin-head-actions" ref={tryIn.anchor}>
        {update}
        <Button variant={update ? "secondary" : "primary"} icon={<Play size="sm" />} onClick={() => {
          if (project) void onTryPlugin({}, prompt, project.id);
          else tryIn.open(prompt);
        }}>{project ? t("skills.tryInProject") : t("skills.tryIn")}</Button>
        <DropdownMenu placement="bottom-end" items={actions} trigger={(props) => (
          <IconButton {...props} label={t("skills.more", { name })}><MoreHorizontal size="md" /></IconButton>
        )} />
        {tryIn.popover}
      </div>
    </PluginHead>
    {error ? <Alert tone="danger" title={error} /> : null}
    {big ? <div className="skill-gallery">
      <div className="skill-gallery-stage"><SkillMedia key={big} refTo={refTo} path={big} /></div>
      {gallery.length > 1 ? <div className="skill-gallery-strip" role="listbox" aria-label={t("skills.pictures")}>
        {gallery.map((path) => <button key={path} type="button" role="option" aria-selected={path === big}
          className="skill-gallery-thumb" title={path} onClick={() => setShown(path)}>
          <SkillMedia refTo={refTo} path={path} compact />
          {mediaFileInfo(path)?.mediaType === "video" ? <span className="skill-gallery-badge"><Play size="xs" /></span> : null}
        </button>)}
      </div> : null}
    </div> : null}
    <div className="plugin-layout">
      <div className="plugin-main">
        <Tabs<Section> variant="pills" label={name} value={section} onChange={setSection} tabs={[
          { value: "about", label: t("skills.about") },
          { value: "files", label: t("skills.files"), ...(files ? { count: files.entries.filter((entry) => entry.kind === "file").length } : {}) },
        ]} />
        {loadError ? <Alert tone="danger" title={loadError} /> : null}
        {!loadError && !about ? <div className="skills-state"><Spinner size={14} label={t("skills.loading")} />{t("skills.loading")}</div> : null}
        {about && section === "about" ? <SkillMarkdown refTo={refTo} base="" text={about.text} /> : null}
        {files && section === "files" ? <SkillFiles refTo={refTo} entries={files.entries} truncated={files.truncated} selected={file ?? about?.file ?? "SKILL.md"} onSelect={setFile} /> : null}
      </div>
      <aside className="plugin-side" aria-label={t("pluginCatalog.information")}>
        <h2>{t("pluginCatalog.information")}</h2>
        <dl className="plugin-props">
          <dt>{t("skills.usedIn")}</dt><dd>{project ? project.name : t("skills.everyProject")}</dd>
          {skill.projectTypes ? <><dt>{t("skills.worksWith")}</dt><dd>{appliesToLabels(skill.projectTypes).join(" · ")}</dd></> : null}
          <dt>{t("skills.call")}</dt><dd className="plugins-mono">${skill.name}</dd>
          {source ? <><dt>{t("skills.source")}</dt><dd>{sourceLink
            ? <a href={sourceLink} target="_blank" rel="noreferrer">{source}<ExternalLink size="xs" /></a> : <span title={source}>{source}</span>}</dd></> : null}
          {skill.installedAt ? <><dt>{t("skills.installed")}</dt><dd>{new Date(skill.installedAt).toLocaleDateString(language, { year: "numeric", month: "short", day: "numeric" })}</dd></> : null}
          <dt>{t("skills.size")}</dt><dd>{formatBytes(skill.size)}</dd>
          {skill.scripts ? <><dt>{t("skills.scripts")}</dt><dd>{t("skills.scriptsHint")}</dd></> : null}
        </dl>
      </aside>
    </div>
  </div>;
}

/** Markdown from a Skill: its pictures, video and sound come from its folder, never from the web. */
function SkillMarkdown({ refTo, base, text }: { refTo: SkillRef; base: string; text: string }): ReactNode {
  return <MarkdownContent className="skill-markdown" text={text} renderImage={(src, alt) => {
    const path = resolveSkillPath(base, src);
    if (!path) return <span className="skill-media-missing" title={src}>{alt || src}</span>;
    return <SkillMedia refTo={refTo} path={path} alt={alt} />;
  }} />;
}

function SkillFiles({ refTo, entries, truncated, selected, onSelect }: {
  refTo: SkillRef;
  entries: SkillFileEntry[];
  truncated: boolean;
  selected: string;
  onSelect: (path: string) => void;
}): ReactNode {
  const entry = entries.find(({ path }) => path === selected);
  return <div className="skill-files">
    <ul className="skill-files-tree" aria-label={t("skills.files")}>
      {entries.map((each) => {
        const depth = each.path.split("/").length - 1;
        const label = each.path.split("/").pop();
        return <li key={each.path} style={{ "--skill-file-depth": depth } as React.CSSProperties}>
          {each.kind === "folder"
            ? <span className="skill-files-folder"><Folder size="sm" />{label}</span>
            : <button type="button" aria-current={each.path === selected ? "true" : undefined} onClick={() => onSelect(each.path)}>
              <FileText size="sm" /><span>{label}</span>
            </button>}
        </li>;
      })}
      {truncated ? <li className="skill-files-more">{t("skills.moreFiles")}</li> : null}
    </ul>
    <div className="skill-files-view">{entry ? <SkillFileView key={entry.path} refTo={refTo} entry={entry} /> : null}</div>
  </div>;
}

function SkillFileView({ refTo, entry }: { refTo: SkillRef; entry: SkillFileEntry }): ReactNode {
  const media = mediaFileInfo(entry.path);
  const text = !media && TEXT_FILE.test(entry.path) && (entry.size ?? 0) <= TEXT_PREVIEW_BYTES;
  const [content, setContent] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!text) return;
    const controller = new AbortController();
    readSkillFile(refTo.skill, refTo.project, entry.path, controller.signal).then((blob) => blob.text()).then(setContent, (cause: unknown) => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => controller.abort();
  }, [refTo, entry.path, text]);
  const head = <div className="skill-files-head"><strong>{entry.path}</strong>{entry.size !== undefined ? <span>{formatBytes(entry.size)}</span> : null}</div>;
  if (media) return <>{head}<SkillMedia refTo={refTo} path={entry.path} /></>;
  if (!text) return <>{head}<p className="skill-files-none">{t("skills.noPreview")}</p></>;
  if (error) return <>{head}<Alert tone="danger" title={error} /></>;
  if (content === undefined) return <>{head}<Spinner size={14} label={t("skills.loading")} /></>;
  const folder = entry.path.includes("/") ? entry.path.slice(0, entry.path.lastIndexOf("/")) : "";
  return <>{head}{/\.(?:md|markdown)$/i.test(entry.path)
    ? <SkillMarkdown refTo={refTo} base={folder} text={entry.path === "SKILL.md" ? content.replace(FRONTMATTER, "") : content} />
    : <pre className="skill-files-text">{content}</pre>}</>;
}
