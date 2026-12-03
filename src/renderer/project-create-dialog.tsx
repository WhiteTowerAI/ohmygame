import { useEffect, useRef, useState } from "react";
import { createConversation, createProject, getHomeComposerCapabilities, getProjectFolderType, getProjectLocation, listProjects, setProjectPlugin } from "./api.js";
import { saveBeforeLeaving } from "./app-navigation.js";
import { uploadAttachments, type ComposerAttachment } from "./composer-attachments.js";
import { activePluginMentions } from "./composer-mentions.js";
import { Folder, Spinner } from "./icons.js";
import { saveHomePrompt } from "./prompt-history.js";
import { defaultProjectName, isAppProjectType } from "./project-types.js";
import { CORE_CREATION_TYPES, newProjectKind, projectCreationType, projectTypeOptions, usePluginProjectTypes } from "./project-type-choices.js";
import { Button, Dialog, Field, Input, Select, Textarea } from "./ui/index.js";
import type {
  ConversationCapabilities,
  PluginMention,
  ProjectState,
  PromptAttachment,
  PromptMode,
} from "../shared/contracts.js";
import { appWidePluginSuits, projectTypeForCreation } from "../shared/project-runtime.js";
import { t } from "./i18n.js";
import "./project-create-dialog.css";

/** What Home's prompt box hands over: it becomes the project's first message. */
export interface FirstMessage {
  prompt: string;
  mentions: PluginMention[];
  attachments: ComposerAttachment[];
  mode: PromptMode;
  /** The type chosen on Home: one of the app's, or a plugin's `publisher/name:type`. */
  type?: string;
  /** Plugins the prompt mentions that are off, whose consent the person gave on Home. */
  turnOn?: ConversationCapabilities["plugins"];
}

/** The first message, sent in the new project's first conversation. */
export interface ProjectStart {
  conversationId: string;
  prompt: string;
  mentions: PluginMention[];
  mode: PromptMode;
  attachments: PromptAttachment[];
}

type Plugin = ConversationCapabilities["plugins"][number];

/**
 * Asks for an existing folder (desktop app only). It comes back as the project
 * that already uses it, or as a path for a new project; undefined if cancelled.
 */
export async function pickProjectFolder(): Promise<{ owner: ProjectState } | { path: string } | undefined> {
  const selectDirectory = window.ohMyGameDesktop?.selectProjectDirectory;
  if (!selectDirectory) throw new Error(t("createDialog.restartForFolders"));
  const selected = await selectDirectory();
  return selected ? projectFolder(selected) : undefined;
}

/** A folder as the project that already uses it, or as a path for a new project. */
export async function projectFolder(folder: string): Promise<{ owner: ProjectState } | { path: string }> {
  const owner = (await listProjects()).find((project) => project.workspacePath === folder);
  return owner ? { owner } : { path: folder };
}

/**
 * One dialog for every new project: from Home's prompt (with the prompt as the
 * first message), Start blank, Import folder and the Projects page. It asks
 * only what the folder needs; the agent asks the rest in the project.
 */
export function ProjectCreateDialog({
  initialType = "web-game",
  initialWorkspacePath,
  firstMessage,
  direct = false,
  onClose,
  onCreated,
  onOpenProject,
}: {
  initialType?: string;
  initialWorkspacePath?: string;
  firstMessage?: FirstMessage;
  /**
   * Creates the project as soon as it can, with nothing to fill in. The dialog
   * shows only for what needs the person: a type's plugin asking for access,
   * plugins that fail to load, or a failure or cancel while creating.
   */
  direct?: boolean;
  onClose: () => void;
  onCreated: (project: ProjectState, start?: ProjectStart) => void;
  onOpenProject?: (projectId: string) => void;
}) {
  const [prompt, setPrompt] = useState(firstMessage?.prompt ?? "");
  const [name, setName] = useState("");
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  // The types come from the plugins, so creating waits for them.
  const [pluginsPhase, setPluginsPhase] = useState<"loading" | "ready" | "error">("loading");
  const [pluginsRetry, setPluginsRetry] = useState(0);
  const mentions = activePluginMentions(prompt, firstMessage?.mentions ?? []);
  const referenced = plugins.filter((plugin) =>
    mentions.some((mention) => mention.name === plugin.name && mention.marketplaceId === plugin.marketplaceId),
  );
  // Types every mentioned plugin works in, by the kind of project each makes; one with no `appliesTo` fits all.
  const fits = (value: string) => referenced.every((plugin) => appWidePluginSuits(plugin.appliesTo, newProjectKind(value)));
  const types = CORE_CREATION_TYPES.filter(fits);
  const installedPluginTypes = usePluginProjectTypes();
  // If type loading fails, surface it when the mentioned plugins could use a plugin type.
  const offersPluginTypes = referenced.every((plugin) => !plugin.appliesTo || plugin.appliesTo.some((name) => name === "general" || projectTypeForCreation(name).includes(":")));
  const pluginTypes = (installedPluginTypes.types ?? []).filter((option) => fits(option.id));
  const offered = (value: string | undefined): value is string =>
    Boolean(value) && (types.some((option) => option === value) || pluginTypes.some((option) => option.id === value));
  const [workspacePath, setWorkspacePath] = useState(initialWorkspacePath);
  const [picked, setPicked] = useState<{ type: string; folder?: string | undefined }>();
  const [inspected, setInspected] = useState<{ folder: string; type?: string | undefined; error?: string }>();
  const [folderRetry, setFolderRetry] = useState(0);
  const folder = inspected?.folder === workspacePath ? inspected : undefined;
  const pickedHere = picked?.folder === workspacePath ? picked?.type : undefined;
  const folderError = !pickedHere && folder?.error;
  const chosenType = pickedHere ?? folder?.type ?? picked?.type;
  const preferred = projectTypeForCreation(firstMessage?.type ?? initialType);
  const wanted = chosenType ?? preferred;
  const unavailable = !isAppProjectType(wanted) && installedPluginTypes.types !== undefined
    && !installedPluginTypes.types.some((option) => option.id === wanted);
  // Else the type a mentioned plugin adds, then the first that fits.
  const addedType = pluginTypes.find((option) => referenced.some((plugin) => option.plugin?.id === plugin.id))?.id;
  const type: string = unavailable ? wanted : offered(chosenType) ? chosenType
    : offered(preferred) ? preferred
    : addedType ?? types[0] ?? pluginTypes[0]?.id ?? preferred;
  const projectKind = newProjectKind(type);
  // The mentioned plugins that are off and work in the type: creating the project turns them on.
  // What the prompt and type are now decides, not what Home sent.
  const owner = pluginTypes.find((option) => option.id === type)?.plugin?.id;
  const turnOn = referenced.filter((plugin) => plugin.id !== owner && plugin.off && appWidePluginSuits(plugin.appliesTo, projectKind));
  // Home's plugin type loads apart from the plugins.
  const ready = pluginsPhase === "ready" && (!workspacePath || !!pickedHere || (!!folder && !folder.error))
    && (isAppProjectType(wanted) || installedPluginTypes.types !== undefined);
  // Where a project without a chosen folder goes: Settings → General → Project location, else OhMyGame's own storage.
  const [defaultLocation, setDefaultLocation] = useState<{ location?: string; storage?: string }>({});
  useEffect(() => {
    let active = true;
    void getProjectLocation().then((value) => { if (active) setDefaultLocation(value); }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  // A folder that names its type starts on it; creating it as another type is refused.
  useEffect(() => {
    if (!workspacePath) return;
    let active = true;
    void getProjectFolderType(workspacePath).then(({ type: named }) => {
      if (active) setInspected({ folder: workspacePath, type: named && projectTypeForCreation(named) });
    }).catch((cause) => { if (active) setInspected({ folder: workspacePath, error: errorMessage(cause) }); });
    return () => { active = false; };
  }, [workspacePath, folderRetry]);
  const [selectingWorkspace, setSelectingWorkspace] = useState(false);
  const [existingProject, setExistingProject] = useState<ProjectState>();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const created = useRef<{ key: string; project: ProjectState; conversationId?: string } | undefined>(undefined);
  // Types are waited for when offered or when Home asked for a plugin's type.
  const typesFailed = installedPluginTypes.failed && (offersPluginTypes || !isAppProjectType(wanted));
  const loadFailed = pluginsPhase === "error" || typesFailed || !!folderError;
  const [shown, setShown] = useState(!direct);

  useEffect(() => {
    let active = true;
    setPluginsPhase("loading");
    void getHomeComposerCapabilities().then((value) => {
      if (!active) return;
      setPlugins(value.plugins);
      setPluginsPhase("ready");
    }).catch(() => { if (active) setPluginsPhase("error"); });
    return () => { active = false; };
  }, [pluginsRetry]);

  function close(): void {
    if (!creating) onClose();
  }

  const started = useRef(false);
  // Leaving the page by other means while creating does not pull the person back.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (shown) return;
    // The type Home asked for may be gone; the person picks another rather than get the first.
    if (loadFailed || unavailable || (ready && type !== preferred)) setShown(true);
    else if (ready && !started.current) {
      started.current = true;
      void submit();
    }
  }, [shown, ready, loadFailed, type, unavailable]);

  // State updates too late to stop a second click in the same tick.
  const submitting = useRef(false);
  async function submit(): Promise<void> {
    if (submitting.current || creating || !ready || unavailable) return;
    submitting.current = true;
    try { await create(); }
    finally { submitting.current = false; }
  }

  async function create(): Promise<void> {
    setCreating(true);
    setError(undefined);
    try {
      if (!offered(type)) throw new Error(t("createDialog.incompatiblePlugins"));
      const input = {
        ...(name.trim() ? { name: name.trim() } : {}),
        ...projectCreationType(type),
        ...(workspacePath ? { workspacePath } : {}),
      };
      await saveBeforeLeaving();
      if (!mounted.current) return;
      // Retrying after a failure reuses the project, unless the choices changed.
      const key = JSON.stringify(input);
      if (created.current?.key !== key) created.current = { key, project: await createProject(input) };
      const project = created.current.project;
      // Turning them on, and the type's plugin with the project, allows what they ask for.
      for (const plugin of turnOn) await setProjectPlugin(project.id, plugin.id, true);
      const text = prompt.trim();
      if (!firstMessage || (!text && !firstMessage.attachments.length)) {
        onCreated(project);
        return;
      }
      created.current.conversationId ??= (await createConversation(project.id)).id;
      const attachments = await uploadAttachments(project.id, crypto.randomUUID(), firstMessage.attachments);
      saveHomePrompt({ prompt: text, mentions });
      if (!mounted.current) return;
      onCreated(project, { conversationId: created.current.conversationId, prompt: text, mentions, mode: firstMessage.mode, attachments });
    } catch (cause) {
      setError(errorMessage(cause));
      setCreating(false);
      setShown(true);
    }
  }

  async function chooseWorkspace(): Promise<void> {
    setSelectingWorkspace(true);
    setError(undefined);
    setExistingProject(undefined);
    try {
      const picked = await pickProjectFolder();
      if (!picked) return;
      if ("owner" in picked) setExistingProject(picked.owner);
      else setWorkspacePath(picked.path);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSelectingWorkspace(false);
    }
  }

  if (!shown) return null;

  // A folder the person chose or set is shown as its path; OhMyGame's own storage by name, its path on hover.
  const locationPath = workspacePath ?? defaultLocation.location;
  const locationTitle = locationPath ?? defaultLocation.storage;
  return (
    <Dialog open onClose={close} title={t("createDialog.newProject")} size="md"
      footer={<>
        <Button disabled={creating} onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" disabled={creating || !ready || unavailable} icon={creating || (!ready && !loadFailed) ? <Spinner size="sm" /> : undefined} onClick={() => void submit()}>
          {firstMessage ? t("createDialog.createAndStart") : t("common.create")}
        </Button>
      </>}>
      <form className="new-project-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {firstMessage ? (
          <Field label={t("createDialog.firstMessage")}>
            {(props) => <Textarea {...props} rows={3} value={prompt} disabled={creating}
              onChange={(event) => setPrompt(event.target.value)} />}
          </Field>
        ) : null}
        <Field label={t("common.name")}>
          {(props) => <Input {...props} value={name} maxLength={120} disabled={creating}
            placeholder={firstMessage ? t("createDialog.namedFromPrompt") : defaultProjectName(projectKind.type)}
            onChange={(event) => setName(event.target.value)} />}
        </Field>
        <Field label={t("createDialog.type")}>
          {(props) => <Select<string> id={props.id} label={t("createDialog.type")} value={type}
            onChange={(type) => setPicked({ type, folder: workspacePath })}
            options={projectTypeOptions(types, pluginTypes)} />}
        </Field>
        {unavailable ? <p className="home-notice" role="alert">{t("newGame.unavailableType")}</p> : null}
        {/* Only a folder shown by its path needs saying how it is used. */}
        <Field label={t("creator.workspace")} hint={workspacePath ? t("createDialog.usesFolder") : locationPath ? t("createDialog.newFolder") : undefined}>
          {(props) => (
            // One box with the folder and its buttons, as tall as the fields above; a folder is only chosen with the button.
            <div className="new-project-location">
              <Folder size="sm" className="new-project-location-icon" aria-hidden="true" />
              <output {...props} className={`new-project-location-path${locationPath ? " is-path" : ""}`} title={locationTitle}>
                <bdi>{locationPath ?? t("settings.general.projectLocationDefault")}</bdi>
              </output>
              <Button size="sm" disabled={creating || selectingWorkspace} onClick={() => void chooseWorkspace()}>
                {selectingWorkspace ? t("createDialog.opening") : workspacePath ? t("createDialog.chooseAnother") : t("creator.chooseFolder")}
              </Button>
              {workspacePath ? <Button size="sm" variant="ghost" disabled={creating} onClick={() => setWorkspacePath(undefined)}>{t("common.clear")}</Button> : null}
            </div>
          )}
        </Field>
        {folderError ? (
          <p className="new-project-error" role="alert">
            {folderError}
            <Button size="sm" onClick={() => { setInspected(undefined); setFolderRetry((value) => value + 1); }}>{t("common.retry")}</Button>
          </p>
        ) : null}
        {existingProject ? (
          <p className="new-project-error" role="alert">
            {t("creator.folderInUse", { name: existingProject.name })}
            {onOpenProject ? <Button size="sm" onClick={() => onOpenProject(existingProject.id)}>{t("creator.openProject")}</Button> : null}
          </p>
        ) : null}
        {typesFailed ? (
          <p className="new-project-error" role="alert">
            {t("createDialog.pluginsFailed")}
            <Button size="sm" onClick={installedPluginTypes.retry}>{t("common.retry")}</Button>
          </p>
        ) : null}
        {pluginsPhase === "error" ? (
          <p className="new-project-error" role="alert">
            {t("createDialog.pluginsFailed")}
            <Button size="sm" onClick={() => setPluginsRetry((value) => value + 1)}>{t("common.retry")}</Button>
          </p>
        ) : null}
        {error ? <p className="new-project-error" role="alert">{error}</p> : null}
        {/* Enter in a field submits; the visible buttons are in the footer. */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
