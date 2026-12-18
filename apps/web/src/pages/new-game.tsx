// The new project dialog, as OhMyGame's (new-game.tsx): every way to start a game opens it — Home's kind and plugin
// template cards and its +, the Projects page, the project rail's +, the command menu and ⌘N. The kind's picture heads
// it; under the kinds, the first message with its model, @ mentions, image drop/paste, and AI-backed random ideas.
// Sending makes the project (`omg new --auto-name`, which keeps a stable numbered folder and seeds ohmygame.json with
// "Untitled Project" for the agent to replace in place), starts a chat there with the message, and opens it. Start
// blank makes the project without a message; Choose project starts from a game's ZIP or folder. What was typed stays
// when the dialog closes.
import { type DragEvent, type FormEvent, type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EngineCallError } from "@omg/client";
import type { ChatSummary } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { handlePasteFiles } from "../clipboard.ts";
import { type DroppedEntry, useFileDrop } from "../file-drop.ts";
import { engine, onNewEvents, projectClient, type Project } from "../engine.ts";
import { language, t, type Words, wordsIn } from "../i18n.ts";
import { ArrowUp, FilePlus, FolderOpen, GalleryWide, Gamepad2, Globe2, Lightbulb, Plus, Spinner, X } from "../icons.ts";
import { isComposing } from "../keys.ts";
import { keepLocal, keptLocal } from "../kept.ts";
import { PluginTile } from "../plugin-tile.tsx";
import { readPermissionChoice, sendsMessage } from "../preferences.ts";
import { pathName } from "../paths.ts";
import { projectPath, refreshProjects, useProjectsState } from "../shell.tsx";
import { Button, Dialog } from "../ui/index.ts";
import { fetchMentions, type Mention } from "./chat.tsx";
import { ComposerMenu, PromptMentionMirror, mentionMenuRows } from "./chat-composer.tsx";
import { lastModel, ModelPicker, pickerFallback, pickerModels, useAgentModels, validSpeed, type PickerModel } from "./model-picker.tsx";
import { NewProject, readProjectsFolder, suggestFolder, useProjectsFolder } from "./projects.tsx";
import webGame from "../project-types/web-game.webp";
import general from "../project-types/general.webp";
import assetCanvas from "../project-types/asset-canvas.webp";
import godotArt from "../project-types/godot.webp";
import pluginArt from "../project-types/plugin.webp";
import { keepChoice } from "../choices.ts";

/** What a project starts as. The kind does its work when the project is made (`omg new --kind`): the project doesn't remember it. */
export type Kind = "web" | "general" | "assets" | "plugin" | "skill";
/** A template contributed by an installed plugin (`omg templates`). */
export interface PluginTemplate {
  name: string;
  plugin: string;
  title: Words;
  description: Words;
  icon?: string;
}
/** Built-in kind or an installed plugin's template name (`<plugin>/<template>`). */
export type StartChoice = { kind: Kind } | { template: string };

/** OhMyGame's names for them, which their words are kept under. */
const WORDS: Record<Kind, string> = { web: "web-game", general: "general", assets: "asset-canvas", plugin: "plugin", skill: "skill" };
/** The kinds a game starts as; plugins are made from Plugins › Mine. */
export const KINDS: { kind: Kind; picture: string; icon: typeof Globe2 }[] = [
  { kind: "web", picture: webGame, icon: Globe2 },
  { kind: "general", picture: general, icon: Gamepad2 },
  { kind: "assets", picture: assetCanvas, icon: GalleryWide },
];
export const templateArt = (plugin: string) => (plugin === "godot" ? godotArt : pluginArt);
export const kindName = (kind: Kind) => t(`projectType.${WORDS[kind]}`);
export const kindHint = (kind: Kind) => t(`projectTypeDescription.${WORDS[kind]}`);
/** What the chat's box asks for in a project just made of this kind. */
const kindPlaceholder = (kind: Kind) => t(`newGame.placeholder.${WORDS[kind]}`);
export const isKind = (value: string | null): value is Kind => value === "web" || value === "general" || value === "assets" || value === "plugin" || value === "skill";

const parseTemplates = (raw: unknown): PluginTemplate[] | undefined =>
  Array.isArray(raw) ? raw.filter((each): each is PluginTemplate => Boolean(each && typeof each === "object" && typeof (each as PluginTemplate).name === "string" && typeof (each as PluginTemplate).plugin === "string")) : undefined;

let loadingTemplates: Promise<PluginTemplate[]> | undefined;
let templatesSeq = 0;
let reloadTemplates = false;
let watchingTemplates = false;
const templateListeners = new Set<(list: PluginTemplate[]) => void>();

function loadPluginTemplates(force = false): Promise<PluginTemplate[]> {
  if (loadingTemplates && !force) return loadingTemplates;
  if (loadingTemplates && force) {
    reloadTemplates = true;
    return loadingTemplates;
  }
  const seq = ++templatesSeq;
  const run = engine
    .run("project_templates", {})
    .then((result) => {
      const list = ((result.data as { templates: (PluginTemplate & { plugin?: string })[] }).templates ?? []).filter((each): each is PluginTemplate => Boolean(each.plugin));
      if (seq === templatesSeq) {
        keepLocal("plugin-templates", list);
        for (const listener of templateListeners) listener(list);
      }
      return list;
    })
    .finally(() => {
      if (loadingTemplates === run) loadingTemplates = undefined;
      if (reloadTemplates) {
        reloadTemplates = false;
        void loadPluginTemplates(true).catch(() => {});
      }
    });
  loadingTemplates = run;
  return run;
}

/** Installed plugins' templates (`omg templates`), cached across reloads and refreshed when plugins change. */
export function usePluginTemplates(): PluginTemplate[] {
  const [templates, setTemplates] = useState<PluginTemplate[]>(() => keptLocal("plugin-templates", parseTemplates) ?? []);
  useEffect(() => {
    templateListeners.add(setTemplates);
    void loadPluginTemplates().catch(() => {});
    if (!watchingTemplates) {
      watchingTemplates = true;
      onNewEvents((event) => {
        if (event.type === "catalog.changed" || event.type === "plugin.changed") void loadPluginTemplates(true).catch(() => {});
      });
    }
    return () => {
      templateListeners.delete(setTemplates);
    };
  }, []);
  return templates;
}

const OPEN_EVENT = "ohmygame:new-game";
const KIND_KEY = "ohmygame:new-game-kind";

export interface NewGameRequest {
  kind?: Kind;
  template?: string;
  /** The card opened from, so the dialog grows out of it. */
  from?: Element | null;
  start?: "import";
}

interface OpenDetail {
  kind?: Kind;
  template?: string;
  from?: DOMRect;
  start?: "import";
}

/** Opens the dialog on `kind` or `template`, else the one used last; `start: "import"` goes straight to choosing a game. */
export function openNewGame(request: NewGameRequest = {}): void {
  const from = request.from?.getBoundingClientRect();
  dispatchEvent(new CustomEvent<OpenDetail>(OPEN_EVENT, { detail: { kind: request.kind, template: request.template, from, start: request.start } }));
}

function rememberedChoice(templates: PluginTemplate[]): StartChoice {
  try {
    const saved = localStorage.getItem(KIND_KEY);
    if (saved?.startsWith("template:")) {
      const name = saved.slice("template:".length);
      if (templates.some((each) => each.name === name)) return { template: name };
    }
    const kind = KINDS.find((each) => each.kind === saved)?.kind;
    return { kind: kind ?? "web" };
  } catch {
    return { kind: "web" };
  }
}

/** Ideas the bulb fills in when no model is available or AI generation fails, by kind or plugin family. */
const IDEAS: Record<Kind | "godot", string[]> = {
  web: ["home.ideas.web.dungeon", "home.ideas.web.merge", "home.ideas.web.racing"],
  general: ["home.ideas.general.platformer", "home.ideas.general.puzzle", "home.ideas.general.towerDefense", "home.ideas.general.cards"],
  assets: ["home.ideas.assets.knight", "home.ideas.assets.forest", "home.ideas.assets.effects"],
  godot: ["home.ideas.godot.thirdPerson", "home.ideas.godot.shooter", "home.ideas.godot.physics"],
  plugin: [],
  skill: [],
};

/** The message being written, kept while the dialog is closed, until it is sent. */
let draft = "";

interface AgentRow {
  name: string;
  title: string;
  installed: boolean;
  default: boolean;
  hidden: boolean;
  needs?: "signIn" | "key";
}

/** Every ready agent's models, as a new chat's picker lists them; asked once the picker opens. */
function useNewChatModel() {
  const [agents, setAgents] = useState<AgentRow[]>();
  const { models, load: loadLists } = useAgentModels(engine);
  const [chosen, setPicked] = useState<{ agent: string; model: string; effort?: string; speed?: string }>();
  useEffect(() => {
    void engine.run("agents", {}).then(
      (result) => setAgents((result.data as { agents: AgentRow[] }).agents),
      () => setAgents([]),
    );
  }, []);
  const ready = (agents ?? []).filter((each) => each.installed && !each.hidden && !each.needs);
  // The model chosen last, else the engine's default agent, as a new chat in a project starts.
  const last = chosen ? undefined : lastModel(ready.map(({ name }) => name), models);
  const picked = chosen ?? (last && { agent: last.agent, model: last.id, effort: last.effort, speed: last.speed });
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
    ? (loaded.find((each) => each.agent === picked.agent && each.id === picked.model) ?? pickerFallback(picked.agent, title, picked.model))
    : (loaded.find((each) => each.agent === agent && each.id === ownDefault) ?? (agent ? pickerFallback(agent, title) : undefined));
  return {
    /** Still checking which agents are ready. */
    loading: agents === undefined,
    /** No agent is ready: nothing can answer the message. */
    none: agents !== undefined && !ready.length,
    agent,
    model: picked?.model,
    effort: picked?.effort,
    speed: validSpeed(value, picked?.speed),
    picker: { models: loaded.length || !pending ? loaded : undefined, failed: !loaded.length && lists.length > 0 && lists.every(({ list }) => list === "failed"), value },
    load,
    pick: (option: PickerModel, level?: string, chosenSpeed?: string) =>
      setPicked({
        agent: option.agent,
        model: option.id,
        ...(level && level !== option.defaultEffort ? { effort: level } : {}),
        ...(chosenSpeed && chosenSpeed !== option.defaultSpeed ? { speed: chosenSpeed } : {}),
      }),
    chooseEffort: (level: string) => value && setPicked({ agent: value.agent, model: value.id || (ownDefault ?? ""), ...(level !== value.defaultEffort ? { effort: level } : {}), ...(picked?.speed ? { speed: picked.speed } : {}) }),
    chooseSpeed: (tier: string) =>
      value &&
      setPicked({
        agent: value.agent,
        model: value.id || (ownDefault ?? ""),
        ...(picked?.effort ? { effort: picked.effort } : {}),
        ...(tier !== "default" ? { speed: tier } : {}),
      }),
  };
}

/** Makes a project of `choice` (built-in kind or plugin template): plugin and skill studios live under `<home>`, games beside the others. */
async function makeProject(choice: StartChoice, projects: Project[]): Promise<{ root: string; path: string }> {
  const studio = "kind" in choice && (choice.kind === "plugin" || choice.kind === "skill");
  const input = {
    ...choice,
    autoName: true,
    ...(studio ? {} : { folder: suggestFolder(projects, await readProjectsFolder()) }),
  };
  const made = (await engine.run("project_new", input)).data as { root: string };
  await refreshProjects();
  const base = projectPath({ name: pathName(made.root) });
  return { root: made.root, path: `${base}?${new URLSearchParams(choice)}` };
}

/** Makes a new game project from a named template (e.g. a plugin's template) and opens it. */
export async function startFromTemplate(template: string, projects: Project[]): Promise<void> {
  const made = await makeProject({ template }, projects);
  navigate(made.path);
}

/**
 * Makes a project of `kind` with no message and opens it: Start blank, and Plugins › Mine's Create with AI. `query`:
 * what its new chat starts with (`try`: words in the box; `skill`: making a Skill).
 */
export async function startProject(kind: Kind, projects: Project[], query?: Record<string, string>): Promise<void> {
  const made = await makeProject({ kind }, projects);
  navigate(query ? `${made.path}&${new URLSearchParams(query)}` : made.path);
}

export function NewGameHost() {
  const [open, setOpen] = useState<{ choice?: StartChoice; from?: DOMRect }>();
  const [importing, setImporting] = useState(false);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<OpenDetail>).detail;
      if (detail.start === "import") return setImporting(true);
      const choice: StartChoice | undefined = detail.template ? { template: detail.template } : detail.kind ? { kind: detail.kind } : undefined;
      setOpen({ choice, from: detail.from });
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
  if (!open && !importing) return null;
  return (
    <NewGameHostActive
      open={open}
      importing={importing}
      onChoice={(next) => {
        try {
          keepChoice(KIND_KEY, "template" in next ? `template:${next.template}` : next.kind);
        } catch {
          // The choice still applies to this dialog.
        }
        setOpen((current) => current && { ...current, choice: next });
      }}
      onCloseOpen={() => setOpen(undefined)}
      onImport={() => {
        setOpen(undefined);
        setImporting(true);
      }}
      onCloseImport={() => setImporting(false)}
    />
  );
}

function NewGameHostActive({
  open,
  importing,
  onChoice,
  onCloseOpen,
  onImport,
  onCloseImport,
}: {
  open?: { choice?: StartChoice; from?: DOMRect };
  importing: boolean;
  onChoice: (next: StartChoice) => void;
  onCloseOpen: () => void;
  onImport: () => void;
  onCloseImport: () => void;
}) {
  const { projects, error: projectsError, retry: retryProjects } = useProjectsState();
  const projectsFolder = useProjectsFolder();
  const pluginTemplates = usePluginTemplates();
  return (
    <>
      {open ? (
        <NewGameDialog
          choice={open.choice ?? rememberedChoice(pluginTemplates)}
          from={open.from}
          pluginTemplates={pluginTemplates}
          projects={projects}
          projectsError={projectsError}
          onRetryProjects={retryProjects}
          onChoice={onChoice}
          onClose={onCloseOpen}
          onImport={onImport}
        />
      ) : null}
      {importing && projects && projectsFolder ? <NewProject projects={projects} suggested={suggestFolder(projects, projectsFolder)} onClose={onCloseImport} /> : null}
    </>
  );
}

const PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const MAX_PICTURES = 4;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
/** Base64 expands by ~4/3; keep total raw image bytes within 6 MiB so the JSON call stays under the engine's 10 MiB body cap. */
const MAX_TOTAL_PICTURE_BYTES = 6 * 1024 * 1024;

const dataUrl = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** The dialog grows out of the card it was opened from; with reduced motion it only fades in. */
function useGrowFrom(from?: DOMRect): void {
  useLayoutEffect(() => {
    const panel = document.querySelector<HTMLElement>(".new-game-dialog");
    if (!panel || !from || typeof panel.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const to = panel.getBoundingClientRect();
    if (!to.width || !to.height) return;
    const dx = from.left + from.width / 2 - (to.left + to.width / 2);
    const dy = from.top + from.height / 2 - (to.top + to.height / 2);
    panel.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`, opacity: 0.4 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
  }, []);
}

function choiceKey(choice: StartChoice): string {
  return "template" in choice ? `template:${choice.template}` : `kind:${choice.kind}`;
}

function NewGameDialog({
  choice: startChoice,
  from,
  pluginTemplates,
  projects,
  projectsError,
  onRetryProjects,
  onChoice,
  onClose,
  onImport,
}: {
  choice: StartChoice;
  from?: DOMRect;
  pluginTemplates: PluginTemplate[];
  projects: Project[] | undefined;
  projectsError?: string;
  onRetryProjects: () => void;
  onChoice: (choice: StartChoice) => void;
  onClose: () => void;
  onImport: () => void;
}) {
  useGrowFrom(from);
  const [text, setText] = useState(draft);
  const [caret, setCaret] = useState(draft.length);
  const [pictures, setPictures] = useState<{ id: string; url: string; bytes: number }[]>([]);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const [busy, setBusy] = useState<"send" | "blank">();
  const [ideaLoading, setIdeaLoading] = useState(false);
  const ideaRequest = useRef(0);
  const [error, setError] = useState<string>();
  const field = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const model = useNewChatModel();

  const template = "template" in startChoice ? pluginTemplates.find((each) => each.name === startChoice.template) : undefined;
  const kind = "kind" in startChoice ? startChoice.kind : "web";
  const effective: StartChoice = template ? startChoice : { kind };
  const title = template ? wordsIn(template.title) : kindName(kind);
  const description = template ? wordsIn(template.description) : kindHint(kind);
  const godot = template?.plugin === "godot";
  const placeholder = template ? t(godot ? "newGame.placeholder.godot-game" : "home.placeholder") : kindPlaceholder(kind);
  const picture = template ? templateArt(template.plugin) : KINDS.find((each) => each.kind === kind)?.picture;

  // `@` mentions for installed plugins with commands and enabled Skills, loaded when first typed.
  const [mentions, setMentions] = useState<Mention[] | "loading" | "failed">();
  const [mentionClosedFor, setMentionClosedFor] = useState<string>();
  const [mentionSelected, setMentionSelected] = useState(0);
  const loadMentions = useCallback(() => {
    if (mentions) return;
    setMentions("loading");
    fetchMentions(engine).then(setMentions, () => setMentions("failed"));
  }, [mentions]);
  const at = /(?:^|\s)@([\w-]*)$/.exec(text.slice(0, caret));
  const mentionQuery = (at?.[1] ?? "").toLowerCase();
  const hasAt = text.includes("@");
  useEffect(() => {
    if (hasAt) loadMentions();
  }, [hasAt, loadMentions]);
  useEffect(() => setMentionSelected(0), [mentionQuery, Boolean(at)]);
  const pickMention = (name: string) => {
    if (!at) return;
    const fromIndex = caret - at[1]!.length - 1;
    const written = `@${name} `;
    const next = `${text.slice(0, fromIndex)}${written}${text.slice(caret)}`;
    const nextCaret = fromIndex + written.length;
    setText(next);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(nextCaret, nextCaret);
    });
  };
  const mentionRows = at ? mentionMenuRows(Array.isArray(mentions) ? mentions : [], mentionQuery, pickMention) : [];
  const mentionOpen = Boolean(at) && mentionClosedFor !== text;
  const mentionIndex = Math.min(mentionSelected, Math.max(0, mentionRows.length - 1));

  useEffect(() => {
    draft = text;
  }, [text]);
  const key = choiceKey(effective);
  useEffect(() => {
    ideaRequest.current += 1;
    setIdeaLoading(false);
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [key]);

  const fail = (cause: unknown) => {
    setError(cause instanceof Error ? cause.message : String(cause));
    setBusy(undefined);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const message = text.trim();
    if (!message || busy || !projects || model.loading || model.none) return;
    setBusy("send");
    setError(undefined);
    let made: { root: string; path: string } | undefined;
    try {
      made = await makeProject(effective, projects);
      const client = projectClient(made.root);
      const mode = readPermissionChoice();
      const chat = (await client.run("chat_start", { ...(model.agent ? { agent: model.agent } : {}), ...(model.model ? { model: model.model } : {}), ...(mode ? { mode } : {}) })).data as ChatSummary;
      // Its reply comes through the event stream once the project is open; the first message names the folder.
      const response = await client.call("chat_send", { text: message, chat: chat.id, ...(pictures.length ? { images: pictures.map((each) => each.url) } : {}), ...(model.effort ? { effort: model.effort } : {}), ...(model.speed ? { speed: model.speed } : {}) }, { wait: 0 });
      if (!response.ok) {
        if ("error" in response) throw new EngineCallError(response.error);
        throw new Error("Could not send the message.");
      }
      draft = "";
      onClose();
      navigate(made.path);
    } catch (cause) {
      if (made) {
        await engine.run("project_forget", { folder: made.root }).catch(() => {});
        await refreshProjects().catch(() => {});
      }
      fail(cause);
    }
  };

  const blank = async () => {
    if (busy || !projects) return;
    setBusy("blank");
    setError(undefined);
    try {
      const made = await makeProject(effective, projects);
      onClose();
      navigate(made.path);
    } catch (cause) {
      fail(cause);
    }
  };

  const presetIdea = (current: string) => {
    const bucket = godot ? "godot" : template ? "general" : kind;
    const ideas = IDEAS[bucket].map((k) => t(k)).filter((each) => each !== current.trim());
    return ideas[Math.floor(Math.random() * ideas.length)] ?? t(IDEAS.general[0]!);
  };

  /** Asks the user's agent for a fresh game idea matching this kind/template; falls back to preset ideas offline. */
  const idea = async () => {
    if (busy || ideaLoading) return;
    const request = ++ideaRequest.current;
    const current = text;
    setError(undefined);
    let next: string | undefined;
    if (!model.none && model.agent) {
      setIdeaLoading(true);
      const lang = language() === "zh-CN" ? "Simplified Chinese" : "English";
      const prompt = [
        `Give one concrete, fun, single-sentence starting prompt for a ${title} (${description}) project in ${lang}.`,
        "Write it as a direct instruction to an AI game creator (15 to 35 words). Plain text only, no quotes, no bullet points, no preamble.",
        ...(current.trim() ? [`Do not repeat or closely resemble: ${current.trim()}`] : []),
      ].join(" ");
      try {
        const result = (await engine.run("ai_answer", { prompt, agent: model.agent })).data as { answer?: string };
        const cleaned = result.answer?.trim().replace(/^["'“「]+|["'”」]+$/g, "").split("\n")[0]?.trim();
        if (cleaned) next = cleaned;
      } catch {
        // Preset ideas stand in when offline or when no model answers.
      }
      if (request !== ideaRequest.current) return;
      setIdeaLoading(false);
      // The user typed something else while waiting: leave their words alone.
      if (draft !== current) return;
    }
    const chosen = next ?? presetIdea(current);
    setText(chosen);
    setCaret(chosen.length);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(chosen.length, chosen.length);
    });
  };

  const add = async (files: File[]) => {
    const fitting = files.filter((file) => PICTURE_TYPES.includes(file.type) && file.size <= MAX_PICTURE_BYTES);
    let total = pictures.reduce((sum, each) => sum + each.bytes, 0);
    const chosen: File[] = [];
    for (const file of fitting) {
      if (pictures.length + chosen.length >= MAX_PICTURES) break;
      if (total + file.size > MAX_TOTAL_PICTURE_BYTES) {
        setError(t("newGame.picturesTooLarge"));
        continue;
      }
      total += file.size;
      chosen.push(file);
    }
    const added = await Promise.all(chosen.map(async (file) => ({ id: crypto.randomUUID(), url: await dataUrl(file), bytes: file.size })));
    if (added.length) setPictures((list) => [...list, ...added]);
  };

  const addNative = (entries: DroppedEntry[]) => {
    let total = pictures.reduce((sum, each) => sum + each.bytes, 0);
    const added: { id: string; url: string; bytes: number }[] = [];
    for (const entry of entries) {
      if (entry.dir || !entry.preview) continue;
      if (pictures.length + added.length >= MAX_PICTURES) break;
      if (total + entry.size > MAX_TOTAL_PICTURE_BYTES) {
        setError(t("newGame.picturesTooLarge"));
        continue;
      }
      total += entry.size;
      added.push({ id: crypto.randomUUID(), url: entry.preview, bytes: entry.size });
    }
    if (added.length) setPictures((list) => [...list, ...added]);
  };
  useFileDrop(formRef, {
    disabled: Boolean(busy),
    onHover: setDropping,
    onDrop: addNative,
  });

  const onDrop = (event: DragEvent) => {
    dragDepth.current = 0;
    setDropping(false);
    if (busy || !event.dataTransfer.files.length) return;
    event.preventDefault();
    void add([...event.dataTransfer.files]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && !isComposing(event)) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (mentionRows.length) setMentionSelected((mentionIndex + (event.key === "ArrowDown" ? 1 : -1) + mentionRows.length) % mentionRows.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMentionClosedFor(text);
        return;
      }
      if (((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") && mentionRows[mentionIndex]) {
        event.preventDefault();
        mentionRows[mentionIndex].pick();
        return;
      }
    }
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
      title={title}
      description={description}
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
          <button key={each.kind} type="button" role="radio" aria-checked={"kind" in effective && effective.kind === each.kind} className="new-game-type" disabled={!!busy} onClick={() => onChoice({ kind: each.kind })}>
            <span className="new-game-glyph">
              <each.icon size="sm" />
            </span>
            <span>{kindName(each.kind)}</span>
          </button>
        ))}
        {pluginTemplates.map((each) => (
          <button key={each.name} type="button" role="radio" aria-checked={template?.name === each.name} className="new-game-type" disabled={!!busy} onClick={() => onChoice({ template: each.name })}>
            <span className="new-game-glyph">
              <PluginTile size="xs" slug={each.plugin} name={wordsIn(each.title)} icon={each.icon} />
            </span>
            <span>{wordsIn(each.title)}</span>
          </button>
        ))}
      </div>
      <form
        ref={formRef}
        className={`prompt-box prompt-box-home${dropping ? " prompt-box-drop-active" : ""}`}
        onSubmit={(event) => void submit(event)}
        onPaste={(event) => {
          handlePasteFiles(event, (files) => void add(files), setError);
        }}
        onDragEnter={(event) => {
          if (busy || ![...event.dataTransfer.types].includes("Files")) return;
          event.preventDefault();
          dragDepth.current += 1;
          setDropping(true);
        }}
        onDragOver={(event) => {
          if (busy || ![...event.dataTransfer.types].includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDropping(false);
        }}
        onDrop={onDrop}
      >
        {mentionOpen ? <ComposerMenu rows={mentionRows} loading={mentions === "loading"} selected={mentionIndex} onHover={setMentionSelected} anchor={formRef} placement="bottom" /> : null}
        {model.none ? (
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
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="prompt-box-input">
          <div className="prompt-box-editor">
            <PromptMentionMirror text={text} mentions={mentions} textarea={field} />
            <textarea
              ref={field}
              rows={3}
              value={text}
              className="prompt-editor"
              placeholder={placeholder}
              aria-label={t("chat.message")}
              disabled={!!busy}
              onChange={(event) => {
                setText(event.target.value);
                setCaret(event.target.selectionStart ?? event.target.value.length);
              }}
              onSelect={(event) => setCaret(event.currentTarget.selectionStart ?? text.length)}
              onKeyDown={onKeyDown}
            />
          </div>
        </div>
        <div className="prompt-box-toolbar">
          <div className="prompt-box-leading">
            <button className="icon-button composer-attach-button" type="button" disabled={!!busy || pictures.length >= MAX_PICTURES} aria-label={t("chat.addPictures")} title={t("chat.addPictures")} onClick={() => picker.current?.click()}>
              <Plus size="md" />
            </button>
            <button className="icon-button composer-attach-button creator-idea-button" type="button" disabled={!!busy || ideaLoading} aria-busy={ideaLoading || undefined} aria-label={t("home.randomIdea")} title={t("home.randomIdea")} onClick={() => void idea()}>
              {ideaLoading ? <Spinner size="md" /> : <Lightbulb size="md" />}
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
            <ModelPicker placement="below" models={model.picker.models} failed={model.picker.failed} value={model.picker.value} effort={model.effort} speed={model.speed} disabled={!!busy || model.none} onOpen={model.load} onPick={model.pick} onEffort={model.chooseEffort} onSpeed={model.chooseSpeed} />
            <button className="icon-button send-button" type="submit" disabled={!text.trim() || !!busy || !projects || model.loading || model.none} title={t("creator.create")} aria-label={t("creator.create")}>
              {busy === "send" ? <Spinner size="sm" /> : <ArrowUp size="sm" />}
            </button>
          </div>
        </div>
      </form>
      {error || (!projects && projectsError) ? (
        <p className="home-notice" role="alert">
          {error ?? projectsError}
          {!projects && projectsError ? (
            <>
              {" "}
              <Button size="sm" variant="ghost" onClick={onRetryProjects}>
                {t("common.retry")}
              </Button>
            </>
          ) : null}
        </p>
      ) : null}
    </Dialog>
  );
}
