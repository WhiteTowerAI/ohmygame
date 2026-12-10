// The new project dialog, as OhMyGame's (new-game.tsx): every way to start a game opens it — Home's kind cards and
// its +, the Projects page, the project rail's +, the command menu and ⌘N. The kind's picture heads it; under the
// kinds, the first message with its model. Sending makes the project (named for now, `omg new --auto-name`), starts
// a chat there with the message, and opens it; the message names the folder. Start blank makes the project without a
// message; Choose project starts from a game's ZIP or folder. What was typed stays when the dialog closes.
import { type FormEvent, type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatSummary } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { engine, projectClient, type Project } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowUp, FilePlus, FolderOpen, GalleryWide, Gamepad2, Globe2, Lightbulb, Plus, Spinner, X } from "../icons.ts";
import { sendsMessage } from "../preferences.ts";
import { pathName } from "../paths.ts";
import { projectPath, useProjects } from "../shell.tsx";
import { Button, Dialog } from "../ui/index.ts";
import { lastModel, ModelPicker, pickerModels, useAgentModels, type PickerModel } from "./model-picker.tsx";
import { NewProject, readProjectsFolder, suggestFolder, useProjectsFolder } from "./projects.tsx";
import webGame from "../project-types/web-game.webp";
import general from "../project-types/general.webp";
import assetCanvas from "../project-types/asset-canvas.webp";
import { keepChoice } from "../choices.ts";

/** What a project starts as. The kind does its work when the project is made (`omg new --kind`): the project doesn't remember it. */
export type Kind = "web" | "general" | "assets" | "plugin";
/** OhMyGame's names for them, which their words are kept under. */
const WORDS: Record<Kind, string> = { web: "web-game", general: "general", assets: "asset-canvas", plugin: "plugin" };
/** The kinds a game starts as; plugins are made from Plugins › Mine. */
export const KINDS: { kind: Kind; picture: string; icon: typeof Globe2 }[] = [
  { kind: "web", picture: webGame, icon: Globe2 },
  { kind: "general", picture: general, icon: Gamepad2 },
  { kind: "assets", picture: assetCanvas, icon: GalleryWide },
];
export const kindName = (kind: Kind) => t(`projectType.${WORDS[kind]}`);
export const kindHint = (kind: Kind) => t(`projectTypeDescription.${WORDS[kind]}`);
/** What the chat's box asks for in a project just made of this kind. */
export const kindPlaceholder = (kind: Kind) => t(`newGame.placeholder.${WORDS[kind]}`);
export const isKind = (value: string | null): value is Kind => value === "web" || value === "general" || value === "assets" || value === "plugin";

const OPEN_EVENT = "ohmygame:new-game";
const KIND_KEY = "ohmygame:new-game-kind";
/** Opens the dialog on `kind`, else the one used last; `start: "import"` goes straight to choosing a game. */
export function openNewGame(request: { kind?: Kind; start?: "import" } = {}): void {
  dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: request }));
}

function rememberedKind(): Kind {
  try {
    const saved = localStorage.getItem(KIND_KEY);
    return KINDS.find((each) => each.kind === saved)?.kind ?? "web";
  } catch {
    return "web";
  }
}

/** Ideas the bulb fills in, by kind, as OhMyGame's (sent to the agent as typed, so they're in the page's language). */
const IDEAS: Record<Kind, string[]> = {
  web: ["home.ideas.web.dungeon", "home.ideas.web.merge", "home.ideas.web.racing"],
  general: ["home.ideas.general.platformer", "home.ideas.general.puzzle", "home.ideas.general.towerDefense", "home.ideas.general.cards"],
  assets: ["home.ideas.assets.knight", "home.ideas.assets.forest", "home.ideas.assets.effects"],
  plugin: [],
};

/** The message being written, kept while the dialog is closed, until it is sent. */
let draft = "";

interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
  hidden: boolean;
}

/** Every ready agent's models, as a new chat's picker lists them; asked once the picker opens. */
function useNewChatModel() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const { models, load: loadLists } = useAgentModels(engine);
  const [chosen, setPicked] = useState<{ agent: string; model: string; effort?: string }>();
  useEffect(() => {
    void engine.run("agents", {}).then(
      (result) => setAgents((result.data as { agents: AgentRow[] }).agents),
      () => setAgents([]),
    );
  }, []);
  const ready = (agents ?? []).filter((each) => each.installed && !each.hidden);
  // The agent set for new chats, on its model chosen last, as a new chat in a project starts.
  const last = chosen ? undefined : lastModel(ready.find((each) => each.default)?.name ?? ready[0]?.name);
  const picked = chosen ?? (last && { agent: last.agent, model: last.id, effort: last.effort });
  const agent = picked?.agent ?? ready.find((each) => each.default)?.name ?? ready[0]?.name;
  const load = () => loadLists(ready.map(({ name }) => name));
  // The button names the model: an agent whose models were never listed here has them asked now.
  useEffect(() => {
    if (agent && !models[agent]) loadLists([agent]);
  }, [agent, models, loadLists]);
  const lists = ready.map((each) => ({ each, list: models[each.name] }));
  const loaded = lists.flatMap(({ each, list }) => (Array.isArray(list) ? pickerModels(each, list) : []));
  const pending = lists.some(({ list }) => list === "loading" || list === undefined);
  const own = agent ? models[agent] : undefined;
  const ownDefault = Array.isArray(own) ? own.find((each) => each.default)?.id : undefined;
  const title = ready.find((each) => each.name === agent)?.title ?? agent ?? "";
  const value: PickerModel | undefined = picked
    ? (loaded.find((each) => each.agent === picked.agent && each.id === picked.model) ?? { agent: picked.agent, id: picked.model, title: picked.model, group: picked.agent, groupName: title })
    : (loaded.find((each) => each.agent === agent && each.id === ownDefault) ?? (agent ? { agent, id: "", title, group: agent, groupName: title } : undefined));
  return {
    /** No agent at all: nothing can answer the message. */
    none: agents !== undefined && !ready.length,
    agent,
    model: picked?.model,
    effort: picked?.effort,
    picker: { models: loaded.length || !pending ? loaded : undefined, failed: !loaded.length && lists.length > 0 && lists.every(({ list }) => list === "failed"), value },
    load,
    pick: (option: PickerModel, level?: string) => setPicked({ agent: option.agent, model: option.id, ...(level && level !== option.defaultEffort ? { effort: level } : {}) }),
    chooseEffort: (level: string) => value && setPicked({ agent: value.agent, model: value.id || (ownDefault ?? ""), ...(level !== value.defaultEffort ? { effort: level } : {}) }),
  };
}

/** Makes a project of `kind`: plugin projects live in `<home>/plugin-projects`, games beside the others. */
async function makeProject(kind: Kind, projects: Project[]): Promise<{ root: string; path: string }> {
  const input = kind === "plugin" ? { kind, autoName: true } : { folder: suggestFolder(projects, await readProjectsFolder()), kind, autoName: true };
  const made = (await engine.run("project_new", input)).data as { root: string };
  return { root: made.root, path: `${projectPath({ name: pathName(made.root) })}?kind=${kind}` };
}

/** Makes a new game project from a named template (e.g. a plugin's template) and opens it. */
export async function startFromTemplate(template: string, projects: Project[]): Promise<void> {
  const made = (await engine.run("project_new", { folder: suggestFolder(projects, await readProjectsFolder()), template, autoName: true })).data as { root: string };
  navigate(projectPath({ name: pathName(made.root) }));
}

/**
 * Makes a project of `kind` with no message and opens it: Start blank, and Plugins › Mine's Create with AI. `query`:
 * what its new chat starts with (`try`: words in the box; `skill`: making a Skill).
 */
export async function startProject(kind: Kind, projects: Project[], query?: Record<string, string>): Promise<void> {
  const made = await makeProject(kind, projects);
  navigate(query ? `${made.path}&${new URLSearchParams(query)}` : made.path);
}

export function NewGameHost() {
  const [open, setOpen] = useState<Kind>();
  const [importing, setImporting] = useState(false);
  const projects = useProjects();
  const projectsFolder = useProjectsFolder();
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: Kind; start?: "import" }>).detail;
      if (detail.start === "import") return setImporting(true);
      setOpen(detail.kind ?? rememberedKind());
    };
    // Leaving for another page (Settings from the model picker, say) closes it; what was typed stays.
    const close = () => setOpen(undefined);
    addEventListener(OPEN_EVENT, show);
    addEventListener("popstate", close);
    return () => {
      removeEventListener(OPEN_EVENT, show);
      removeEventListener("popstate", close);
    };
  }, []);
  return (
    <>
      {open ? (
        <NewGameDialog
          kind={open}
          projects={projects}
          onKind={(kind) => {
            try {
              keepChoice(KIND_KEY, kind);
            } catch {
              // The choice still applies to this dialog.
            }
            setOpen(kind);
          }}
          onClose={() => setOpen(undefined)}
          onImport={() => {
            setOpen(undefined);
            setImporting(true);
          }}
        />
      ) : null}
      {importing && projects ? <NewProject suggested={suggestFolder(projects, projectsFolder)} onClose={() => setImporting(false)} /> : null}
    </>
  );
}

const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_PICTURES = 4;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

const dataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

function NewGameDialog({ kind, projects, onKind, onClose, onImport }: { kind: Kind; projects: Project[] | undefined; onKind: (kind: Kind) => void; onClose: () => void; onImport: () => void }) {
  const [text, setText] = useState(draft);
  const [pictures, setPictures] = useState<{ id: string; url: string }[]>([]);
  const [busy, setBusy] = useState<"send" | "blank">();
  const [error, setError] = useState<string>();
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const choice = useNewChatModel();
  const picture = KINDS.find((each) => each.kind === kind)?.picture;
  useEffect(() => {
    draft = text;
  }, [text]);
  useEffect(() => {
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [kind]);

  const fail = (cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
    setBusy(undefined);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    if (!message || busy || !projects || choice.none) return;
    setBusy("send");
    setError(undefined);
    try {
      const made = await makeProject(kind, projects);
      const client = projectClient(made.root);
      const chat = (await client.run("chat_start", { ...(choice.agent ? { agent: choice.agent } : {}), ...(choice.model ? { model: choice.model } : {}) })).data as ChatSummary;
      // Its reply comes through the event stream once the project is open; the first message names the folder.
      await client.call("chat_send", { text: message, chat: chat.id, ...(pictures.length ? { images: pictures.map((each) => each.url) } : {}), ...(choice.effort ? { effort: choice.effort } : {}) }, { wait: 0 });
      draft = "";
      onClose();
      navigate(made.path);
    } catch (cause) {
      fail(cause);
    }
  };

  const blank = async () => {
    if (busy || !projects) return;
    setBusy("blank");
    setError(undefined);
    try {
      await startProject(kind, projects);
      onClose();
    } catch (cause) {
      fail(cause);
    }
  };

  const idea = () => {
    const ideas = IDEAS[kind].map((key) => t(key)).filter((each) => each !== text.trim());
    const next = ideas[Math.floor(Math.random() * ideas.length)];
    if (!next) return;
    setText(next);
    requestAnimationFrame(() => field.current?.focus());
  };

  const add = async (files: File[]) => {
    const fitting = files.filter((file) => PICTURE_TYPES.includes(file.type) && file.size <= MAX_PICTURE_BYTES);
    const urls = await Promise.all(fitting.slice(0, MAX_PICTURES - pictures.length).map(dataUrl));
    setPictures((list) => [...list, ...urls.map((url) => ({ id: crypto.randomUUID(), url }))]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (sendsMessage(event)) {
      event.preventDefault();
      void submit();
    }
  };

  // The box grows with what is written, up to a few lines.
  useLayoutEffect(() => {
    const box = field.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 200)}px`;
  }, [text]);

  return (
    <Dialog
      open
      size="lg"
      className="new-game-dialog"
      onClose={() => !busy && onClose()}
      title={kindName(kind)}
      description={kindHint(kind)}
      media={
        <span className="new-game-art" aria-hidden="true">
          {picture ? <img src={picture} alt="" draggable={false} /> : null}
        </span>
      }
      footer={
        <>
          <Button variant="ghost" size="sm" icon={busy === "blank" ? <Spinner size="sm" /> : <FilePlus size="sm" />} disabled={!!busy || !projects} onClick={() => void blank()}>
            {t("home.startBlank")}
          </Button>
          <Button variant="ghost" size="sm" icon={<FolderOpen size="sm" />} disabled={!!busy} onClick={onImport}>
            {t("home.importFolder")}
          </Button>
        </>
      }
    >
      <div className="new-game-types" role="radiogroup" aria-label={t("newGame.types")}>
        {KINDS.map((each) => (
          <button key={each.kind} type="button" role="radio" aria-checked={each.kind === kind} className="new-game-type" disabled={!!busy} onClick={() => onKind(each.kind)}>
            <span className="new-game-glyph">
              <each.icon size="sm" />
            </span>
            <span>{kindName(each.kind)}</span>
          </button>
        ))}
      </div>
      <form
        className="prompt-box prompt-box-home"
        onSubmit={(event) => void submit(event)}
        onPaste={(event) => {
          const files = [...event.clipboardData.files];
          if (!files.length) return;
          event.preventDefault();
          void add(files);
        }}
      >
        {choice.none ? (
          <div className="creator-connect-model" role="status">
            <span>{t("newGame.connectModel")}</span>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                onClose();
                navigate("/settings/agents");
              }}
            >
              {t("newGame.connectModelAction")}
            </Button>
          </div>
        ) : null}
        {pictures.length ? (
          <div className="composer-images" aria-label={t("chat.pictures")}>
            {pictures.map((each, number) => (
              <div key={each.id} className="composer-image">
                <img src={each.url} alt={t("chat.picture", { number: number + 1 })} />
                <button type="button" onClick={() => setPictures((list) => list.filter((other) => other.id !== each.id))} title={t("chat.removePicture")} aria-label={t("chat.removePicture")}>
                  <X size="xs" />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="prompt-box-input">
          <div className="prompt-box-editor">
            <textarea ref={field} rows={3} value={text} className="prompt-editor" placeholder={kindPlaceholder(kind)} aria-label={t("chat.message")} disabled={!!busy} onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown} />
          </div>
        </div>
        <div className="prompt-box-toolbar">
          <div className="prompt-box-leading">
            <button className="icon-button composer-attach-button" type="button" disabled={!!busy || pictures.length >= MAX_PICTURES} aria-label={t("chat.addPictures")} title={t("chat.addPictures")} onClick={() => picker.current?.click()}>
              <Plus size="md" />
            </button>
            <button className="icon-button composer-attach-button creator-idea-button" type="button" disabled={!!busy} aria-label={t("home.randomIdea")} title={t("home.randomIdea")} onClick={idea}>
              <Lightbulb size="md" />
            </button>
            <input
              ref={picker}
              className="visually-hidden"
              type="file"
              accept={PICTURE_TYPES.join(",")}
              multiple
              tabIndex={-1}
              aria-hidden="true"
              onChange={(event) => {
                void add([...(event.target.files ?? [])]);
                event.target.value = "";
              }}
            />
          </div>
          <div className="prompt-box-actions">
            <ModelPicker placement="below" models={choice.picker.models} failed={choice.picker.failed} value={choice.picker.value} effort={choice.effort} disabled={!!busy || choice.none} onOpen={choice.load} onPick={choice.pick} onEffort={choice.chooseEffort} />
            <button className="icon-button send-button" type="submit" disabled={!text.trim() || !!busy || !projects || choice.none} title={t("creator.create")} aria-label={t("creator.create")}>
              {busy === "send" ? <Spinner size="sm" /> : <ArrowUp size="sm" />}
            </button>
          </div>
        </div>
      </form>
      {error ? (
        <p className="home-notice" role="alert">
          {error}
        </p>
      ) : null}
    </Dialog>
  );
}
