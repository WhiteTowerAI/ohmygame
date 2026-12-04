// The menu every project has wherever it shows (its card, its page's title), as OhMyGame's: rename, duplicate,
// export, copy its path, and take it off the list. Renaming and removing ask first; a project's page follows its
// project to the new name, or back to the list.
import { type ReactNode, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, listProjects, type Project, projectClient } from "../engine.ts";
import { t } from "../i18n.ts";
import { Copy, Download, Duplicate, Minus, Pencil } from "../icons.ts";
import { projectPath, publishProjects } from "../shell.tsx";
import { Button, Dialog, Field, Input, type MenuEntry, useConfirm, useToast } from "../ui/index.ts";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const refresh = () => listProjects().then(publishProjects, () => {});
const parentOf = (root: string) => root.slice(0, root.lastIndexOf("/"));
const nameOf = (root: string) => root.slice(root.lastIndexOf("/") + 1);

export function useProjectMenu(project: Project): { menu: MenuEntry[]; dialogs: ReactNode } {
  const [renaming, setRenaming] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const toast = useToast();
  const here = () => decodeURIComponent(location.pathname) === decodeURIComponent(projectPath(project));

  const duplicate = async () => {
    // "<name> copy", then "<name> copy 2", …: the engine refuses a folder that has files.
    for (let number = 1; number < 50; number++) {
      const folder = `${parentOf(project.root)}/${project.name} copy${number > 1 ? ` ${number}` : ""}`;
      try {
        const made = (await engine.run("project_new", { folder, from: project.root })).data as { root: string };
        await refresh();
        navigate(projectPath({ name: nameOf(made.root) }));
        return;
      } catch (cause) {
        if ((cause as { body?: { code?: string } }).body?.code !== "conflict") return toast({ title: t("projectMenu.duplicateFailed"), description: failure(cause), tone: "danger" });
      }
    }
  };

  const forget = async () => {
    if (!(await confirm({ title: t("projectMenu.forgetTitle", { name: project.name }), description: t("projectMenu.forgetDescription"), confirmLabel: t("projectMenu.forget") }))) return;
    try {
      await engine.run("project_forget", { folder: project.root }, { yes: true });
      if (here()) navigate("/");
      await refresh();
    } catch (cause) {
      toast({ title: t("projectMenu.forgetFailed"), description: failure(cause), tone: "danger" });
    }
  };

  const exportZip = () => {
    const link = document.createElement("a");
    link.href = `/v1/project-export?${new URLSearchParams({ root: project.root })}`;
    link.download = `${project.name}.zip`;
    link.click();
  };

  const forgetItem: MenuEntry = { label: t("projectMenu.forget"), icon: <Minus size="sm" />, onSelect: () => void forget() };
  // A project whose folder is gone can only leave the list.
  const menu: MenuEntry[] = project.missing ? [forgetItem] : [
    { label: t("projectMenu.rename"), icon: <Pencil size="sm" />, onSelect: () => setRenaming(true) },
    { label: t("projectMenu.duplicate"), icon: <Duplicate size="sm" />, onSelect: () => void duplicate() },
    { label: t("projectMenu.export"), icon: <Download size="sm" />, onSelect: exportZip },
    { label: t("projectMenu.copyPath"), icon: <Copy size="sm" />, onSelect: () => void navigator.clipboard?.writeText(project.root) },
    "separator",
    forgetItem,
  ];
  const dialogs = (
    <>
      {renaming ? (
        <Rename
          project={project}
          onClose={() => setRenaming(false)}
          onRenamed={async (root) => {
            setRenaming(false);
            const follow = here();
            await refresh();
            if (follow) navigate(projectPath({ name: nameOf(root) }));
          }}
        />
      ) : null}
      {confirmDialog}
    </>
  );
  return { menu, dialogs };
}

function Rename({ project, onClose, onRenamed }: { project: Project; onClose: () => void; onRenamed: (root: string) => Promise<void> }) {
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
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="rename-project" disabled={busy || !typed || typed === project.name}>
            {t("projectMenu.rename")}
          </Button>
        </>
      }
    >
      <form
        id="rename-project"
        onSubmit={(event) => {
          event.preventDefault();
          if (typed && typed !== project.name) void save();
        }}
      >
        <Field label={t("projectMenu.folderName")} hint={t("projectMenu.renameHint")} error={failed}>
          {(field) => <Input {...field} autoFocus value={name} onChange={(event) => setName(event.target.value)} onFocus={(event) => event.target.select()} spellCheck={false} />}
        </Field>
      </form>
    </Dialog>
  );
}
