// A tool call's line in the chat, worded as OhMyGame's timeline words its own (tool-presentation.ts, work-items.ts):
// "Edited game.js", "Generated an image", and for a run of them "Edited files, ran a command". The engine says what a
// call does (`ChatStep`); the words are the page's, in its language. Chats from before steps keep the engine's title.
import type { ChatItem, ChatStep } from "@omg/protocol";
import { t } from "../i18n.ts";
import {
  Box,
  Cpu,
  FileText,
  Film,
  Gamepad2,
  Globe2,
  ClipboardList,
  LayoutGrid,
  Music2,
  Pencil,
  Plug,
  Scissors,
  Search,
  Share2,
  Terminal,
  Toolbox,
  UsersGroupRounded,
  WandSparkles,
  type IconComponent,
} from "../icons.ts";

export type Tool = ChatItem & { kind: "tool" };

/** OhMyGame's own entries (and older names agents still use), with their texts under `steps.tools`. */
const ENTRIES: Record<string, { key: string; icon: IconComponent }> = {
  gen_image: { key: "generateImage", icon: WandSparkles },
  codex_image: { key: "generateImage", icon: WandSparkles },
  gen_video: { key: "generateVideo", icon: Film },
  gen_3d: { key: "generate3d", icon: Box },
  gen_audio: { key: "generateAudio", icon: Music2 },
  image_cutout: { key: "removeBackground", icon: Scissors },
  models: { key: "mediaModels", icon: Cpu },
  canvas_read: { key: "canvasRead", icon: LayoutGrid },
  canvas_board: { key: "canvasRead", icon: LayoutGrid },
  canvas_edit: { key: "canvasEdit", icon: LayoutGrid },
  canvas_import: { key: "canvasEdit", icon: LayoutGrid },
  canvas_gen: { key: "canvasMedia", icon: WandSparkles },
  plugin_add: { key: "installPlugin", icon: Plug },
  plugin_update: { key: "managePlugins", icon: Plug },
  plugin_remove: { key: "managePlugins", icon: Plug },
  plugin_list: { key: "managePlugins", icon: Plug },
  plugin_config: { key: "managePlugins", icon: Plug },
  sdk_setup: { key: "gameSdk", icon: Gamepad2 },
  multiplayer_setup: { key: "multiplayerSetup", icon: UsersGroupRounded },
  multiplayer_test: { key: "multiplayerTest", icon: UsersGroupRounded },
  project_assets: { key: "assetSearch", icon: Search },
  assets_search: { key: "assetSearch", icon: Search },
  play: { key: "playtest", icon: Gamepad2 },
  preview: { key: "preview", icon: Gamepad2 },
  status: { key: "status", icon: Cpu },
  doctor: { key: "status", icon: Cpu },
  jobs_list: { key: "waitJob", icon: Cpu },
  job_wait: { key: "waitJob", icon: Cpu },
  share: { key: "share", icon: Share2 },
};

/** `omg <words>` as the entry it runs: the CLI's commands are the entries' (`omg gen image` is gen_image). */
const COMMANDS: Record<string, string> = {
  "gen image": "gen_image",
  "gen video": "gen_video",
  "gen 3d": "gen_3d",
  "gen audio": "gen_audio",
  "codex image": "codex_image",
  "image cutout": "image_cutout",
  models: "models",
  "canvas read": "canvas_read",
  "canvas board": "canvas_board",
  "canvas edit": "canvas_edit",
  "canvas import": "canvas_import",
  "canvas gen": "canvas_gen",
  "plugin add": "plugin_add",
  "sdk setup": "sdk_setup",
  "multiplayer setup": "multiplayer_setup",
  "multiplayer test": "multiplayer_test",
  "project assets": "project_assets",
  play: "play",
  preview: "preview",
  status: "status",
  doctor: "doctor",
  jobs: "jobs_list",
  "share publish": "share",
};

/** The entry a lone `omg …` command runs; a command line doing more than that is a command. */
function omgEntry(command: string | undefined): string | undefined {
  if (!command || /[;&|<>`$]/.test(command)) return undefined;
  const words = command.trim().split(/\s+/);
  if (words[0] !== "omg") return undefined;
  return COMMANDS[`${words[1]} ${words[2]}`] ?? COMMANDS[words[1] ?? ""];
}

/** The entry a step stands for: an OhMyGame tool, or `omg` run in the shell. */
function entryOf(step: ChatStep): string | undefined {
  // MCP tools are named by their command's words (`share_publish` is `omg share publish`).
  if (step.action === "mcp" && step.server === "ohmygame" && step.name) {
    const entry = COMMANDS[step.name.replace(/_/g, " ")] ?? step.name;
    if (ENTRIES[entry]) return entry;
  }
  if (step.action === "command") {
    const entry = omgEntry(step.target);
    if (entry && ENTRIES[entry]) return entry;
  }
  return undefined;
}

/** snake_case or kebab-case as words: "list_boards" is "List boards". */
export const words = (name: string) => {
  const spaced = name.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced[0]!.toUpperCase() + spaced.slice(1) : name;
};

const targeted = (key: string, target: string | undefined) => (target ? t(`steps.target.${key}.with`, { target }) : t(`steps.target.${key}.without`));

/** One step's icon and line, running or done, as OhMyGame's toolPresentation and completedToolPresentation. */
export function stepLine(tool: Tool): { icon: IconComponent; label: string } {
  const step = tool.step;
  if (!step) return { icon: titleIcon(tool.title), label: tool.title };
  const done = tool.status !== "running";
  const entry = entryOf(step);
  if (entry) {
    const { key, icon } = ENTRIES[entry]!;
    return { icon, label: t(`steps.tools.${key}.${done ? "done" : "running"}`) };
  }
  const target = step.target;
  switch (step.action) {
    case "command":
      return { icon: Terminal, label: target ? t(done ? "steps.ran" : "steps.running", { command: target }) : t(done ? "steps.ranCommand" : "steps.runningCommand") };
    case "edit":
      return { icon: Pencil, label: targeted(done ? "edited" : "editing", target) };
    case "write":
      return { icon: done ? Pencil : FileText, label: targeted(done ? "edited" : "writing", target) };
    case "read":
      return { icon: FileText, label: targeted(done ? "read" : "reading", target) };
    case "list":
      return { icon: FileText, label: targeted(done ? "listed" : "listing", target) };
    case "search":
      return { icon: Search, label: targeted(done ? "searched" : "searching", target) };
    case "web_search":
      return { icon: Search, label: targeted(done ? "searchedWeb" : "searchingWeb", target) };
    case "web_fetch":
      return { icon: Globe2, label: t(`steps.tools.webFetch.${done ? "done" : "running"}`) };
    case "todo":
      return { icon: ClipboardList, label: t(`steps.tools.updatePlan.${done ? "done" : "running"}`) };
    case "helper":
      return { icon: Toolbox, label: targeted(done ? "helped" : "helping", target) };
    case "mcp": {
      const name = step.server === "ohmygame" ? words(step.name ?? "") : t("steps.serverTool", { server: step.server ?? "", tool: words(step.name ?? "") });
      return { icon: Plug, label: done ? t("steps.used", { tool: name }) : name };
    }
    default: {
      const name = words(step.name ?? "");
      return { icon: Toolbox, label: name ? (done ? t("steps.used", { tool: name }) : name) : t(done ? "steps.usedTool" : "steps.usingTool") };
    }
  }
}

/** The line a run of steps shows while one runs: OhMyGame names file work by its kind, the rest by the step. */
export function runningLine(tool: Tool): { icon: IconComponent; label: string } {
  const line = stepLine(tool);
  const action = tool.step && !entryOf(tool.step) ? tool.step.action : undefined;
  const group = action === "edit" || action === "write" ? "edit" : action === "read" ? "read" : action === "search" ? "search" : action === "list" ? "list" : action === "web_search" ? "web" : undefined;
  return group ? { icon: line.icon, label: t(`steps.group.${group}`) } : line;
}

/** What a finished run of steps did, as OhMyGame's toolGroupSummary: "Edited files, ran a command". */
export function stepsSummary(tools: Tool[]): string {
  if (tools.some((tool) => !tool.step)) return tools.length === 1 ? tools[0]!.title : `${t("chat.steps", { count: tools.length })} · ${tools.at(-1)!.title}`;
  const categories = new Map<string, Tool[]>();
  for (const tool of tools.filter((each) => each.status !== "failed")) {
    const category = categoryOf(tool.step!);
    categories.set(category, [...(categories.get(category) ?? []), tool]);
  }
  const order = (category: string) => ["edit", "read", "command"].indexOf(category) + 1 || 4;
  const phrases = [...categories].sort(([left], [right]) => order(left) - order(right)).map(([category, items]) => phrase(category, items));
  const failed = tools.filter((tool) => tool.status === "failed").length;
  if (failed) phrases.push(t(failed === 1 ? "steps.summary.actionFailed" : "steps.summary.actionsFailed"));
  if (!phrases.length) return t("steps.summary.usedTools");
  const summary = phrases.join(t("steps.summary.separator"));
  return summary[0]!.toUpperCase() + summary.slice(1);
}

function categoryOf(step: ChatStep): string {
  const entry = entryOf(step);
  if (entry) return `entry:${ENTRIES[entry]!.key}`;
  if (step.action === "edit" || step.action === "write") return "edit";
  if (step.action === "read" || step.action === "search" || step.action === "list") return "read";
  if (step.action === "command") return "command";
  if (step.action === "web_search") return "web";
  if (step.action === "web_fetch") return "entry:webFetch";
  if (step.action === "todo") return "entry:updatePlan";
  return `tool:${step.action === "mcp" ? (step.server === "ohmygame" ? "" : `${step.server}: `) : ""}${step.action === "helper" ? "helper" : words(step.name ?? "")}`;
}

function phrase(category: string, tools: Tool[]): string {
  const many = tools.length > 1;
  if (category === "edit") {
    const files = new Set(tools.map((tool) => tool.step?.target).filter(Boolean));
    return t((files.size || tools.length) === 1 ? "steps.summary.editedFile" : "steps.summary.editedFiles");
  }
  if (category === "read") return t(many ? "steps.summary.readFiles" : "steps.summary.readFile");
  if (category === "command") return t(many ? "steps.summary.ranCommands" : "steps.summary.ranCommand");
  if (category === "web") return t(many ? "steps.summary.searchedWebMultiple" : "steps.summary.searchedWeb");
  if (category.startsWith("entry:")) {
    const key = category.slice(6);
    return lowerFirst(many ? t(`steps.tools.${key}.doneMany`, { count: tools.length }) : t(`steps.tools.${key}.done`));
  }
  if (category === "tool:helper") return lowerFirst(stepLine(tools.at(-1)!).label);
  const name = category.slice(5);
  return name ? t("steps.summary.usedTool", { name }) : t("steps.summary.usedTools");
}

/** Joined mid-sentence, as the other phrases are; the summary capitalizes its first. Chinese has no case. */
const lowerFirst = (value: string) => (value ? value[0]!.toLowerCase() + value.slice(1) : value);

/** For chats from before steps: an icon from the verb the engine's title starts with. */
function titleIcon(title: string): IconComponent {
  const verb = title.split(" ", 1)[0]!.toLowerCase();
  if (verb === "ran") return Terminal;
  if (verb === "read" || verb === "listed") return FileText;
  if (verb === "edited" || verb === "wrote" || verb === "created") return Pencil;
  if (verb === "searched" || verb === "found") return Search;
  if (/^(generat|spend)/.test(verb)) return WandSparkles;
  return Toolbox;
}
