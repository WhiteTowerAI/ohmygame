// The menu every project has wherever it shows (its card, its page's title), as OhMyGame's (project-card.tsx): open
// (on a card), rename, duplicate, open its folder (on this computer; elsewhere, copy its path), export, its icon, the
// models it generates with, its file history, and remove it from the list. Renaming and removing ask first; a project's page follows its project to the new name, or back to
// the list. Removing leaves the folder, as OhMyGame's does for a project outside its own folder.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, isLocal, listProjects, onNewEvents, type Project, projectClient } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { pathName, pathParent } from "../paths.ts";
import { Copy, Download, Duplicate, FolderOpen, History, Image, Pencil, Pin, Play, Plug, Skill as SkillMark, Sparkles, Trash2 } from "../icons.ts";
import { isProjectPinned, renameProjectChoices, toggleProjectPin, usePinnedProjects } from "../project-list.tsx";
import { FileHistoryDialog } from "./file-history.tsx";
import { intoProject, MediaPicker } from "./media-picker.tsx";
import { ProjectPluginsDialog } from "./project-plugins-dialog.tsx";
import { ProjectSkillsDialog } from "./project-skills-dialog.tsx";
import { projectPath, publishProjects, SYMBOL_ICONS } from "../shell.tsx";
import { PROJECT_SYMBOLS, PROJECT_TONES, projectSymbol } from "@omg/protocol";
import { Alert, Button, Checkbox, Dialog, Input, type MenuEntry, Select, useConfirm, useToast } from "../ui/index.ts";
import { ProviderMark } from "./model-picker.tsx";
import { Group, Row } from "./settings.tsx";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const refresh = () => listProjects().then(publishProjects, () => {});
/** The pictures `omg project icon` takes. */
const ICON_FILE = /\.(png|jpe?g|webp|gif)$/i;

const hereAt = (project: Project) => decodeURIComponent(location.pathname) === decodeURIComponent(projectPath(project));

/** Removes a project from OhMyGame's list after confirmation, navigating away if it is currently open. */
export async function forgetProjectWithConfirm(
  project: Project,
  confirm: (options: { title: string; description: string; confirmLabel: string }) => Promise<boolean>,
  toast: (options: { title: string; description?: string; tone?: "danger" }) => void,
): Promise<boolean> {
  if (!(await confirm({ title: t("projectMenu.forgetTitle", { name: project.name }), description: t("projectMenu.forgetDescription", { path: project.root }), confirmLabel: t("projectMenu.forgetConfirm") }))) return false;
  try {
    await engine.run("project_forget", { folder: project.root }, { yes: true });
    if (hereAt(project)) navigate(project.plugin ? "/plugins?tab=mine" : "/");
    await refresh();
    return true;
  } catch (cause) {
    toast({ title: t("projectMenu.forgetFailed"), description: failure(cause), tone: "danger" });
    return false;
  }
}

/** Updates UI choices, refreshes the project list, and follows the renamed project if it is currently open. */
export async function finishProjectRename(project: Project, nextRoot: string): Promise<void> {
  renameProjectChoices(project.root, nextRoot);
  const follow = hereAt(project);
  await refresh();
  if (follow) navigate(projectPath({ name: pathName(nextRoot) }));
}

/** `open` is a card's: its menu opens the project too. */
export function useProjectMenu(project: Project, open?: () => void): { menu: MenuEntry[]; dialogs: ReactNode; openPlugins: () => void } {
  const [renaming, setRenaming] = useState(false);
  const [history, setHistory] = useState(false);
  const [choosingIcon, setChoosingIcon] = useState(false);
  const [choosingModels, setChoosingModels] = useState(false);
  const [managingSkills, setManagingSkills] = useState(false);
  const [managingPlugins, setManagingPlugins] = useState(false);
  const [exporting, setExporting] = useState(false);
  const pinnedRoots = usePinnedProjects();
  const pinned = isProjectPinned(project.root, pinnedRoots);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();

  const duplicate = async () => {
    // "<name> copy", then "<name> copy 2", …: the engine refuses a folder that has files.
    for (let number = 1; number < 50; number++) {
      const folder = `${pathParent(project.root)}/${project.name} copy${number > 1 ? ` ${number}` : ""}`;
      try {
        const made = (await engine.run("project_new", { folder, from: project.root })).data as { root: string };
        await refresh();
        navigate(projectPath({ name: pathName(made.root) }));
        return;
      } catch (cause) {
        if ((cause as { body?: { code?: string } }).body?.code !== "conflict") return toast({ title: t("projectMenu.duplicateFailed"), description: failure(cause), tone: "danger" });
      }
    }
  };

  const forget = () => forgetProjectWithConfirm(project, confirm, toast);

  const openFolder = async () => {
    try {
      await projectClient(project.root).run("project_reveal", { file: "." });
    } catch (cause) {
      toast({ title: t("projectMenu.openFolderFailed"), description: failure(cause), tone: "danger" });
    }
  };

  // A phone can't open the computer's folder; the path is what it can use, so a failed copy shows it.
  const copyPath = async () => {
    if (await copyText(project.root)) toast({ title: t("projectMenu.pathCopied") });
    else toast({ title: t("common.copyFailed"), description: project.root, tone: "danger" });
  };

  const forgetItem: MenuEntry = { label: t("projectMenu.forget"), icon: <Trash2 size="sm" />, danger: true, onSelect: () => void forget() };
  // A project whose folder is gone can only leave the list.
  const menu: MenuEntry[] = project.missing ? [forgetItem] : [
    ...(open ? [{ label: t("projectMenu.open"), icon: <Play size="sm" />, onSelect: open }] : []),
    { label: pinned ? t("projectMenu.unpin") : t("projectMenu.pin"), icon: <Pin size="sm" />, onSelect: () => void toggleProjectPin(project.root) },
    { label: t("projectMenu.rename"), icon: <Pencil size="sm" />, onSelect: () => setRenaming(true) },
    { label: t("projectMenu.duplicate"), icon: <Duplicate size="sm" />, onSelect: () => void duplicate() },
    // The folder opens on the computer running the engine: from a phone, its path is what's of use.
    isLocal()
      ? { label: t("projectMenu.openFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void openFolder() }
      : { label: t("projectMenu.copyPath"), icon: <Copy size="sm" />, onSelect: () => void copyPath() },
    ...(project.plugin
      ? []
      : [
          { label: t("projectMenu.export"), icon: <Download size="sm" />, onSelect: () => setExporting(true) },
          { label: t("mediaPicker.changeIcon"), icon: <Image size="sm" />, onSelect: () => setChoosingIcon(true) },
          { label: t("projectMenu.models"), icon: <Sparkles size="sm" />, onSelect: () => setChoosingModels(true) },
          { label: t("projectPlugins.title"), icon: <Plug size="sm" />, onSelect: () => setManagingPlugins(true) },
        ]),
    { label: t("projectSkills.title"), icon: <SkillMark size="sm" />, onSelect: () => setManagingSkills(true) },
    { label: t("fileHistory.title"), icon: <History size="sm" />, onSelect: () => setHistory(true) },
    "separator",
    forgetItem,
  ];
  const dialogs = (
    <>
      {renaming ? (
        <RenameProjectDialog
          project={project}
          onClose={() => setRenaming(false)}
          onRenamed={async (root) => {
            setRenaming(false);
            await finishProjectRename(project, root);
          }}
        />
      ) : null}
      {history ? <FileHistoryDialog project={project} onClose={() => setHistory(false)} /> : null}
      {choosingIcon ? <IconDialog project={project} onClose={() => setChoosingIcon(false)} /> : null}
      {choosingModels ? <ModelsDialog project={project} onClose={() => setChoosingModels(false)} /> : null}
      {managingPlugins ? <ProjectPluginsDialog project={project} onClose={() => setManagingPlugins(false)} /> : null}
      {managingSkills ? <ProjectSkillsDialog project={project} onClose={() => setManagingSkills(false)} /> : null}
      {exporting ? <ExportDialog project={project} onClose={() => setExporting(false)} /> : null}
      {confirmDialog}
    </>
  );
  return { menu, dialogs, openPlugins: () => setManagingPlugins(true) };
}

/**
 * The project's icon, applied as it's chosen, as OhMyGame's appearance settings: one of the default icons on one of
 * its backgrounds, or a picture from this project, another (copied in) or this computer.
 */
function IconDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const shown = projectSymbol(project.name, project.symbol);
  const ownPicture = Boolean(project.icon);
  const change = async (input: Record<string, unknown>) => {
    setBusy(true);
    try {
      await projectClient(project.root).run("project_icon", input);
      await refresh();
    } catch (cause) {
      toast({ title: t("mediaPicker.iconFailed"), description: failure(cause), tone: "danger" });
    } finally {
      setBusy(false);
    }
  };
  if (picking) {
    return (
      <MediaPicker
        title={t("mediaPicker.chooseIcon")}
        root={project.root}
        kinds={["image"]}
        accept={(file) => ICON_FILE.test(file)}
        upload="image/png,image/jpeg,image/webp,image/gif"
        onClose={() => setPicking(false)}
        onPick={([item]) => {
          setPicking(false);
          void intoProject(project.root, item!).then((image) => change({ image }), (cause: unknown) => toast({ title: t("mediaPicker.iconFailed"), description: failure(cause), tone: "danger" }));
        }}
      />
    );
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("mediaPicker.changeIcon")}
      footer={
        <>
          {ownPicture || project.symbol ? (
            <Button variant="ghost" disabled={busy} onClick={() => void change({ clear: true })}>
              {t("projectIcon.reset")}
            </Button>
          ) : null}
          <Button icon={<Image size="sm" />} disabled={busy} onClick={() => setPicking(true)}>
            {t("projectIcon.picture")}
          </Button>
        </>
      }
    >
      <div className="project-icon-picker">
        <div className="project-icon-symbols" role="radiogroup" aria-label={t("projectIcon.library")}>
          {PROJECT_SYMBOLS.map((name) => {
            const Symbol = SYMBOL_ICONS[name];
            const label = t(`projectIcon.symbols.${name}`);
            return (
              <button key={name} type="button" role="radio" aria-checked={!ownPicture && shown.icon === name} aria-label={label} title={label} disabled={busy} className="project-icon-symbol" onClick={() => void change({ symbol: name, tone: shown.tone })}>
                <Symbol size={18} aria-hidden="true" />
              </button>
            );
          })}
        </div>
        <div className="project-icon-tones" role="radiogroup" aria-label={t("projectIcon.tone")}>
          {Array.from({ length: PROJECT_TONES }, (_, tone) => (
            <button key={tone} type="button" role="radio" aria-checked={!ownPicture && shown.tone === tone} aria-label={t("projectIcon.toneOption", { number: tone + 1 })} disabled={busy} className="project-icon-tone" style={{ background: `var(--project-cover-bg-${tone})` }} onClick={() => void change({ symbol: shown.icon, tone })} />
          ))}
        </div>
      </div>
    </Dialog>
  );
}

interface MediaModels {
  media: "image" | "video" | "3d" | "audio";
  models: { name: string; label?: string }[];
  /** The project's own default. */
  project?: string;
  /** This computer's, which the project follows without its own. */
  computer?: string;
}

/** The models `omg gen` uses in this project (`omg project models`), each kind following this computer's until chosen. */
/** Export as a ZIP: OhMyGame's files (canvas, media records) by default, the chats only when asked, or the game alone. */
function ExportDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [ours, setOurs] = useState(true);
  const [chats, setChats] = useState(false);
  const download = () => {
    const link = document.createElement("a");
    link.href = `/v1/project-export?${new URLSearchParams({ root: project.root, ...(ours ? (chats ? { chats: "1" } : {}) : { game: "1" }) })}`;
    link.download = `${project.name}.zip`;
    link.click();
    onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("projectMenu.export")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" icon={<Download size="sm" />} onClick={download}>
            {t("projectMenu.exportZip")}
          </Button>
        </>
      }
    >
      <div className="project-export">
        <Checkbox checked={ours} onChange={setOurs} label={t("projectMenu.exportOurs")} description={t("projectMenu.exportOursHint")} />
        <Checkbox checked={ours && chats} disabled={!ours} onChange={setChats} label={t("projectMenu.exportChats")} description={t("projectMenu.exportChatsHint")} />
      </div>
    </Dialog>
  );
}

function ModelsDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [lists, setLists] = useState<MediaModels[]>();
  const [failed, setFailed] = useState<string>();
  const client = projectClient(project.root);
  // The latest request: an older answer arriving after it is dropped.
  const latest = useRef(0);
  const load = () => {
    const request = ++latest.current;
    return client.run("models", {}).then(
      (result) => request === latest.current && setLists((result.data as { media: MediaModels[] }).media),
      (cause: unknown) => request === latest.current && setFailed(failure(cause)),
    );
  };
  useEffect(() => void load(), [project.root]);
  // Changed elsewhere too (the CLI, Settings): shown as it is now.
  useEffect(() => onNewEvents((event) => event.type === "providers.changed" && void load()), [project.root]);
  const choose = async (media: MediaModels["media"], model: string) => {
    try {
      await client.run("project_models", model ? { media, model } : { media, clear: true }, { yes: true });
      setFailed(undefined);
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
  };
  const labelOf = (list: MediaModels, name: string) => list.models.find((model) => model.name === name)?.label ?? name;
  // A kind shows once some model makes it, or the project chose one since gone.
  const shown = lists?.filter((list) => list.models.length || list.project);
  return (
    <Dialog open onClose={onClose} size="sm" title={t("projectMenu.models")} footer={<Button onClick={onClose}>{t("common.close")}</Button>}>
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {shown && !shown.length ? <p className="settings-meta">{t("projectMenu.modelsNone")}</p> : null}
      {shown?.length ? (
        <div className="project-models">
          <Group label={t("projectMenu.models")}>
            {shown.map((list) => (
              <Row key={list.media} compact title={t(`settings.media.${list.media}`)}>
                <Select
                  size="sm"
                  label={t(`settings.media.${list.media}`)}
                  value={list.project ?? ""}
                  options={[
                    { value: "", label: list.computer ? t("projectMenu.modelsComputer", { model: labelOf(list, list.computer) }) : t("settings.automatic"), ...(list.computer ? { icon: <ProviderMark provider={list.computer.split("/")[0]} /> } : {}) },
                    ...list.models.map((model) => ({ value: model.name, label: model.label ?? model.name, icon: <ProviderMark provider={model.name.split("/")[0]} /> })),
                    ...(list.project && !list.models.some((model) => model.name === list.project) ? [{ value: list.project, label: list.project }] : []),
                  ]}
                  onChange={(next) => void choose(list.media, next)}
                />
              </Row>
            ))}
          </Group>
        </div>
      ) : null}
    </Dialog>
  );
}

export function RenameProjectDialog({ project, onClose, onRenamed }: { project: Project; onClose: () => void; onRenamed: (root: string) => Promise<void> }) {
  const [name, setName] = useState(project.name);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const typed = name.trim();
  const save = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      const renamed = (await projectClient(project.root).run("project_rename", { name: typed }, { yes: true })).data as { root: string };
      await onRenamed(renamed.root);
    } catch (cause) {
      setFailed(failure(cause));
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      title={t("projectMenu.renameTitle")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" type="submit" form="rename-project" disabled={busy}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <form
        id="rename-project"
        onSubmit={(event) => {
          event.preventDefault();
          // As OhMyGame's: the same name, or none, just closes.
          if (!typed || typed === project.name) onClose();
          else void save();
        }}
      >
        {/* As OhMyGame's: the name alone, and why it couldn't be saved. Enter that ends an input method's word picks it. */}
        <div className="ui-field">
          <div className="ui-field-control">
            <Input
              aria-label={t("projectMenu.name")}
              aria-describedby={failed ? "rename-project-error" : undefined}
              aria-invalid={failed ? true : undefined}
              value={name}
              onChange={(event) => setName(event.target.value)}
              onFocus={(event) => event.target.select()}
              onKeyDown={(event) => {
                if (event.key === "Enter" && isComposing(event)) event.preventDefault();
              }}
              spellCheck={false}
            />
            {failed ? (
              <p id="rename-project-error" className="ui-field-error">
                {failed}
              </p>
            ) : null}
          </div>
        </div>
      </form>
    </Dialog>
  );
}
