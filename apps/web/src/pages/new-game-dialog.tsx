// Minimal flat New Project type picker (⌘N / ⌘K / project rail `+`) and Import dialog host.
// Clicking any kind or installed plugin template immediately creates and enters the project.
import { useState } from "react";
import { navigate } from "../app.tsx";
import type { Project } from "../engine.ts";
import { t, wordsIn } from "../i18n.ts";
import { Download, Spinner } from "../icons.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { useProjectsState } from "../shell.tsx";
import { Alert, Button, Dialog } from "../ui/index.ts";
import { KINDS, kindHint, kindName, makeProject, usePluginTemplates, type PluginTemplate, type StartChoice } from "./new-game.tsx";
import { NewProject, suggestFolder, useProjectsFolder } from "./projects.tsx";
import { failure } from "./settings-shared.tsx";

export function NewGameHostActive({
  picking,
  importing,
  onClosePicker,
  onImport,
  onCloseImport,
}: {
  picking: boolean;
  importing: boolean;
  onClosePicker: () => void;
  onImport: () => void;
  onCloseImport: () => void;
}) {
  const { projects, error: projectsError, retry: retryProjects } = useProjectsState();
  const projectsFolder = useProjectsFolder();
  const pluginTemplates = usePluginTemplates();
  return (
    <>
      {picking ? (
        <NewProjectPicker
          pluginTemplates={pluginTemplates}
          projects={projects}
          projectsError={projectsError}
          onRetryProjects={retryProjects}
          onClose={onClosePicker}
          onImport={onImport}
        />
      ) : null}
      {importing && projects && projectsFolder ? <NewProject projects={projects} suggested={suggestFolder(projects, projectsFolder)} onClose={onCloseImport} /> : null}
    </>
  );
}

function NewProjectPicker({
  pluginTemplates,
  projects,
  projectsError,
  onRetryProjects,
  onClose,
  onImport,
}: {
  pluginTemplates: PluginTemplate[];
  projects: Project[] | undefined;
  projectsError?: string;
  onRetryProjects: () => void;
  onClose: () => void;
  onImport: () => void;
}) {
  const [busyKey, setBusyKey] = useState<string>();
  const [error, setError] = useState<string>();

  const start = async (key: string, choice: StartChoice) => {
    if (busyKey || !projects) return;
    setBusyKey(key);
    setError(undefined);
    try {
      const made = await makeProject(choice, projects);
      onClose();
      navigate(made.path);
    } catch (cause) {
      setError(failure(cause));
      setBusyKey(undefined);
    }
  };

  return (
    <Dialog
      open
      size="sm"
      className="new-project-picker"
      onClose={() => !busyKey && onClose()}
      title={t("sidebar.newProject")}
      footer={
        <Button variant="ghost" size="sm" icon={<Download size="sm" />} disabled={busyKey !== undefined} onClick={onImport}>
          {t("home.fromFile")}
        </Button>
      }
    >
      {error ? <Alert tone="danger" title={error} /> : null}
      {!projects && projectsError ? (
        <Alert
          tone="danger"
          title={projectsError}
          action={
            <Button size="sm" onClick={onRetryProjects}>
              {t("common.retry")}
            </Button>
          }
        />
      ) : null}
      <div className="new-project-picker-list">
        {KINDS.map((each) => {
          const key = `kind:${each.kind}`;
          const busy = busyKey === key;
          return (
            <button
              key={key}
              type="button"
              className="new-project-picker-row"
              disabled={busyKey !== undefined || !projects}
              onClick={() => void start(key, { kind: each.kind })}
            >
              <span className="new-project-picker-tile" aria-hidden="true">
                {busy ? <Spinner size="sm" /> : <each.icon size="md" />}
              </span>
              <span className="new-project-picker-body">
                <span className="new-project-picker-name">{kindName(each.kind)}</span>
                <span className="new-project-picker-hint">{kindHint(each.kind)}</span>
              </span>
            </button>
          );
        })}
        {pluginTemplates.map((each) => {
          const key = `template:${each.name}`;
          const busy = busyKey === key;
          const title = wordsIn(each.title);
          return (
            <button
              key={key}
              type="button"
              className="new-project-picker-row"
              disabled={busyKey !== undefined || !projects}
              onClick={() => void start(key, { template: each.name })}
            >
              <span className="new-project-picker-tile" aria-hidden="true">
                {busy ? (
                  <Spinner size="sm" />
                ) : each.icon ? (
                  <img className="new-project-picker-logo" src={each.icon} alt="" draggable={false} />
                ) : (
                  <PluginTile size="xs" slug={each.plugin} name={title} />
                )}
              </span>
              <span className="new-project-picker-body">
                <span className="new-project-picker-name">{title}</span>
                <span className="new-project-picker-hint">{wordsIn(each.description)}</span>
              </span>
            </button>
          );
        })}
      </div>
    </Dialog>
  );
}
