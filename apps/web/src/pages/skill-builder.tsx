// A Skill Studio project's Skill panel: inspect and edit skills/<name>/SKILL.md, monitor live description token
// budget, run `omg skill check`, hot-link globally (`omg skill dev`) with always/on-demand activation mode, vendor
// into a game project, grow into a collection, or publish to GitHub Discover.
import type { ProjectChangedEvent } from "@omg/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { engine, fileUrl, isGameProject, onNewEvents, onResync, type Project, projectClient, projectDisplayName, useCanManageHost } from "../engine.ts";
import { t, wordsIn } from "../i18n.ts";
import { CircleCheck, CirclePlus, FileText, FolderOpen, MoreHorizontal, Play, Plus, RefreshCw, Sparkles, Spinner, Upload, X } from "../icons.ts";
import { keep, kept } from "../kept.ts";
import { Markdown } from "../markdown.tsx";
import { pathName } from "../paths.ts";
import { refreshProjects, useProjects } from "../shell.tsx";
import { SkillTile } from "../skill-tile.tsx";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SegmentedControl, Select, Tabs, Textarea, useToast, type MenuEntry } from "../ui/index.ts";
import { TryProject } from "./plugins.tsx";
import type { Market } from "./skill-discover.tsx";
import { SkillPublish } from "./skill-publish.tsx";
import type { OpenFile } from "./project.tsx";
import { shouldReloadSkillContent, shouldReloadSkillStudio } from "./project-refresh.ts";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

type Client = ReturnType<typeof projectClient>;

export interface SkillLabCase {
  id: string;
  prompt: string;
  mode: "natural" | "direct";
  skill?: string;
  note?: string;
}

export interface StudioSkill {
  name: string;
  folder: string;
  relative: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
  cover?: string;
  coverVersion?: string;
  descriptionChars: number;
  estimatedTokens: number;
  bodyTokens: number;
  files: number;
  bytes: number;
  scripts: boolean;
  errors: string[];
  warnings: string[];
  linked: boolean;
  mode: "always" | "on-demand";
  installedFrom?: string;
  filesList: string[];
}

export interface ProjectSkillStudio {
  folder: string;
  relative: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  skills: StudioSkill[];
  collection?: { repository?: string; title?: string; description?: string };
  labCases: SkillLabCase[];
  sandbox: { files: number; hasGame: boolean };
}

export interface ProjectSkillState {
  studio: ProjectSkillStudio | null | undefined;
  linking: boolean;
  failed?: string;
  reload: () => Promise<ProjectSkillStudio | null | undefined>;
  link: (mode?: "always" | "on-demand") => Promise<void>;
}

const STARTERS = ["artStyle", "gameFeel", "workflow", "collection"] as const;
const PLACEHOLDER_DESC = /^What .+ does, and when agents should use it\.$/i;
const DESCRIPTION_RECOMMENDED = 300;
const DESCRIPTION_MAX = 1024;

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const stripFrontmatter = (text: string) => text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");

/** Live `project_skill` state shared across Skill Studio's Dock, SkillBuilder, and SkillLab. */
export function useProjectSkill(client: Client, root: string, active: boolean): ProjectSkillState {
  const [studio, setStudio] = useState<ProjectSkillStudio | null>();
  const [linking, setLinking] = useState(false);
  const [failed, setFailed] = useState<string>();
  const loadSeq = useRef(0);
  const lastSignature = useRef<string | undefined>(undefined);
  const studioRef = useRef<ProjectSkillStudio | null | undefined>(undefined);
  studioRef.current = studio;

  const reload = useCallback(async () => {
    if (!active) return null;
    const seq = ++loadSeq.current;
    try {
      const found = ((await client.run("project_skill", {})).data as { studio: ProjectSkillStudio | null }).studio;
      if (seq !== loadSeq.current) return undefined;
      setStudio(found);
      setFailed(undefined);
      if (found) {
        const signature = found.skills
          .map(
            (s) =>
              `${s.name}\0${s.description}\0${JSON.stringify(s.displayName ?? "")}\0${JSON.stringify(s.summary ?? "")}\0${s.cover ?? ""}\0${s.coverVersion ?? ""}\0${(s.categories ?? []).join(",")}\0${s.linked ? "1" : "0"}`,
          )
          .join("\n");
        if (lastSignature.current !== undefined && lastSignature.current !== signature) {
          void refreshProjects();
        }
        lastSignature.current = signature;
      }
      return found;
    } catch (cause) {
      if (seq === loadSeq.current) setFailed(failure(cause));
      return undefined;
    }
  }, [active, client]);

  const scheduleReload = useCoalescedLoader(reload);

  useEffect(() => {
    lastSignature.current = undefined;
    setStudio(active ? undefined : null);
    setFailed(undefined);
    if (active) scheduleReload();
    return () => {
      loadSeq.current++;
    };
  }, [active, scheduleReload, root]);

  useEffect(() => {
    if (!active) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "skills.changed") {
        const data = event.data as { project?: string };
        if (!data.project || data.project === root) scheduleReload();
      } else if (event.type === "project.changed") {
        const data = event.data as ProjectChangedEvent;
        if (data.project === root && shouldReloadSkillStudio(data, studioRef.current?.relative)) scheduleReload();
      } else if (event.type === "chat.status") {
        const data = event.data as { project?: string; status?: string };
        if (data.project === root && data.status === "idle") scheduleReload();
      }
    });
    const stopResync = onResync(() => {
      scheduleReload();
    });
    return () => {
      stopEvents();
      stopResync();
    };
  }, [active, scheduleReload, root]);

  const link = useCallback(
    async (mode: "always" | "on-demand" = "on-demand") => {
      if (!studio || linking) return;
      setLinking(true);
      setFailed(undefined);
      try {
        await client.run("skill_dev", { folder: studio.folder, replace: true, mode }, { yes: true });
        await reload();
      } catch (cause) {
        const message = failure(cause);
        setFailed(message);
        throw new Error(message);
      } finally {
        setLinking(false);
      }
    },
    [client, linking, reload, studio],
  );

  return { studio, linking, failed, reload, link };
}

export function SkillBuilder({
  client,
  root,
  state,
  onOpenLab,
  onPrompt,
  onOpenFile,
}: {
  client: Client;
  root: string;
  state: ProjectSkillState;
  onOpenLab?: () => void;
  onPrompt?: (prompt: string) => void;
  onOpenFile?: OpenFile;
}) {
  const { studio, linking, failed: loadFailed, reload, link } = state;
  const toast = useToast();
  const [selectedName, setSelectedName] = useState<string>();
  const [subTab, setSubTab] = useState<"preview" | "edit" | "files">("preview");
  const [busy, setBusy] = useState<"check" | "stop" | "mode" | "save">();
  const [checked, setChecked] = useState<{ ok: boolean; text: string }>();
  const [actionFailed, setActionFailed] = useState<string>();
  const [publishing, setPublishing] = useState(false);
  const [marketCategories, setMarketCategories] = useState(() => kept<Market>("skills:market")?.categories);
  const [trying, setTrying] = useState(false);
  const [vendoring, setVendoring] = useState(false);
  const [addingSkill, setAddingSkill] = useState(false);

  // Raw SKILL.md content for preview and inline editing (draftOverride preserves unsaved edits across reloads, while
  // draftBaseRef keeps the original snapshot the user started editing from so background reloads never defeat 3-way merge).
  const [rawContent, setRawContent] = useState<string>();
  const [draftOverride, setDraftOverride] = useState<string>();
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string>();
  const contentSeq = useRef(0);
  const rawContentRef = useRef<string | undefined>(undefined);
  rawContentRef.current = rawContent;
  const draftOverrideRef = useRef<string | undefined>(undefined);
  draftOverrideRef.current = draftOverride;
  const draftBaseRef = useRef<string | undefined>(undefined);

  const selected = useMemo(() => {
    if (!studio?.skills.length) return undefined;
    return studio.skills.find((each) => each.name === selectedName) ?? studio.skills[0];
  }, [selectedName, studio]);

  const skillFilePath = selected ? `${selected.relative}/SKILL.md` : undefined;
  const fileKey = skillFilePath ? `${root}\0${skillFilePath}` : undefined;
  const draftContent = draftOverride ?? rawContent ?? "";
  const dirty = draftOverride !== undefined && rawContent !== undefined && draftOverride !== rawContent;

  const editDraft = (next: string) => {
    if (draftBaseRef.current === undefined && rawContentRef.current !== undefined) {
      draftBaseRef.current = rawContentRef.current;
    }
    if (next === rawContentRef.current && next === draftBaseRef.current) {
      draftBaseRef.current = undefined;
      draftOverrideRef.current = undefined;
      setDraftOverride(undefined);
      return;
    }
    draftOverrideRef.current = next;
    setDraftOverride(next);
  };
  const clearDraft = () => {
    draftBaseRef.current = undefined;
    draftOverrideRef.current = undefined;
    setDraftOverride(undefined);
  };

  // Read SKILL.md on skill switch or when this SKILL.md file itself changes (without clobbering unsaved edits or their base).
  const loadContent = useCallback(async () => {
    const seq = ++contentSeq.current;
    if (!skillFilePath) {
      rawContentRef.current = undefined;
      setRawContent(undefined);
      setContentLoading(false);
      setContentError(undefined);
      return;
    }
    if (rawContentRef.current === undefined) setContentLoading(true);
    setContentError(undefined);
    try {
      const res = await fetch(fileUrl(root, skillFilePath), { cache: "no-store" });
      if (seq !== contentSeq.current) return;
      if (!res.ok) throw new Error(t("skillBuilder.readFailed"));
      const text = await res.text();
      if (seq !== contentSeq.current) return;
      rawContentRef.current = text;
      setRawContent(text);
    } catch (cause) {
      if (seq === contentSeq.current) setContentError(failure(cause));
    } finally {
      if (seq === contentSeq.current) setContentLoading(false);
    }
  }, [root, skillFilePath]);

  useEffect(() => {
    rawContentRef.current = undefined;
    draftBaseRef.current = undefined;
    draftOverrideRef.current = undefined;
    setRawContent(undefined);
    setDraftOverride(undefined);
    void loadContent();
    if (!skillFilePath) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type !== "project.changed") return;
      const changed = event.data as ProjectChangedEvent;
      if (changed.project === root && shouldReloadSkillContent(changed, skillFilePath)) void loadContent();
    });
    const stopResync = onResync(() => {
      void loadContent();
    });
    return () => {
      contentSeq.current++;
      stopEvents();
      stopResync();
    };
  }, [fileKey, loadContent, root, skillFilePath]);

  const local = useCanManageHost();
  useEffect(() => {
    if (!publishing || marketCategories?.length) return;
    let live = true;
    void engine
      .run("skill_market", {})
      .then((result) => {
        const data = result.data as Market;
        keep("skills:market", data);
        if (live && data.categories?.length) setMarketCategories(data.categories);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [marketCategories?.length, publishing]);
  const failed = actionFailed ?? loadFailed;
  const working = Boolean(busy) || linking;

  if (studio === undefined) return failed ? <Empty fill tone="error" title={t("skillBuilder.noSkill")} description={failed} /> : <Loading />;
  if (studio === null || !selected) {
    return (
      <Empty
        fill
        title={t("skillBuilder.noSkill")}
        description={t("skillBuilder.noSkillHint")}
        action={
          onPrompt ? (
            <div className="plugin-builder-starters">
              {STARTERS.map((kind) => (
                <Button key={kind} size="sm" variant="secondary" onClick={() => onPrompt(t(`skillBuilder.starters.${kind}.prompt`))}>
                  {t(`skillBuilder.starters.${kind}.label`)}
                </Button>
              ))}
            </div>
          ) : undefined
        }
      />
    );
  }

  const anyLinked = studio.skills.some((skill) => skill.linked);
  const isStarterDraft = PLACEHOLDER_DESC.test(selected.description.trim()) || !selected.description.trim();
  const visibleWarnings = isStarterDraft
    ? selected.warnings.filter((warning) => !warning.toLowerCase().includes("placeholder"))
    : selected.warnings;
  const budgetTone =
    selected.errors.length > 0 || selected.descriptionChars > DESCRIPTION_MAX
      ? "is-bad"
      : selected.descriptionChars > DESCRIPTION_RECOMMENDED || visibleWarnings.length > 0
        ? "is-warn"
        : "is-good";

  const check = async () => {
    setBusy("check");
    setActionFailed(undefined);
    try {
      const result = await client.run("skill_check", { folder: studio.folder });
      setChecked({ ok: true, text: result.text });
    } catch (cause) {
      setChecked({ ok: false, text: failure(cause) });
    }
    setBusy(undefined);
  };

  const stopUsing = async () => {
    setBusy("stop");
    setActionFailed(undefined);
    try {
      for (const skill of studio.skills) {
        if (skill.linked) await client.run("skill_remove", { name: skill.name }, { yes: true });
      }
      await reload();
    } catch (cause) {
      setActionFailed(failure(cause));
    }
    setBusy(undefined);
  };

  const changeMode = async (mode: "always" | "on-demand") => {
    if (!selected.linked) {
      setActionFailed(undefined);
      await link(mode).catch(() => {});
      return;
    }
    if (selected.mode === mode) return;
    setBusy("mode");
    setActionFailed(undefined);
    try {
      await client.run("skill_mode", { name: selected.name, mode });
      await reload();
    } catch (cause) {
      setActionFailed(failure(cause));
    }
    setBusy(undefined);
  };

  const saveEdit = async () => {
    if (!skillFilePath || !dirty) return;
    const saved = draftContent;
    const base = draftBaseRef.current ?? rawContentRef.current;
    setBusy("save");
    setActionFailed(undefined);
    try {
      const result = await client.run("file_write", { path: skillFilePath, content: saved, ...(base !== undefined ? { base } : {}) });
      const data = result.data as { merged?: boolean; content?: string } | undefined;
      const written = data?.merged && typeof data.content === "string" ? data.content : saved;
      rawContentRef.current = written;
      setRawContent(written);
      if (draftOverrideRef.current === saved) {
        draftBaseRef.current = undefined;
        draftOverrideRef.current = undefined;
        setDraftOverride(undefined);
      } else {
        // Keep merging cleanly if the user typed more characters while this save was in flight.
        draftBaseRef.current = saved;
      }
      toast({ title: t("skillBuilder.saved", { path: skillFilePath }) });
      await reload();
    } catch (cause) {
      setActionFailed(failure(cause));
    }
    setBusy(undefined);
  };

  const askAiToFix = (details: string) => {
    if (!onPrompt) return;
    onPrompt(t("skillBuilder.fixPrompt", { path: selected.relative, folder: studio.relative, details }));
  };

  const activeScope: "draft" | "on-demand" | "always" = !selected.linked ? "draft" : selected.mode === "always" ? "always" : "on-demand";
  const moreItems: MenuEntry[] = [
    ...(selected.linked ? [{ label: t("pluginBuilder.tryInProject"), icon: <Play size="sm" />, onSelect: () => setTrying(true) }] : []),
    ...(onOpenLab ? [{ label: t("skillBuilder.openLab"), icon: <Sparkles size="sm" />, onSelect: onOpenLab }] : []),
    ...(local && (selected.linked || onOpenLab) ? ["separator" as const] : []),
    ...(local ? [{ label: t("skillBuilder.installToProject"), icon: <FolderOpen size="sm" />, onSelect: () => setVendoring(true) }] : []),
    ...(local ? [{ label: t("skillBuilder.addSkill"), icon: <CirclePlus size="sm" />, onSelect: () => setAddingSkill(true) }] : []),
  ];
  const totalTokens = selected.estimatedTokens + selected.bodyTokens;
  const selectedTitle = (selected.displayName ? wordsIn(selected.displayName) : "") || selected.name;
  const selectedSummary = (selected.summary ? wordsIn(selected.summary) : "") || selected.description || t("skills.studioDefaultAbout");
  const selectedCover = selected.cover ? fileUrl(root, selected.cover, selected.coverVersion) : undefined;
  const selectedSlug = selected.name === "my-skill" ? pathName(root) : selected.name;

  return (
    <div className="plugin-builder skill-builder">
      <div className="plugin-page">
        {studio.skills.length > 1 ? (
          <div className="skill-builder-switcher" role="tablist" aria-label={t("skillBuilder.collectionSkills")}>
            {studio.skills.map((skill) => (
              <button
                key={skill.name}
                type="button"
                role="tab"
                aria-selected={skill.name === selected.name}
                className={`skill-builder-pill${skill.name === selected.name ? " is-active" : ""}${skill.errors.length ? " is-error" : ""}`}
                onClick={() => setSelectedName(skill.name)}
              >
                <span>{skill.name}</span>
                {skill.linked ? <span className="skill-builder-dot" aria-hidden="true" /> : null}
              </button>
            ))}
            {local ? (
              <button type="button" className="skill-builder-pill is-add" onClick={() => setAddingSkill(true)}>
                <Plus size="xs" />
                <span>{t("skillBuilder.addSkill")}</span>
              </button>
            ) : null}
          </div>
        ) : null}

        <header className="plugin-head">
          <SkillTile size="lg" slug={selectedSlug} name={selectedTitle} cover={selectedCover} preferMonogram />
          <div>
            <h1>
              <span>{selectedTitle}</span>
              {selectedTitle !== selected.name ? <span className="skill-slug">{selected.name}</span> : null}
            </h1>
            <p>{selectedSummary}</p>
          </div>
          <div className="plugin-head-actions">
            <Button icon={busy === "check" ? <Spinner size="sm" /> : <CircleCheck size="sm" />} disabled={working} onClick={() => void check()}>
              {t("pluginBuilder.check")}
            </Button>
            <Button variant="primary" icon={<Upload size="sm" />} disabled={working} onClick={() => setPublishing(true)}>
              {t("pluginBuilder.publish")}
            </Button>
            {moreItems.length ? (
              <DropdownMenu
                placement="bottom-end"
                items={moreItems}
                trigger={(props) => (
                  <IconButton {...props} label={t("skillBuilder.more")} disabled={working}>
                    <MoreHorizontal size="md" />
                  </IconButton>
                )}
              />
            ) : null}
          </div>
        </header>

        {failed ? <Alert tone="danger" title={failed} /> : null}
        {checked ? (
          <Alert
            tone={checked.ok ? "success" : "danger"}
            title={checked.ok ? t("skillBuilder.checkPassed") : t("skillBuilder.checkFailed")}
            action={
              <>
                {!checked.ok && onPrompt ? (
                  <Button size="sm" variant="secondary" onClick={() => askAiToFix(checked.text)}>
                    {t("skillBuilder.fixWithAi")}
                  </Button>
                ) : null}
                <IconButton size="sm" label={t("common.close")} onClick={() => setChecked(undefined)}>
                  <X size="xs" />
                </IconButton>
              </>
            }
          >
            <pre className="plugin-builder-output">{checked.text}</pre>
          </Alert>
        ) : null}
        {selected.errors.length > 0 ? (
          <Alert
            tone="danger"
            title={t("skillBuilder.issuesFound")}
            action={
              onPrompt ? (
                <Button size="sm" variant="secondary" onClick={() => askAiToFix(selected.errors.join("\n"))}>
                  {t("skillBuilder.fixWithAi")}
                </Button>
              ) : undefined
            }
          >
            {selected.errors.join("\n")}
          </Alert>
        ) : null}
        {visibleWarnings.length > 0 ? (
          <Alert
            tone="info"
            title={t("skillBuilder.warningsFound")}
            action={
              onPrompt ? (
                <Button size="sm" variant="secondary" onClick={() => askAiToFix(visibleWarnings.join("\n"))}>
                  {t("skillBuilder.fixWithAi")}
                </Button>
              ) : undefined
            }
          >
            {visibleWarnings.join("\n")}
          </Alert>
        ) : null}
        {!selected.linked && selected.installedFrom ? (
          <Alert tone="info" title={t("skillBuilder.replaces", { name: selected.name, source: selected.installedFrom })} />
        ) : null}

        <div className="plugin-layout">
          <div className="plugin-main">
            <Tabs<"preview" | "edit" | "files">
              variant="pills"
              label={selected.name}
              value={subTab}
              onChange={setSubTab}
              tabs={[
                { value: "preview", label: t("skillBuilder.tabPreview") },
                { value: "edit", label: dirty ? `${t("skillBuilder.tabEdit")} *` : t("skillBuilder.tabEdit") },
                { value: "files", label: t("skillBuilder.tabFiles"), count: selected.filesList.length },
              ]}
            />

            {subTab === "preview" ? (
              <div className="skill-markdown">
                {isStarterDraft && studio.skills.length === 1 && onPrompt ? (
                  <div className="skill-builder-starters-bar">
                    <span className="plugins-note">{t("skillBuilder.startersTitle")}</span>
                    <div className="plugin-builder-starters is-inline">
                      {STARTERS.map((kind) => (
                        <Button key={kind} size="sm" variant="secondary" onClick={() => onPrompt(t(`skillBuilder.starters.${kind}.prompt`))}>
                          {t(`skillBuilder.starters.${kind}.label`)}
                        </Button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {contentLoading && rawContent === undefined ? (
                  <Loading />
                ) : contentError ? (
                  <Alert tone="danger" title={contentError} />
                ) : rawContent ? (
                  <Markdown text={stripFrontmatter(rawContent)} root={root} baseDir={selected.relative} onFile={onOpenFile} levels />
                ) : null}
              </div>
            ) : subTab === "edit" ? (
              <section className="plugins-section skill-builder-editor">
                <div className="skill-builder-editor-bar">
                  <span className="plugins-mono">{skillFilePath}</span>
                  <div className="skill-builder-editor-actions">
                    <span className="plugins-note">{t("skillBuilder.editHint")}</span>
                    <Button size="sm" variant="ghost" disabled={!dirty || working} onClick={clearDraft}>
                      {t("skillBuilder.revert")}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!dirty || working}
                      icon={busy === "save" ? <Spinner size="sm" /> : undefined}
                      onClick={() => void saveEdit()}
                    >
                      {t("common.save")}
                    </Button>
                  </div>
                </div>
                <Textarea
                  className="skill-builder-textarea"
                  rows={18}
                  value={draftContent}
                  aria-label={skillFilePath}
                  onChange={(event) => editDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                      event.preventDefault();
                      void saveEdit();
                    }
                  }}
                />
              </section>
            ) : (
              <section className="plugins-section">
                <div className="skill-builder-files-head">
                  <span className="plugins-mono plugins-note">{selected.relative}/</span>
                  <IconButton size="sm" label={t("assets.refresh")} onClick={() => void reload()}>
                    <RefreshCw size="sm" />
                  </IconButton>
                </div>
                <ul className="plugin-builder-commands">
                  {selected.filesList.map((rel) => {
                    const projectRel = `${selected.relative}/${rel}`;
                    return (
                      <li key={rel} className="plugin-builder-command">
                        <div className="plugin-builder-command-head">
                          <span className="plugin-builder-command-text">
                            <code>{rel}</code>
                          </span>
                          {onOpenFile ? (
                            <Button size="sm" variant="ghost" icon={<FileText size="sm" />} onClick={() => onOpenFile(projectRel)}>
                              {t("files.open")}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>

          <aside className="plugin-side" aria-label={t("skills.information")}>
            <div className="skill-mode-field">
              <span className="skill-mode-label">{t("skillBuilder.scopeLabel")}</span>
              <SegmentedControl<"draft" | "on-demand" | "always">
                size="sm"
                label={t("skillBuilder.scopeLabel")}
                value={activeScope}
                onChange={(next) => {
                  if (working || next === activeScope) return;
                  if (next === "draft") {
                    if (anyLinked) void stopUsing();
                  } else {
                    void changeMode(next);
                  }
                }}
                options={[
                  { value: "draft", label: t("skillBuilder.scopeDraft"), disabled: working },
                  { value: "on-demand", label: t("skillBuilder.scopeOnDemand"), disabled: working },
                  { value: "always", label: t("skillBuilder.scopeAlways"), disabled: working },
                ]}
              />
              <span className="skill-mode-hint">
                {t(activeScope === "always" ? "skillBuilder.scopeAlwaysHint" : activeScope === "on-demand" ? "skillBuilder.scopeOnDemandHint" : "skillBuilder.scopeDraftHint")}
              </span>
            </div>
            <dl className="plugin-props">
              <dt>{t("plugins.source")}</dt>
              <dd className="plugins-mono">{selected.relative}/</dd>
              <dt>{t("skillBuilder.descriptionBudget")}</dt>
              <dd className={`plugins-mono${budgetTone === "is-bad" ? " is-danger" : budgetTone === "is-warn" ? " is-warn" : ""}`}>
                {t("skillBuilder.descriptionChars", { chars: selected.descriptionChars })}
              </dd>
              <dt>{t("skillBuilder.sizeLabel")}</dt>
              <dd className="plugins-mono">
                {selected.files === 1
                  ? t("skillBuilder.sizeSummaryOne", { tokens: totalTokens })
                  : t("skillBuilder.sizeSummary", { tokens: totalTokens, files: selected.files })}
              </dd>
              {selected.scripts ? (
                <>
                  <dt>{t("skills.scripts")}</dt>
                  <dd>{t("skillBuilder.hasScripts")}</dd>
                </>
              ) : null}
            </dl>
          </aside>
        </div>
      </div>

      {publishing ? (
        <SkillPublish
          name={selected.name}
          project={false}
          folder={studio.folder}
          initialCollection={studio.collection}
          choices={studio.skills.map((skill) => skill.name)}
          categories={marketCategories}
          initialCategories={selected.categories}
          client={client}
          onClose={() => {
            setPublishing(false);
            void reload();
          }}
        />
      ) : null}

      {trying ? (
        <TryProject
          label={t("skills.tryName", { name: selected.name })}
          description={t("skills.promptAdded")}
          words={`@${selected.name} `}
          query={{ try: `@${selected.name} ` }}
          onClose={() => setTrying(false)}
        />
      ) : null}

      {vendoring ? (
        <InstallToProjectDialog
          skill={selected}
          onClose={() => setVendoring(false)}
        />
      ) : null}

      {addingSkill ? (
        <AddCollectionSkillDialog
          client={client}
          studio={studio}
          onCreated={(name) => {
            setAddingSkill(false);
            setSelectedName(name);
            void reload();
          }}
          onClose={() => setAddingSkill(false)}
        />
      ) : null}
    </div>
  );
}

/** Copies a Studio Skill into a game project's `.agents/skills/<name>/` for Git/team portability. */
function InstallToProjectDialog({ skill, onClose }: { skill: StudioSkill; onClose: () => void }) {
  const allProjects = useProjects();
  const games = useMemo(() => (allProjects ?? []).filter((each): each is Project => !each.missing && isGameProject(each)), [allProjects]);
  const [targetRoot, setTargetRoot] = useState<string>(() => games[0]?.root ?? "");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const toast = useToast();

  useEffect(() => {
    if (!targetRoot && games[0]) setTargetRoot(games[0].root);
  }, [games, targetRoot]);

  const install = async () => {
    if (!targetRoot) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await projectClient(targetRoot).run("skill_add", { source: skill.folder, project: true, replace: true }, { yes: true });
      const chosen = games.find((each) => each.root === targetRoot);
      toast({ title: t("skillBuilder.installedToProject", { name: skill.name, project: chosen ? projectDisplayName(chosen) : targetRoot }) });
      onClose();
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      title={t("skillBuilder.installToProjectTitle", { name: skill.name })}
      description={t("skillBuilder.installToProjectHint")}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={busy || !targetRoot} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void install()}>
            {t("skillBuilder.installToProjectConfirm")}
          </Button>
        </>
      }
    >
      <div className="skill-builder-dialog">
        {games.length ? (
          <Field label={t("skills.pickProject")}>
            {(props) => (
              <Select
                id={props.id}
                label={t("skills.pickProject")}
                value={targetRoot}
                options={games.map((game) => ({ value: game.root, label: projectDisplayName(game) }))}
                onChange={setTargetRoot}
              />
            )}
          </Field>
        ) : (
          <p className="plugins-note">{t("plugins.noProjectYet")}</p>
        )}
        {failed ? <Alert tone="danger" title={failed} /> : null}
      </div>
    </Dialog>
  );
}

/** Scaffolds another sibling Skill inside `skills/<name>/SKILL.md` so the Studio grows into a Collection. */
function AddCollectionSkillDialog({
  client,
  studio,
  onCreated,
  onClose,
}: {
  client: Client;
  studio: ProjectSkillStudio;
  onCreated: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const slug = name.trim().toLowerCase();
  const valid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug !== "ohmygame" && slug.length <= 64;

  const create = async () => {
    if (!valid) return;
    setBusy(true);
    setFailed(undefined);
    try {
      await client.run("skill_new", {
        folder: `${studio.relative}/${slug}`,
        name: slug,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      onCreated(slug);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      title={t("skillBuilder.addSkillTitle")}
      description={t("skillBuilder.addSkillHint")}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={busy || !valid} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void create()}>
            {t("skillBuilder.addSkillConfirm")}
          </Button>
        </>
      }
    >
      <form
        className="skill-builder-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Field label={t("skillBuilder.skillNameLabel")} hint={t("skillBuilder.skillNameHint")}>
          {(props) => <Input {...props} value={name} placeholder="pixel-combat-feel" autoFocus onChange={(event) => setName(event.target.value)} />}
        </Field>
        <Field label={t("skillPublish.description")}>
          {(props) => <Textarea {...props} rows={2} value={description} placeholder={t("skillBuilder.skillDescPlaceholder")} onChange={(event) => setDescription(event.target.value)} />}
        </Field>
        {failed ? <Alert tone="danger" title={failed} /> : null}
      </form>
    </Dialog>
  );
}
