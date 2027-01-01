// A Skill Studio project's Skill panel: inspect and edit skills/<name>/SKILL.md and any top-level README*.md,
// monitor live description token budget, run `omg skill check`, hot-link globally (`omg skill dev`) with
// always/on-demand activation mode, vendor into a game project, grow into a collection, or publish to GitHub Discover.
import { isSkillReadmeFile, type ProjectChangedEvent, skillReadmeLocale } from "@omg/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { engine, fileUrl, isGameProject, onNewEvents, onResync, type Project, projectClient, projectDisplayName, useCanManageHost } from "../engine.ts";
import { language, t, wordsIn } from "../i18n.ts";
import { CircleCheck, CirclePlus, FileText, FolderOpen, MoreHorizontal, Play, Plus, RefreshCw, Sparkles, Spinner, Upload, X } from "../icons.ts";
import { keep, kept } from "../kept.ts";
import { Markdown, type ProjectFileLinkController } from "../markdown.tsx";
import { pathName } from "../paths.ts";
import { useProjects } from "../shell.tsx";
import { SkillTile } from "../skill-tile.tsx";
import { Alert, Button, Dialog, DropdownMenu, Empty, Field, IconButton, Input, Loading, SegmentedControl, Select, Tabs, Textarea, useToast, type MenuEntry } from "../ui/index.ts";
import { TryProject } from "./plugin-shared.tsx";
import { formatSkillVersion, type Market } from "./skill-discover.tsx";
import { SkillPublish } from "./skill-publish.tsx";
import type { OpenFile } from "./project.tsx";
import { shouldReloadSkillContent } from "./project-refresh.ts";
import {
  clearDocDraft,
  defaultSkillStudioDocument,
  finishDocSave,
  isDocDraftDirty,
  reconcileDocDraft,
  type SkillDocDraft,
  skillLocaleDisplayName,
  skillStudioDocuments,
  stripSkillFrontmatter,
  updateDocDraft,
} from "./skill-docs.ts";
import { type ProjectSkillState, type ProjectSkillStudio, type StudioSkill } from "./studio-hooks.ts";

type Client = ReturnType<typeof projectClient>;

const STARTERS = ["artStyle", "gameFeel", "workflow", "collection"] as const;
const PLACEHOLDER_DESC = /^What .+ does, and when agents should use it\.$/i;
const DESCRIPTION_RECOMMENDED = 300;
const DESCRIPTION_MAX = 1024;

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

export function SkillBuilder({
  client,
  root,
  state,
  onOpenLab,
  onPrompt,
  onOpenFile,
  fileLinks,
}: {
  client: Client;
  root: string;
  state: ProjectSkillState;
  onOpenLab?: () => void;
  onPrompt?: (prompt: string) => void;
  onOpenFile?: OpenFile;
  fileLinks?: ProjectFileLinkController;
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

  // Explicitly pinned document per Skill (set when the author picks a document, enters Edit, scrolls Preview, or
  // opens a doc from Files). Unpinned Skills automatically follow the best available localized README → SKILL.md.
  const [selectedDocs, setSelectedDocs] = useState<Record<string, string>>({});
  // Loaded disk snapshot for the currently open `fileKey`, plus per-file unsaved drafts preserving each file's 3-way merge base.
  const [loaded, setLoaded] = useState<{ key: string; text: string }>();
  const [drafts, setDrafts] = useState<Record<string, SkillDocDraft>>({});
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<{ key: string; message: string }>();
  const [saveConflicts, setSaveConflicts] = useState<Record<string, true>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentSeq = useRef(0);
  const loadedRef = useRef<{ key: string; text: string } | undefined>(undefined);
  loadedRef.current = loaded;
  const fileKeyRef = useRef<string | undefined>(undefined);
  const savingKeyRef = useRef<string | undefined>(undefined);

  const locale = language();
  const selected = useMemo(() => {
    if (!studio?.skills.length) return undefined;
    return studio.skills.find((each) => each.name === selectedName) ?? studio.skills[0];
  }, [selectedName, studio]);

  const dirtyDocsForSelected = useMemo(() => {
    if (!selected) return [];
    const prefix = `${root}\0${selected.relative}/`;
    const names: string[] = [];
    for (const key of Object.keys(drafts)) {
      if (!key.startsWith(prefix)) continue;
      const name = key.slice(prefix.length);
      if (name && !name.includes("/")) names.push(name);
    }
    return names;
  }, [drafts, root, selected]);

  const availableDocs = useMemo(
    () => (selected ? skillStudioDocuments(selected.filesList, locale, dirtyDocsForSelected) : []),
    [dirtyDocsForSelected, locale, selected],
  );
  const defaultDoc = useMemo(
    () => (selected ? defaultSkillStudioDocument(selected.filesList, locale, selected.readableReadmes) : "SKILL.md"),
    [locale, selected],
  );
  const requestedDoc = selected ? selectedDocs[selected.name] : undefined;
  const activeDoc = requestedDoc && availableDocs.includes(requestedDoc) ? requestedDoc : defaultDoc;
  const isAgentDoc = activeDoc === "SKILL.md";
  const docFilePath = selected ? `${selected.relative}/${activeDoc}` : undefined;
  const fileKey = docFilePath ? `${root}\0${docFilePath}` : undefined;
  fileKeyRef.current = fileKey;
  const activeRaw = loaded && fileKey && loaded.key === fileKey ? loaded.text : undefined;
  const activeError = contentError && fileKey && contentError.key === fileKey ? contentError.message : undefined;
  const activeDraft = fileKey ? drafts[fileKey] : undefined;
  const activeContent = activeDraft ? activeDraft.content : activeRaw;
  const dirty = isDocDraftDirty(activeDraft, activeRaw);
  const activeConflict = Boolean(fileKey && dirty && saveConflicts[fileKey]);
  const previewMarkdown = activeContent !== undefined ? (isAgentDoc ? stripSkillFrontmatter(activeContent) : activeContent) : undefined;
  const anyDirtyForSelected = useMemo(() => {
    if (!selected) return false;
    for (const doc of dirtyDocsForSelected) {
      const docKey = `${root}\0${selected.relative}/${doc}`;
      if (isDocDraftDirty(drafts[docKey], loaded && loaded.key === docKey ? loaded.text : undefined)) return true;
    }
    return false;
  }, [dirtyDocsForSelected, drafts, loaded, root, selected]);

  const pinDoc = useCallback((skillName: string, doc: string) => {
    setSelectedDocs((current) => (current[skillName] === doc ? current : { ...current, [skillName]: doc }));
  }, []);

  // Clear an obsolete non-dirty document selection once its file disappears so recreating it later won't hijack focus.
  useEffect(() => {
    if (!selected || !requestedDoc || availableDocs.includes(requestedDoc)) return;
    setSelectedDocs((current) => {
      if (current[selected.name] !== requestedDoc) return current;
      const next = { ...current };
      delete next[selected.name];
      return next;
    });
  }, [availableDocs, requestedDoc, selected]);

  const clearConflict = useCallback((key: string) => {
    setSaveConflicts((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);

  // Pin the active document whenever entering or switching Skills inside the Edit tab so background README updates
  // never swap the editor buffer before the author's first keystroke.
  useEffect(() => {
    if (subTab === "edit" && selected && !requestedDoc) pinDoc(selected.name, activeDoc);
  }, [activeDoc, pinDoc, requestedDoc, selected, subTab]);

  // Reset scroll offset when switching between collection Skills so reading Skill A never accidentally pins Skill B.
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [selected?.name]);

  const editDraft = (next: string) => {
    if (!fileKey || !selected) return;
    const disk = activeRaw ?? activeDraft?.base;
    if (disk === undefined) return;
    pinDoc(selected.name, activeDoc);
    clearConflict(fileKey);
    setDrafts((current) => updateDocDraft(current, fileKey, next, disk, savingKeyRef.current === fileKey));
  };
  const clearDraft = () => {
    if (!fileKey || savingKeyRef.current === fileKey) return;
    clearConflict(fileKey);
    setDrafts((current) => clearDocDraft(current, fileKey));
  };

  // Read the active document on switch or when that file changes on disk (without clobbering unsaved drafts or their merge base).
  const loadContent = useCallback(
    async (signal?: AbortSignal) => {
      const seq = ++contentSeq.current;
      const targetKey = fileKey;
      const targetPath = docFilePath;
      const targetDoc = activeDoc;
      if (!targetKey || !targetPath) {
        setLoaded(undefined);
        setContentLoading(false);
        setContentError(undefined);
        return;
      }
      if (loadedRef.current?.key !== targetKey) setContentLoading(true);
      setContentError((current) => (current?.key === targetKey ? undefined : current));
      try {
        const res = await fetch(fileUrl(root, targetPath), { cache: "no-store", signal });
        if (seq !== contentSeq.current) return;
        if (!res.ok) throw new Error(t("skillBuilder.readFailed", { file: targetDoc }));
        const text = await res.text();
        if (seq !== contentSeq.current) return;
        setLoaded({ key: targetKey, text });
        setDrafts((current) => reconcileDocDraft(current, targetKey, text, savingKeyRef.current === targetKey));
        setContentError(undefined);
      } catch (cause) {
        if (signal?.aborted || seq !== contentSeq.current) return;
        setContentError({ key: targetKey, message: failure(cause) });
      } finally {
        if (seq === contentSeq.current) setContentLoading(false);
      }
    },
    [activeDoc, docFilePath, fileKey, root],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadContent(controller.signal);
    if (!docFilePath) {
      return () => {
        contentSeq.current++;
        controller.abort();
      };
    }
    const stopEvents = onNewEvents((event) => {
      if (event.type === "project.changed") {
        const changed = event.data as ProjectChangedEvent;
        if (changed.project === root && shouldReloadSkillContent(changed, docFilePath)) void loadContent();
      } else if (event.type === "chat.status") {
        const changed = event.data as { project?: string; status?: string };
        if (changed.project === root && changed.status === "idle") void loadContent();
      }
    });
    const stopResync = onResync(() => {
      void loadContent();
    });
    return () => {
      contentSeq.current++;
      controller.abort();
      stopEvents();
      stopResync();
    };
  }, [docFilePath, fileKey, loadContent, root]);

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

  const saveEdit = async (options?: { force?: boolean }) => {
    if (savingKeyRef.current || working || !fileKey || !docFilePath || !activeDraft || !dirty) return;
    const targetKey = fileKey;
    const targetPath = docFilePath;
    const saved = activeDraft.content;
    const base = options?.force ? undefined : activeDraft.base;
    savingKeyRef.current = targetKey;
    setBusy("save");
    setActionFailed(undefined);
    clearConflict(targetKey);
    try {
      const result = await client.run("file_write", { path: targetPath, content: saved, ...(base !== undefined ? { base } : {}) });
      const data = result.data as { merged?: boolean; content?: string } | undefined;
      const written = data?.merged && typeof data.content === "string" ? data.content : saved;
      // Only update/revalidate the active document; switching to another doc during a save must keep loading.
      const isActive = fileKeyRef.current === targetKey;
      if (isActive) {
        contentSeq.current++;
        const nextLoaded = { key: targetKey, text: written };
        loadedRef.current = nextLoaded;
        setLoaded(nextLoaded);
        setContentError(undefined);
        setContentLoading(false);
      }
      setDrafts((current) => finishDocSave(current, targetKey, saved, written));
      savingKeyRef.current = undefined;
      if (isActive) void loadContent();
      toast({ title: t("skillBuilder.saved", { path: targetPath }) });
      await reload();
    } catch (cause) {
      if (!options?.force && (cause as { body?: { code?: string } }).body?.code === "conflict") {
        setSaveConflicts((current) => (current[targetKey] ? current : { ...current, [targetKey]: true }));
      } else {
        setActionFailed(failure(cause));
      }
    } finally {
      savingKeyRef.current = undefined;
      setBusy(undefined);
    }
  };

  const discardConflict = () => {
    clearDraft();
    void loadContent();
  };

  const docTitle = (doc: string) => {
    if (doc === "SKILL.md") return t("skillBuilder.docAgent");
    const docLocale = skillReadmeLocale(doc);
    return docLocale
      ? t("skillBuilder.docReadmeLocale", { locale: skillLocaleDisplayName(docLocale, locale) })
      : t("skillBuilder.docReadmeDefault");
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
    <div
      ref={scrollRef}
      className="plugin-builder skill-builder"
      onScroll={(event) => {
        if (subTab === "preview" && !requestedDoc && event.currentTarget.scrollTop > 48) {
          pinDoc(selected.name, activeDoc);
        }
      }}
    >
      <div className="plugin-page">
        {studio.skills.length > 1 ? (
          <div className="skill-builder-switcher" role="tablist" aria-label={t("skillBuilder.collectionSkills")}>
            {studio.skills.map((skill) => (
              <button
                key={skill.name}
                type="button"
                role="tab"
                aria-selected={skill.name === selected.name}
                disabled={busy === "save"}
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
          <SkillTile size="lg" slug={selectedSlug} name={selectedTitle} cover={selectedCover} />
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
            <div className="skill-builder-tabs-bar">
              <Tabs<"preview" | "edit" | "files">
                variant="pills"
                label={selected.name}
                value={subTab}
                onChange={setSubTab}
                tabs={[
                  { value: "preview", label: t("skillBuilder.tabPreview") },
                  { value: "edit", label: anyDirtyForSelected ? `${t("skillBuilder.tabEdit")} *` : t("skillBuilder.tabEdit") },
                  { value: "files", label: t("skillBuilder.tabFiles"), count: selected.filesList.length },
                ]}
              />
              {subTab !== "files" && availableDocs.length > 1 ? (
                <div className="skill-builder-doc-picker">
                  <Select
                    size="sm"
                    placement="bottom-end"
                    label={t("skillBuilder.documentLabel")}
                    value={activeDoc}
                    disabled={busy === "save"}
                    onChange={(next) => pinDoc(selected.name, next)}
                    options={availableDocs.map((doc) => {
                      const docKey = `${root}\0${selected.relative}/${doc}`;
                      const docDirty = isDocDraftDirty(drafts[docKey], loaded && loaded.key === docKey ? loaded.text : undefined);
                      const title = docTitle(doc);
                      const display = docDirty ? `${title} *` : title;
                      return {
                        value: doc,
                        display,
                        label: display,
                        description: <span className="plugins-mono">{doc}</span>,
                      };
                    })}
                  />
                </div>
              ) : null}
            </div>

            {subTab !== "files" && activeConflict ? (
              <Alert
                tone="danger"
                title={t("skillBuilder.saveConflict", { file: activeDoc })}
                action={
                  <>
                    <Button size="sm" variant="ghost" disabled={working} onClick={discardConflict}>
                      {t("skillBuilder.useDiskVersion")}
                    </Button>
                    <Button size="sm" variant="primary" disabled={working} onClick={() => void saveEdit({ force: true })}>
                      {t("skillBuilder.overwriteSave")}
                    </Button>
                  </>
                }
              />
            ) : null}

            {subTab !== "files" && activeError && !activeConflict ? (
              <Alert
                tone="danger"
                title={activeError}
                action={
                  <Button size="sm" variant="secondary" onClick={() => void loadContent()}>
                    {t("common.retry")}
                  </Button>
                }
              />
            ) : null}

            {subTab === "preview" ? (
              <div className="skill-markdown">
                {isAgentDoc && isStarterDraft && studio.skills.length === 1 && onPrompt ? (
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
                {contentLoading && previewMarkdown === undefined ? (
                  <Loading />
                ) : previewMarkdown !== undefined ? (
                  previewMarkdown.trim() ? (
                    <Markdown
                      text={previewMarkdown}
                      root={root}
                      baseDir={selected.relative}
                      onFile={onOpenFile}
                      fileLinks={fileLinks}
                      levels
                    />
                  ) : (
                    <p className="skill-files-none">{t("skills.noPreview")}</p>
                  )
                ) : null}
              </div>
            ) : subTab === "edit" ? (
              <section className="plugins-section skill-builder-editor">
                <div className="skill-builder-editor-bar">
                  <span className="plugins-mono">{docFilePath}</span>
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
                {contentLoading && activeContent === undefined ? (
                  <Loading />
                ) : activeContent !== undefined ? (
                  <Textarea
                    className="skill-builder-textarea"
                    rows={18}
                    value={activeContent}
                    aria-label={docFilePath}
                    onChange={(event) => editDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                        event.preventDefault();
                        void saveEdit();
                      }
                    }}
                  />
                ) : null}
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
                    const isStudioDoc = rel === "SKILL.md" || isSkillReadmeFile(rel);
                    const openEntry = isStudioDoc
                      ? () => {
                          const docKey = `${root}\0${projectRel}`;
                          const hasDraft = isDocDraftDirty(drafts[docKey], loaded && loaded.key === docKey ? loaded.text : undefined);
                          pinDoc(selected.name, rel);
                          setSubTab(hasDraft ? "edit" : "preview");
                        }
                      : onOpenFile
                        ? () => onOpenFile(projectRel)
                        : undefined;
                    return (
                      <li key={rel} className="plugin-builder-command">
                        <div className="plugin-builder-command-head">
                          <span className="plugin-builder-command-text">
                            <code>{rel}</code>
                          </span>
                          {openEntry ? (
                            <Button size="sm" variant="ghost" icon={<FileText size="sm" />} onClick={openEntry}>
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
              {selected.displayVersion ? (
                <>
                  <dt>{t("skills.version")}</dt>
                  <dd className="plugins-mono">{formatSkillVersion(selected.displayVersion)}</dd>
                </>
              ) : null}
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
          categoriesBySkill={Object.fromEntries(studio.skills.map((skill) => [skill.name, skill.categories]))}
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
          <Button variant="primary" type="submit" form="skill-builder-add-skill" disabled={busy || !valid} icon={busy ? <Spinner size="sm" /> : undefined}>
            {t("skillBuilder.addSkillConfirm")}
          </Button>
        </>
      }
    >
      <form
        id="skill-builder-add-skill"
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
