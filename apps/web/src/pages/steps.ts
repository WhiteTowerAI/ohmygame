// A tool call's line in the chat, worded as OhMyGame's timeline words its own (tool-presentation.ts, work-items.ts):
// "Edited game.js", "Generated an image", and for a run of them "Edited files, ran a command". The engine says what a
// call does (`ChatStep`); the words are the page's, in its language. Chats from before steps keep the engine's title.
import type { ChatItem, ChatStep } from "@omg/protocol";
import { t } from "../i18n.ts";
import { formatTargetPath } from "../paths.ts";
import { titleIcon } from "./step-icons.ts";
import {
  Archive,
  Bolt,
  Bot,
  Box,
  Code2,
  Compass,
  Cpu,
  FileText,
  Film,
  Gamepad2,
  Globe2,
  Image,
  ClipboardList,
  LayoutGrid,
  Lightbulb,
  Music2,
  Pencil,
  Plug,
  Rocket,
  Search,
  Share2,
  ShieldCheck,
  Terminal,
  UsersGroupRounded,
  WandSparkles,
  type IconComponent,
} from "../icons.ts";

export type Tool = ChatItem & { kind: "tool" };

/** OhMyGame's own entries (and older names agents still use), with their texts under `steps.tools`. */
const ENTRIES: Record<string, { key: string; icon: IconComponent }> = {
  gen_image: { key: "generateImage", icon: WandSparkles },
  codex_image: { key: "generateImage", icon: WandSparkles },
  antigravity_image: { key: "generateImage", icon: WandSparkles },
  context_compaction: { key: "compactContext", icon: Archive },
  gen_video: { key: "generateVideo", icon: Film },
  gen_3d: { key: "generate3d", icon: Box },
  gen_audio: { key: "generateAudio", icon: Music2 },
  models: { key: "mediaModels", icon: Cpu },
  canvas_read: { key: "canvasRead", icon: LayoutGrid },
  canvas_board: { key: "canvasRead", icon: LayoutGrid },
  canvas_boards: { key: "canvasEdit", icon: LayoutGrid },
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
  chat_delegate: { key: "delegateWorker", icon: UsersGroupRounded },
  chat_delegates: { key: "listDelegates", icon: UsersGroupRounded },
  browser_open: { key: "browserOpen", icon: Globe2 },
  browser_look: { key: "browserLook", icon: Globe2 },
  browser_act: { key: "browserAct", icon: Globe2 },
  share: { key: "share", icon: Share2 },
};

/** `omg <words>` as the entry it runs: the CLI's commands are the entries' (`omg gen image` is gen_image). */
const COMMANDS: Record<string, string> = {
  "gen image": "gen_image",
  "gen video": "gen_video",
  "gen 3d": "gen_3d",
  "gen audio": "gen_audio",
  "codex image": "codex_image",
  "antigravity image": "antigravity_image",
  models: "models",
  "canvas read": "canvas_read",
  "canvas board": "canvas_board",
  "canvas boards": "canvas_boards",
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
  "chat delegate": "chat_delegate",
  "chat delegates": "chat_delegates",
  "browser open": "browser_open",
  "browser look": "browser_look",
  "browser act": "browser_act",
  "share publish": "share",
};

/** The entry a lone `omg …` command runs; a command line doing more than that is a command. */
function omgEntry(command: string | undefined): string | undefined {
  if (!command || /[;&|<>`$]/.test(command)) return undefined;
  const words = command.trim().split(/\s+/);
  if (words[0] !== "omg") return undefined;
  return COMMANDS[`${words[1]} ${words[2]}`] ?? COMMANDS[words[1] ?? ""];
}

export interface StepParts {
  before: string;
  name: string;
  dir?: string;
  after: string;
}

export interface StepDisplay {
  icon: IconComponent;
  label: string;
  parts?: StepParts;
}

const OTHER_ENTRIES = new Set(["codex_image", "antigravity_image", "context_compaction"]);
const GENERIC_TOOL_TITLE = /^(?:used a tool|using a tool)$/i;

/** Returns a meaningful engine-supplied title or target when an `other` step has no structured name. */
function fallbackTitle(tool: Tool): string | undefined {
  const trimmed = tool.title?.trim();
  if (trimmed && !GENERIC_TOOL_TITLE.test(trimmed)) return trimmed;
  const target = tool.step?.target?.trim();
  return target || undefined;
}

/** Formats an MCP step's display label without trailing separators when `name` is empty. */
function mcpDisplayName(step: ChatStep, localized: boolean): string {
  const toolName = words(step.name ?? "");
  if (!step.server || step.server === "ohmygame") return toolName;
  if (!toolName) return step.server;
  return localized ? t("steps.serverTool", { server: step.server, tool: toolName }) : `${step.server}: ${toolName}`;
}

/** The entry a step stands for: an OhMyGame tool, or `omg` run in the shell. */
function entryOf(step: ChatStep): string | undefined {
  // MCP tools are named by their command's words (`share_publish` is `omg share publish`).
  if (step.action === "mcp" && (!step.server || step.server === "ohmygame") && step.name) {
    const entry = COMMANDS[step.name.replace(/_/g, " ")] ?? step.name;
    if (ENTRIES[entry]) return entry;
  }
  if (step.action === "other" && step.name && OTHER_ENTRIES.has(step.name)) return step.name;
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

function targetedPath(key: string, target: string | undefined): { label: string; parts?: StepParts } {
  if (!target) return { label: t(`steps.target.${key}.without`) };
  const formatted = formatTargetPath(target);
  const [before = "", after = ""] = t(`steps.target.${key}.with`, { target: "\u0000" }).split("\u0000");
  return {
    label: t(`steps.target.${key}.with`, { target }),
    parts: { before: before.trimEnd(), name: formatted.name, ...(formatted.dir ? { dir: formatted.dir } : {}), after: after.trimStart() },
  };
}

/** True when a step only represents an async helper launch (e.g. ACP `invoke_subagent`) rather than tracked execution. */
export function isLaunchHelperStep(step?: ChatStep): boolean {
  if (!step || step.action !== "helper") return false;
  return step.helper ? step.helper.mode === "launch" : step.name === "start";
}

/** True when a helper step only represents an async launch (e.g. ACP `invoke_subagent`) rather than tracked execution. */
export function isLaunchHelper(tool: Tool): boolean {
  return isLaunchHelperStep(tool.step);
}

function matchHelperIcon(hint: string): IconComponent | undefined {
  if (!hint) return undefined;
  const lower = hint.toLowerCase();
  if (/(?:explore|research|search|inspect|discover|survey|find|调研|探索|搜索|检索)/.test(lower)) return Compass;
  if (/(?:review|audit|critic|security|verify|check|qa\b|test|审查|评审|检查|测试|验证)/.test(lower)) return ShieldCheck;
  if (/(?:art|ui\b|ux\b|design|visual|sprite|asset|style|shader|canvas|icon|美术|视觉|界面|设计|贴图|画布)/.test(lower)) return Image;
  if (/(?:audio|sound|music|sfx|voice|音频|音效|音乐|配音)/.test(lower)) return Music2;
  if (/(?:game|level|playtest|physics|gameplay|combat|游戏|关卡|试玩|玩法|物理)/.test(lower)) return Gamepad2;
  if (/(?:code|engineer|build|fix|refactor|debug|engine|protocol|arch|backend|frontend|api\b|代码|架构|引擎|协议|开发|修复)/.test(lower)) return Code2;
  if (/(?:plan|doc|guide|spec|strategy|write|文档|策划|方案|规划)/.test(lower)) return Lightbulb;
  return undefined;
}

/** Pure monochrome icon for one helper based on its role/assignment (`Rocket` for launch-only, `Bot` fallback). */
export function helperIcon(step?: ChatStep): IconComponent {
  if (!step || step.action !== "helper") return Bot;
  if (isLaunchHelperStep(step)) return Rocket;
  return matchHelperIcon(step.helper?.role ?? "") ?? matchHelperIcon(step.target ?? "") ?? Bot;
}

/** Concise localized live activity line for a running helper, when reported by the driver. */
export function helperActivityLabel(tool: Tool): string | undefined {
  const progress = tool.helperProgress;
  if (!progress) return undefined;
  if (progress.state === "waiting") {
    return progress.activityTitle ? t("steps.helperState.waitingDetail", { detail: progress.activityTitle }) : t("steps.helperState.waiting");
  }
  if (progress.activity) {
    return stepLine({ id: tool.id, at: tool.at, kind: "tool", title: progress.activityTitle ?? "", status: "running", step: progress.activity }).label;
  }
  if (progress.activityTitle) return progress.activityTitle;
  if (progress.state === "starting") return t("steps.helperState.starting");
  return undefined;
}

/** One step's icon and line, running or done, as OhMyGame's toolPresentation and completedToolPresentation. */
export function stepLine(tool: Tool): StepDisplay {
  const step = tool.step;
  if (!step) return { icon: titleIcon(tool.title), label: tool.title };
  const done = tool.status !== "running";
  const entry = tool.generation?.entry ?? entryOf(step);
  if (entry && ENTRIES[entry]) {
    const { key, icon } = ENTRIES[entry]!;
    if (tool.status === "failed" && (entry.startsWith("gen_") || entry === "canvas_gen" || entry === "codex_image" || entry === "antigravity_image")) {
      const error = tool.generation?.error;
      const status = error?.provider?.httpStatus;
      const label = error?.code === "cancelled" ? t("steps.generationCancelled") : t(`steps.tools.${key}.failed`);
      return { icon, label: status ? `${label} · HTTP ${status}` : label };
    }
    if (tool.status === "failed" && entry === "context_compaction") {
      return { icon, label: t("steps.tools.compactContext.failed") };
    }
    return { icon, label: t(`steps.tools.${key}.${done ? "done" : "running"}`) };
  }
  const target = step.target;
  switch (step.action) {
    case "command":
      return { icon: Terminal, label: target ? t(done ? "steps.ran" : "steps.running", { command: target }) : t(done ? "steps.ranCommand" : "steps.runningCommand") };
    case "edit":
      return { icon: Pencil, ...targetedPath(done ? "edited" : "editing", target) };
    case "write":
      return { icon: done ? Pencil : FileText, ...targetedPath(done ? "edited" : "writing", target) };
    case "read":
      return { icon: FileText, ...targetedPath(done ? "read" : "reading", target) };
    case "list":
      return { icon: FileText, ...targetedPath(done ? "listed" : "listing", target) };
    case "search":
      return { icon: Search, label: targeted(done ? "searched" : "searching", target) };
    case "web_search":
      return { icon: Search, label: targeted(done ? "searchedWeb" : "searchingWeb", target) };
    case "web_fetch":
      return { icon: Globe2, label: t(`steps.tools.webFetch.${done ? "done" : "running"}`) };
    case "todo":
      return { icon: ClipboardList, label: t(`steps.tools.updatePlan.${done ? "done" : "running"}`) };
    case "helper": {
      const launchOnly = isLaunchHelper(tool);
      const outcome = step.helper?.outcome;
      const key =
        tool.status === "failed"
          ? outcome === "interrupted"
            ? "helperStopped"
            : "helperFailed"
          : done
            ? outcome === "unknown"
              ? "helperBackground"
              : launchOnly
                ? "startedHelper"
                : "helped"
            : launchOnly
              ? "startingHelper"
              : "helping";
      return { icon: helperIcon(step), label: targeted(key, target) };
    }
    case "mcp": {
      const name = mcpDisplayName(step, true);
      return { icon: Plug, label: name ? (done ? t("steps.used", { tool: name }) : name) : t(done ? "steps.usedTool" : "steps.usingTool") };
    }
    default: {
      const name = words(step.name ?? "");
      if (name) return { icon: Bolt, label: done ? t("steps.used", { tool: name }) : name };
      const title = fallbackTitle(tool);
      return { icon: title ? titleIcon(title) : Bolt, label: title ?? t(done ? "steps.usedTool" : "steps.usingTool") };
    }
  }
}

/** Running summary for one group: a lone running step keeps its own line, while concurrent steps report their count. */
export function runningStepsSummary(steps: Tool[]): StepDisplay | undefined {
  const running = steps.filter((step) => step.status === "running");
  if (!running.length) return undefined;
  if (running.length === 1) return stepLine(running[0]!);
  if (running.every((step) => step.step?.action === "helper")) {
    const allStart = running.every(isLaunchHelper);
    return { icon: allStart ? Rocket : UsersGroupRounded, label: t(allStart ? "steps.helpersStarting" : "steps.helpersRunning", { count: running.length }) };
  }
  return { icon: Bolt, label: t("steps.runningMany", { count: running.length }) };
}

/** Merges consecutive completed file steps on the same target so repeated edits to one file stay compact. */
export function coalesceSteps(steps: Tool[]): { step: Tool; count: number }[] {
  const out: { step: Tool; count: number }[] = [];
  for (const step of steps) {
    const prev = out.at(-1);
    const kind = step.step?.action;
    const prevKind = prev?.step.step?.action;
    const mergeFile =
      (kind === "edit" || kind === "write" || kind === "read") &&
      (prevKind === kind || ((prevKind === "edit" || prevKind === "write") && (kind === "edit" || kind === "write"))) &&
      Boolean(step.step?.target) &&
      step.step?.target === prev?.step.step?.target &&
      !step.detail &&
      !prev?.step.detail;
    const mergeable = prev && step.status === "done" && prev.step.status === "done" && mergeFile;
    if (mergeable) {
      const files = [...new Set([...(prev.step.files ?? []), ...(step.files ?? [])])];
      prev.step = { ...step, ...(files.length ? { files } : {}) };
      prev.count++;
    } else {
      out.push({ step, count: 1 });
    }
  }
  return out;
}

/** What a finished run of steps did, as OhMyGame's toolGroupSummary: "Edited 3 files, ran a command". */
export function stepsSummary(tools: Tool[]): string {
  if (tools.some((tool) => !tool.step)) return tools.length === 1 ? tools[0]!.title : `${t("chat.steps", { count: tools.length })} · ${tools.at(-1)!.title}`;
  const categories = new Map<string, Tool[]>();
  for (const tool of tools.filter((each) => each.status !== "failed")) {
    const entry = tool.generation && ENTRIES[tool.generation.entry];
    const category = entry ? `entry:${entry.key}` : categoryOf(tool);
    categories.set(category, [...(categories.get(category) ?? []), tool]);
  }
  const order = (category: string) => ["edit", "read", "command"].indexOf(category) + 1 || 4;
  const phrases = [...categories].sort(([left], [right]) => order(left) - order(right)).map(([category, items]) => phrase(category, items));
  const failed = tools.filter((tool) => tool.status === "failed").length;
  if (failed) phrases.push(t(failed === 1 ? "steps.summary.actionFailed" : "steps.summary.actionsFailed", { count: failed }));
  if (!phrases.length) return t("steps.summary.usedTools");
  const summary = phrases.join(t("steps.summary.separator"));
  return summary[0]!.toUpperCase() + summary.slice(1);
}

function categoryOf(tool: Tool): string {
  const step = tool.step!;
  const entry = entryOf(step);
  if (entry) return `entry:${ENTRIES[entry]!.key}`;
  if (step.action === "edit" || step.action === "write") return "edit";
  if (step.action === "read" || step.action === "search" || step.action === "list") return "read";
  if (step.action === "command") return "command";
  if (step.action === "web_search") return "web";
  if (step.action === "web_fetch") return "entry:webFetch";
  if (step.action === "todo") return "entry:updatePlan";
  if (step.action === "helper") {
    if (step.helper?.outcome === "unknown") return "tool:helper_background";
    return isLaunchHelperStep(step) ? "tool:helper_started" : "tool:helper";
  }
  if (step.action === "mcp") return `tool:${mcpDisplayName(step, false)}`;
  const name = words(step.name ?? "");
  if (name) return `tool:${name}`;
  const title = fallbackTitle(tool);
  return title ? `title:${title}` : "tool:";
}

function phrase(category: string, tools: Tool[]): string {
  if (category === "edit") {
    const count = new Set(tools.map((tool) => tool.step?.target).filter(Boolean)).size || tools.length;
    return t(count === 1 ? "steps.summary.editedFile" : "steps.summary.editedFiles", { count });
  }
  if (category === "read") {
    const targets = new Set(tools.map((tool) => tool.step?.target).filter(Boolean));
    const count = targets.size || tools.length;
    return t(count === 1 ? "steps.summary.readFile" : "steps.summary.readFiles", { count });
  }
  if (category === "command") return t(tools.length > 1 ? "steps.summary.ranCommands" : "steps.summary.ranCommand", { count: tools.length });
  if (category === "web") return t(tools.length > 1 ? "steps.summary.searchedWebMultiple" : "steps.summary.searchedWeb", { count: tools.length });
  if (category.startsWith("entry:")) {
    const key = category.slice(6);
    return lowerFirst(tools.length > 1 ? t(`steps.tools.${key}.doneMany`, { count: tools.length }) : t(`steps.tools.${key}.done`));
  }
  if (category === "tool:helper_started") {
    return tools.length > 1 ? t("steps.summary.helpersStarted", { count: tools.length }) : lowerFirst(stepLine(tools[0]!).label);
  }
  if (category === "tool:helper_background") {
    return tools.length > 1 ? t("steps.summary.helpersBackground", { count: tools.length }) : lowerFirst(stepLine(tools[0]!).label);
  }
  if (category === "tool:helper") {
    return tools.length > 1 ? t("steps.summary.helpersDone", { count: tools.length }) : lowerFirst(stepLine(tools[0]!).label);
  }
  if (category.startsWith("title:")) return lowerFirst(category.slice(6));
  const name = category.slice(5);
  return name ? t("steps.summary.usedTool", { name }) : t("steps.summary.usedTools");
}

/** Joined mid-sentence, as the other phrases are; the summary capitalizes its first. Chinese has no case. */
const lowerFirst = (value: string) => (value ? value[0]!.toLowerCase() + value.slice(1) : value);

