// The chat entries: what `omg chat …`, the web UI and agents call. The chats themselves are in chats.ts.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { UPLOADS } from "../core/server.ts";
import path from "node:path";
import { effectiveChatConfig, findMentions, type ChatCommand, type ChatLaterEvent, type ChatModel, type ChatPermissionMode, type EntryDescriptor, SKILL_CATEGORY_IDS, UNTITLED_PROJECT } from "@omg/protocol";
import { type Static, Type } from "typebox";
import { defineEntry, requireLocal } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import { expandTilde, nameProblem, samePath } from "../core/relative.ts";
import { imageExtension } from "../image/picture.ts";
import { refreshUserPath, userPathRead } from "../core/process.ts";
import type { EngineModule } from "../core/module.ts";
import { projectRoot } from "../project/module.ts";
import { insideProjectFile } from "../project/edit.ts";
import { chatOwnerProjectSync, chosenDesign, chosenTitle, findProject, PROJECT_FILE } from "../project/paths.ts";
import { hasOhMyGameChatModels, isOwnModel, relayCatalogFor } from "../gateway/module.ts";
import { estimateTokenCost, lookupModelsDevCosts, type ModelCost, OHMYGAME_PROVIDER, readDisabledProviders } from "../providers/custom.ts";
import { mediaUsageRows } from "../generate/usage.ts";
import { piHasKey } from "../providers/module.ts";
import { checkpointDiff, type FileDiff, history } from "./checkpoints.ts";
import { unified } from "../core/line-diff.ts";
import { agentSetting } from "./acp.ts";
import { type AgentAuth, type AgentInstall, agentUpdateCommand, IMAGE_TYPES, isSlashControlCommand } from "./driver.ts";
import { CONTINUE, Later, laterTime } from "./later.ts";
import { agentPrograms, pluginFolders, programFromEnv, setProgram, useAgentPrograms } from "./agents.ts";
import type { Board } from "../canvas/edit.ts";
import { CANVAS_FOLDER, readBoard, readIndex, readJobs, type CanvasIndex } from "../canvas/store.ts";
import { formatBytes } from "../share/pack.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { dayIn, describeUsageRows, type UnpricedBucket, type UsageRow, usageRows } from "./usage.ts";
import { CHATS_FOLDER } from "./store.ts";
import type { PluginSnapshot } from "../plugins/inventory.ts";
import { listSkills, studioSkillFolders } from "../skills/library.ts";
import { TITLE_LENGTH, foldedItems, oneLine, localTime, describeLater, speakers, describeItem, describeUsage, chatUsage, describeLimit, describeClear } from "./describe.ts";
import { exportChat } from "./export.ts";
import { mcpToolName, permissionOf } from "./permissions.ts";
import { DAY_MS, isSkillLabPanel, mediaFileStat, SKILL_LAB_BASELINE_PANEL, SKILL_LAB_PANEL, type ChatOptions, type Outgoing, Chat, Chats } from "./chats.ts";

/** What agents take per picture (Claude's limit), and how many a message may carry. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGES = 4;
/** How long `ai_answer` waits for the agent. */
const ANSWER_MS = 3 * 60_000;
/** Other files with a message, as OhMyGame's attachments: each up to 500 MB, a thousand and 1 GB at a time. */
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 500 * 1024 ** 2;
const MAX_FILES_BYTES = 1024 ** 3;
/** Nodes named one by one in the agent's note; the rest are counted, as OhMyGame's app does. */
const NAMED_NODES = 25;

/**
 * A concise revision digest of the canvas as it bears on `board` (board list, nodes/edges, board jobs, and referenced
 * table files) so unchanged boards aren't re-injected on every turn.
 */
async function boardRevision(root: string, index: CanvasIndex, boardId: string, board: Board | undefined): Promise<string> {
  const hash = createHash("sha256");
  hash.update(boardId);
  hash.update("\0");
  hash.update(JSON.stringify(index.boards.map((entry) => [entry.id, entry.name])));
  hash.update("\0");
  if (board) {
    hash.update(JSON.stringify({ nodes: board.nodes, edges: board.edges }));
    const tableIds = [...new Set(board.nodes.flatMap((node) => (node.type === "table" && typeof node.data?.tableId === "string" ? [node.data.tableId] : [])))].sort();
    if (tableIds.length) {
      const tableStats = await Promise.all(
        tableIds.map(async (id) => {
          const info = await stat(path.join(root, CANVAS_FOLDER, "tables", `${id}.json`), { bigint: true }).catch(() => undefined);
          return info ? `${id}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}` : `${id}:missing`;
        }),
      );
      hash.update("\0");
      hash.update(tableStats.join(","));
    }
  }
  const jobs = await readJobs(root).catch(() => []);
  const boardJobs = jobs
    .filter((job) => job.context?.boardId === boardId)
    .map((job) => `${job.id}:${job.status}:${job.run?.files?.[0]?.assetId ?? ""}:${job.error ?? ""}`);
  if (boardJobs.length) {
    hash.update("\0");
    hash.update(boardJobs.join(","));
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * What the agent is told about the canvas board the person has open and the nodes selected on it, and what the chat
 * shows. Skips redundant re-injection when the board revision and selection haven't changed since the agent was last
 * told, matching `designContext`. Undefined for a board the canvas doesn't have (removed meanwhile).
 */
async function canvasContext(chat: Chat, board: string, selected: string[], fresh = false): Promise<{ context?: (usesMcp: boolean) => string; canvas: Outgoing["canvas"]; canvasStamp?: Outgoing["canvasStamp"] } | undefined> {
  const root = chat.project;
  const index = await readIndex(root).catch(() => undefined);
  const listed = index?.boards.find((option) => option.id === board);
  if (!index || !listed) return undefined;
  const boardData = await readBoard(root, board).catch(() => undefined);
  const nodes = new Map(boardData?.nodes.map((node) => [String(node.id), node]) ?? []);
  const chosen = selected.filter((id) => nodes.has(id));
  const boardTitle = oneLine(listed.name, 80);
  const canvas = { name: listed.name, selected: chosen.length };
  const revision = await boardRevision(root, index, board, boardData);
  const selectedKey = chosen.join("\0");
  const before = fresh ? undefined : chat.canvasTold;
  if (before && before.board === board && before.revision === revision && before.selected === selectedKey) {
    return { canvas };
  }
  const canvasStamp = { board, revision, selected: selectedKey };
  const named = chosen.slice(0, NAMED_NODES).map((id) => {
    const node = nodes.get(id)!;
    const title = typeof node.title === "string" && node.title ? ` "${oneLine(node.title, 80)}"` : "";
    return `${id}${title} (${String(node.type)})`;
  });
  const more = chosen.length > NAMED_NODES ? `, and ${chosen.length - NAMED_NODES} more` : "";
  const selectedText = chosen.length
    ? `${chosen.length === 1 ? "this node" : `these ${chosen.length} nodes`} selected: ${named.join(", ")}${more}. Focus on the selected ${chosen.length === 1 ? "node" : "nodes"} and change related nodes only as needed`
    : "";
  if (before && before.board === board && before.revision === revision) {
    // Only the selection changed while the board itself is unchanged: report the selection without nudging `canvas_read`.
    const text = `\n\n(On canvas board "${boardTitle}" (${board}), the person ${selectedText ? `now has ${selectedText}` : "cleared the node selection"}. The board itself is unchanged since you were last told.)`;
    return {
      context: () => text,
      canvas,
      canvasStamp,
    };
  }
  const changed = before && before.board === board ? " The board changed since you were last told;" : "";
  return {
    context: (usesMcp) =>
      `\n\n(The person has canvas board "${boardTitle}" (${board}) open${selectedText ? `, with ${selectedText}` : ""}.${changed} ${
        usesMcp
          ? `Use \`canvas_read\` with \`board: "${board}"\` to inspect it, and pass \`board: "${board}"\` on canvas reads, edits, imports, and generations targeting this board.`
          : `Run \`omg canvas read --board ${board}\` to inspect it, and pass \`--board ${board}\` on canvas reads, edits, imports, and generations targeting this board.`
      })`,
    canvas,
    canvasStamp,
  };
}

/**
 * The project's main design document (`design` in ohmygame.json), told when it is new to the agent or has changed since
 * (rewritten, renamed or another chosen), not every turn: the agent reads it directly when the work needs it.
 */
async function designContext(chat: Chat): Promise<string> {
  const design = await chosenDesign(chat.project).catch(() => undefined);
  if (!design) {
    if (!chat.designTold) return "";
    chat.designTold = "";
    return "\n\n(This project no longer has a main design document.)";
  }
  const markdown = await readFile(path.join(chat.project, design), "utf8").catch(() => undefined);
  if (markdown === undefined) return "";
  const now = `${design}:${createHash("sha256").update(markdown).digest("hex")}`;
  const before = chat.designTold;
  if (now === (before ?? "")) return "";
  chat.designTold = now;
  const told = before ? "changed since you were last told; " : "";
  return `\n\n(The project's main design document is "${design}" (${told}read it directly when relevant). Use it as design context; the person's current request takes priority.)`;
}

/** A copy of a project document file the person sent with the message, as it was when sent. */
async function documentContext(root: string, docPath: string): Promise<{ context: string; title: string }> {
  const { full, relative } = await insideProjectFile(root, docPath, false);
  const info = await stat(full).catch(() => undefined);
  if (!info || !info.isFile()) throw new EngineError("not_found", `There is no document ${relative}.`);
  const markdown = await readFile(full, "utf8");
  const title = oneLine(path.basename(relative).replace(/\.md$/i, "") || relative, 80);
  return {
    title,
    context: `\n\n(The person attached the document "${relative}" as a reference snapshot. Their request comes first; edit the file only if requested, after rereading the current file.\n\n${markdown.length > MAX_DOCUMENT_CONTEXT ? `${markdown.slice(0, MAX_DOCUMENT_CONTEXT)}\n\n… (cut short; the file has the rest)` : markdown})`,
  };
}
const MAX_DOCUMENT_CONTEXT = 100_000;

/** An element picked in the game preview, as the preview's bridge describes it (OhMyGame's preview pick). */
const PickedElement = Type.Object({
  tag: Type.String({ pattern: "^[a-z][a-z0-9-]{0,40}$" }),
  text: Type.Optional(Type.String({ maxLength: 120, description: "Its label: aria-label, alt, title or text" })),
  selector: Type.String({ minLength: 1, maxLength: 500, description: "A CSS path to it" }),
  box: Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() }, { description: "Viewport bounding rectangle in CSS pixels" }),
  page: Type.String({ minLength: 1, maxLength: 2000, description: "The page's path in the project" }),
});
const MAX_ELEMENTS = 6;

/**
 * What the agent is told when the person asks for a chat to be saved as a Skill (OhMyGame's skill request). The agent
 * writes it in the project; the Skills page or `omg skill move` makes it every project's.
 */
const SKILL_CATEGORY_LIST_MD = SKILL_CATEGORY_IDS.map((id) => `\`${id}\``).join(", ");

const saveSkillNote = (usesMcp: boolean) =>
  `\n\n(Create or update a reusable project Skill under .agents/skills/<name>/ (lowercase alphanumeric words separated by single hyphens, at most 64 characters). Start SKILL.md with YAML front matter between --- lines containing \`name: <name>\`, a one- or two-sentence \`description\` under 300 characters on what it does and when to use it, and \`metadata:\` with 1–3 space-separated \`ohmygame-categories\` from ${SKILL_CATEGORY_LIST_MD}. Write concise, concrete steps, rules, exceptions, and verification checks in Markdown. Put supporting files beside SKILL.md using relative paths; omit secrets and machine-specific absolute paths. Update an existing project Skill if one covers the same topic. Validate with ${usesMcp ? "`skill_check`" : "`omg skill check .agents/skills/<name>`"} and report the Skill's name.)`;

/** With saveSkillNote when the Skill captures the art style of selected canvas pictures. */
const saveStyleNote = (usesMcp: boolean) =>
  `\n\n(This Skill captures the art style of the pictures selected on the canvas: inspect each selected image file (${usesMcp ? "`canvas_read` with the board and `nodes`" : "`omg canvas read --board <id> --nodes <ids>`"} gives their paths) and describe the recurring visual traits—palette (distinguish measured hex values from estimates), linework, shading/lighting, proportions, texture, perspective, detail/pixel density, and what breaks consistency. Copy needed style references into the Skill folder with relative paths and instruct agents to pass them as reference images when the chosen model supports image inputs (with equivalent text rules otherwise). Include original prompts and model IDs when available via ${usesMcp ? "`project_assets`" : "`omg assets`"}.)`;

/** What the agent is told about elements picked in the game, and how the chat names them (`<button> "Start"`). */
export function elementContext(elements: Static<typeof PickedElement>[]): Pick<Outgoing, "context" | "elements"> {
  const label = (element: Static<typeof PickedElement>) => `<${element.tag}>${element.text?.trim() ? ` "${element.text.trim()}"` : ""}`;
  const lines = elements.map((element) => `- ${label(element)} on page ${element.page}; CSS path: ${element.selector}; viewport box: x ${Math.round(element.box.x)}, y ${Math.round(element.box.y)}, ${Math.round(element.box.width)}×${Math.round(element.box.height)}`);
  const one = elements.length === 1;
  return {
    context: `\n\n(The person picked ${one ? "this element" : "these elements"} in the game preview:\n${lines.join("\n")}\nLocate ${one ? "it" : "them"} in the project's source from the text, classes, and structure; trace script-created elements to the component, template, or script that creates them.)`,
    elements: elements.map(label),
  };
}

/** A plugin's commands as an agent is told them, without media providers, secrets, or page-only entries. */
const commandsOf = (plugin: string, entries: EntryDescriptor[], usesMcp = false) =>
  entries
    .filter((entry) => entry.command[0] === plugin && !entry.provides && entry.agents !== false && entry.risk !== "secret")
    .map((entry) => (usesMcp ? `\`${mcpToolName(entry.command)}\` (${entry.summary})` : `\`omg ${entry.command.join(" ")}\` (${entry.summary})`))
    .join("; ");

/**
 * What the agent is told with a message: the plugins and Skills it names with `@name` (each plugin's commands, each
 * Skill to use), and, in a plugin page's own chat (`panel`), the page the person talks beside, where to read what it
 * shows, and its plugin's commands. A word that names neither is left as written, and so is one in a quote or in code.
 */
function mentionContext(text: string, home: string, project: string, entries: EntryDescriptor[], panel?: string, usesMcp = false, snapshot?: PluginSnapshot): string {
  const isLab = isSkillLabPanel(panel);
  const beside = panel && !isLab && panel.includes("/") ? panel.split("/")[0] : undefined;
  const named = new Set(findMentions(text).map((mention) => mention.name));
  const plugins = named.size ? pluginFolders(home, snapshot) : new Map<string, string>();
  const allSkills = named.size ? listSkills(home, project, snapshot) : [];
  const labSkillNames = panel === SKILL_LAB_PANEL ? new Set(studioSkillFolders(project).map((folder) => path.basename(folder))) : new Set<string>();
  const activeSkills =
    panel === SKILL_LAB_BASELINE_PANEL
      ? new Set(allSkills.filter((skill) => skill.on && skill.scope === "builtin").map((skill) => skill.name))
      : panel === SKILL_LAB_PANEL
        ? new Set([...allSkills.filter((skill) => skill.on && skill.scope === "builtin").map((skill) => skill.name), ...labSkillNames])
        : new Set(allSkills.filter((skill) => skill.on).map((skill) => skill.name));
  const dormantPluginSkills = isLab ? new Map<string, string>() : new Map(allSkills.filter((skill) => skill.off === "unstarred" && skill.plugin).map((skill) => [skill.name, skill.plugin!]));
  const dormantGlobalSkills = isLab ? new Set<string>() : new Set(allSkills.filter((skill) => skill.off === "on-demand" && skill.scope === "global").map((skill) => skill.name));
  const showSkill = (name: string, target: { plugin: string } | { scope: "global" }) =>
    usesMcp
      ? `\`skill_show\` (${JSON.stringify({ name, ...target })})`
      : "plugin" in target
        ? `\`omg skill show ${name} --plugin ${target.plugin}\``
        : `\`omg skill show ${name} --scope global\``;
  const lines = [...named].flatMap((name) => {
    // The page's plugin is told below.
    const commands = plugins.has(name) && name !== beside ? commandsOf(name, entries, usesMcp) : "";
    const dormantBundled = plugins.has(name) && name !== beside ? allSkills.filter((skill) => skill.plugin === name && skill.off === "unstarred") : [];
    const activeBundled = !commands && plugins.has(name) && name !== beside ? allSkills.filter((skill) => skill.plugin === name && skill.on) : [];
    const skillNote = dormantBundled.length
      ? ` (bundled Skill${dormantBundled.length > 1 ? "s" : ""}: ${dormantBundled.map((skill) => showSkill(skill.name, { plugin: name })).join(", ")})`
      : activeBundled.length
        ? ` (use Skill${activeBundled.length > 1 ? "s" : ""}: ${activeBundled.map((skill) => skill.name).join(", ")})`
        : "";
    const dormantPlugin = dormantPluginSkills.get(name);
    const dormantGlobal = dormantGlobalSkills.has(name);
    return [
      ...(commands || dormantBundled.length || activeBundled.length ? [`- @${name} is the plugin ${name}${commands ? `; its ${usesMcp ? "MCP tools" : "commands"}: ${commands}` : ""}${skillNote}`] : []),
      ...(activeSkills.has(name)
        ? [`- @${name} is the Skill ${name}: use it`]
        : dormantGlobal
          ? [`- @${name} is the Skill ${name} (read it with ${showSkill(name, { scope: "global" })}): use it`]
          : dormantPlugin
            ? [`- @${name} is the Skill ${name} (from plugin ${dormantPlugin}; read it with ${showSkill(name, { plugin: dormantPlugin })}): use it`]
            : []),
    ];
  });
  const listed = beside ? commandsOf(beside, entries, usesMcp) : "";
  return (
    (lines.length ? `\n\n(The person names these with @:\n${lines.join("\n")})` : "") +
    (beside ? `\n\n(This chat is beside the plugin ${beside}'s page ${panel}, which the person sees; ${usesMcp ? "the `panels` MCP tool" : "`omg panels`"} says what it shows now.${listed ? ` Its ${usesMcp ? "MCP tools" : "commands"}: ${listed}.` : ""})` : "")
  );
}

async function isDetectedPicture(file: string): Promise<boolean> {
  const handle = await open(file, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    return Boolean(imageExtension(header.subarray(0, bytesRead)));
  } finally {
    await handle.close();
  }
}

/**
 * Keeps the pictures sent with a message in the chat's folder, `.ohmygame/chats/<id>/files/`: a `data:` URL (from
 * a browser) or a file (from `omg chat send --images`, relative to `cwd`). Returns where they are now.
 */
async function savePictures(project: string, chat: string, cwd: string, images: string[]): Promise<string[]> {
  if (images.length > MAX_IMAGES) throw new EngineError("invalid_input", `A message takes at most ${MAX_IMAGES} pictures.`);
  const folder = path.join(project, CHATS_FOLDER, chat, "files");
  const saved: string[] = [];
  for (const [index, image] of images.entries()) {
    let bytes: Buffer;
    let extension: string;
    const url = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(image);
    if (url) {
      bytes = Buffer.from(url[2]!, "base64");
      const detected = imageExtension(bytes);
      if (!detected) throw new EngineError("invalid_input", "A picture must be PNG, JPEG, WebP or GIF.");
      extension = detected;
    } else if (image.startsWith("data:")) throw new EngineError("invalid_input", "A picture must be PNG, JPEG, WebP or GIF.");
    else {
      const file = path.resolve(cwd, image);
      const declared = path.extname(file).toLowerCase();
      if (!IMAGE_TYPES[declared]) throw new EngineError("invalid_input", `${image} isn't a PNG, JPEG, WebP or GIF picture.`);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) throw new EngineError("invalid_input", `There is no picture at ${image}.`);
      if (info.size > MAX_IMAGE_BYTES) throw new EngineError("invalid_input", `${image} is larger than 5 MB; send a smaller picture.`);
      bytes = await readFile(file);
      const detected = imageExtension(bytes);
      if (!detected) throw new EngineError("invalid_input", `${image} isn't a PNG, JPEG, WebP or GIF picture.`);
      extension = detected;
    }
    if (bytes.length > MAX_IMAGE_BYTES) throw new EngineError("invalid_input", "A picture is larger than 5 MB; send a smaller one.");
    await mkdir(folder, { recursive: true });
    const target = path.join(folder, `${Date.now().toString(36)}-${index + 1}${extension}`);
    await writeFile(target, bytes);
    saved.push(target);
  }
  return saved;
}

/**
 * Keeps the other files sent with a message in the chat's folder, by their own names (`-2` added when taken): a page's
 * upload (in the engine's uploads, named by `names`) is moved there, any other file copied. A picture small enough
 * joins `pictures` instead while there is room, so the agent sees it. A folder stays where it is: the agent reads it there,
 * as it would one the person named in the text. Returns where the files are now, and the folders.
 */
async function saveFiles(project: string, chat: string, cwd: string, home: string, given: string[], names: string[], pictures: string[]): Promise<{ files: string[]; folders: string[] }> {
  const uploads = path.join(home, UPLOADS);
  const uploadedInputs = given.map((each) => path.resolve(cwd, each)).filter((source) => path.dirname(source) === uploads);
  try {
    const listed = await Promise.all(
      given.map(async (each, index) => {
        const source = path.resolve(cwd, each);
        const uploaded = path.dirname(source) === uploads;
        const name = path.basename(uploaded ? names[index] || source : source).replace(/[\\/:*?"<>|]/g, "_").replace(/\p{Cc}/gu, "_").replace(/^\.+/, "") || "file";
        const info = await stat(source).catch(() => undefined);
        if (info?.isDirectory()) return realpath(source);
        if (!info?.isFile()) throw new EngineError("invalid_input", `There is no file ${uploaded ? name : each}.`);
        if (info.size > MAX_FILE_BYTES) throw new EngineError("invalid_input", `${name} is larger than ${MAX_FILE_BYTES / 1024 ** 2} MB.`);
        return { source, uploaded, name, size: info.size };
      }),
    );
    const folders = listed.filter((each) => typeof each === "string");
    const found = listed.filter((each) => typeof each !== "string");
    const total = found.reduce((sum, each) => sum + each.size, 0);
    if (total > MAX_FILES_BYTES) throw new EngineError("invalid_input", `The files come to more than ${MAX_FILES_BYTES / 1024 ** 3} GB; send fewer at a time.`);
    const folder = path.join(project, CHATS_FOLDER, chat, "files");
    if (found.length) await mkdir(folder, { recursive: true });
    const saved: string[] = [];
    for (const file of found) {
      const extension = path.extname(file.name).toLowerCase();
      if (IMAGE_TYPES[extension] && file.size <= MAX_IMAGE_BYTES && pictures.length < MAX_IMAGES && (await isDetectedPicture(file.source))) {
        pictures.push(...(await savePictures(project, chat, cwd, [file.source])));
        if (file.uploaded) await rm(file.source, { force: true });
        continue;
      }
      const stem = file.name.slice(0, file.name.length - extension.length) || file.name;
      let target = path.join(folder, file.name);
      for (let count = 2; existsSync(target); count++) target = path.join(folder, `${stem}-${count}${extension}`);
      if (file.uploaded) await rename(file.source, target).catch(async () => {
        await copyFile(file.source, target);
        await rm(file.source, { force: true });
      });
      else await copyFile(file.source, target);
      saved.push(target);
    }
    return { files: saved, folders };
  } finally {
    for (const source of uploadedInputs) await rm(source, { force: true }).catch(() => {});
  }
}

const beforeInput = Type.String({ pattern: "^([0-9]+d?|[0-9]{4}-[0-9]{2}-[0-9]{2})$", description: "A number of days ago (30 or 30d), or a date (2026-11-01, from its start on this computer's clock)" });

/** The time `before` names: that many days ago, or a date's midnight here; never later than now. */
export function cutoffOf(before: string, now = Date.now()): number {
  const days = /^([0-9]+)d?$/.exec(before);
  const time = days ? now - Number(days[1]) * DAY_MS : new Date(`${before}T00:00:00`).getTime();
  if (!Number.isFinite(time)) throw new EngineError("invalid_input", `${before} isn't a date.`);
  if (time > now) throw new EngineError("invalid_input", `${before} is in the future.`);
  return time;
}

/** Materializes a chat's current items (including in-flight streaming agent text, live helper progress, and existing media files). */
function snapshotChatItems(chat: Chat) {
  return [...chat.items.values()].map((item) => {
    if (item.kind === "agent" && chat.open.has(item.id)) return { ...item, text: chat.open.get(item.id)! };
    if (item.kind === "tool") {
      const liveProgress = item.status === "running" ? (chat.delegateHelpers.progress.get(item.id) ?? chat.turn?.helpers.progress.get(item.id)) : undefined;
      let next = item;
      if (item.files?.length) {
        const existing = item.files.filter((file) => mediaFileStat(path.join(chat.project, file)));
        if (existing.length !== item.files.length) {
          const { files: _dropped, ...rest } = item;
          next = existing.length ? { ...rest, files: existing } : rest;
        }
      }
      return liveProgress ? { ...next, helperProgress: liveProgress } : next;
    }
    return item;
  });
}

const chatInput = Type.Optional(Type.String({ pattern: "^[a-z0-9]+$", description: "Which chat; the project's latest by default (see `omg chat list`)" }));

export function chatModule(options: ChatOptions): EngineModule {
  return (context) => {
    const { catalog } = context;
    const chats = new Chats(options, context);
    // Messages take their places in the order they arrive: finding the project and checking the model take varying
    // time, so each chat_send waits for the one before it to claim its place (prepareAndSend) before doing either.
    let arrived = Promise.resolve();
    context.onRelease((root) => chats.release(root), { check: (root) => chats.busyReason(root) });
    const later = new Later(
      context.home,
      {
        canSend(item) {
          return !chats.isReserved(item.project, item.chat);
        },
        due(item) {
          let chat: Chat | undefined;
          try {
            chat = chats.find(item.project, item.chat);
          } catch (cause) {
            return context.log(`scheduled message ${item.id} not sent: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
          if (!chat) return;
          const failed = (cause: unknown) => context.log(`scheduled message ${item.id}: ${cause instanceof Error ? cause.message : String(cause)}`);
          // Waits in the queue when the agent is busy, as a message the person sends does; a job like `chat send`, so an
          // update waits for its turn and stopping the job stops it.
          const target = chat;
          try {
            context.job("chat_send", { cwd: item.project, subject: item.text.slice(0, 200) }, async (signal) => {
              try {
                await chats.send(target, { text: item.text }, () => {}, signal);
              } catch (cause) {
                failed(cause);
                throw cause;
              }
              return { text: `Sent the scheduled message ${item.id}.` };
            });
          } catch (cause) {
            failed(cause);
          }
        },
        changed(project, chat) {
          context.publish("chat.later", { chat, project, later: later.list(project, chat) } satisfies ChatLaterEvent);
        },
        activity: () => context.activity(),
        log: (message) => context.log(message),
      },
      options.laterTickMs,
    );
    later.start();
    chats.onReservationReleased = () => later.check();
    useAgentPrograms(context.home);
    chats.onLimit = (chat, at) => {
      if (!later.list(chat.project, chat.meta.id).some((item) => item.afterLimit && !item.missed)) later.add(chat.project, chat.meta.id, CONTINUE, at, true);
    };
    chats.onClearLimit = (chat) => later.dropAfterLimit(chat.project, chat.meta.id);
    // Whether Claude Code and Codex are signed in, known before the first chat picks its agent.
    for (const agent of chats.agents) void chats.auth(agent);
    // omg doctor: which agents are here, asked fresh as the chat page does.
    context.check(async () => {
      await refreshUserPath();
      const agents = await Promise.all(Object.entries(chats.drivers).map(async ([id, driver]) => ({ id, driver, here: driver.installed?.() ?? true, signedIn: (await chats.auth(id))?.signedIn })));
      const here = agents.filter((agent) => agent.here).map((agent) => agent.driver.title);
      const missing = agents.filter((agent) => !agent.here);
      // Signed out ones run only OhMyGame's models; said with how to sign in.
      const out = agents.filter((agent) => agent.here && agent.signedIn === false);
      const signIn = out.map((agent) => ({ label: agent.driver.title, command: agent.driver.install?.signIn ?? agent.id }));
      if (!here.length)
        return [{ name: "Agents", status: "fail", detail: "none is on this computer, so chats can't start", commands: missing.flatMap((agent) => (agent.driver.install ? [{ label: agent.driver.title, command: agent.driver.install.command }] : [])), code: "agents.none" }];
      // Pi alone, with no key for a language model: there, but no chat can start.
      const keyless = agents.filter((agent) => agent.here && agent.driver.providerKeys);
      const noKey = keyless.length > 0 && !piHasKey(context.home);
      if (keyless.length === here.length && noKey)
        return [{ name: "Agents", status: "fail", detail: `only ${here.join(", ")} is here, and it has no language model yet, so chats can't start`, fix: "Sign in to OhMyGame to use its models, or add a key in Settings → Providers.", commands: [{ command: "omg account login" }, { command: "omg provider key <provider> <key>" }], code: "agents.noKey", values: { found: here.join(", ") } }];
      // Every one either signed out or (Pi) without a key: no chat starts with the agent's own models.
      if (out.length && out.length + keyless.length === here.length && (noKey || !keyless.length)) {
        const names = out.map((agent) => agent.driver.title).join(", ");
        return [{ name: "Agents", status: "fail", detail: `${names} ${out.length > 1 ? "aren't" : "isn't"} signed in${keyless.length ? `, and ${keyless.map((agent) => agent.driver.title).join(", ")} has no language model yet` : ""}, so chats can't start`, fix: `Sign in to ${names} in a terminal, or sign in to OhMyGame to use its models.`, commands: [...signIn, { command: "omg account login" }], code: "agents.signedOut", values: { found: here.join(", "), signedOut: names } }];
      }
      if (out.length) {
        const names = out.map((agent) => agent.driver.title).join(", ");
        return [{ name: "Agents", status: "warn", detail: `${here.join(", ")}; ${names} ${out.length > 1 ? "aren't" : "isn't"} signed in`, fix: `Sign in to use ${out.length > 1 ? "them" : "it"} with ${out.length > 1 ? "their" : "its"} own models.`, commands: signIn, code: "agents.someSignedOut", values: { found: here.join(", "), signedOut: names } }];
      }
      const absent = missing.map((agent) => agent.driver.title).join(", ");
      const values: Record<string, string> = missing.length ? { found: here.join(", "), missing: absent } : { found: here.join(", ") };
      return [{ name: "Agents", status: "ok", detail: `${here.join(", ")}${missing.length ? ` (not installed: ${absent}; one is enough)` : ""}`, code: missing.length ? "agents.some" : "agents.all", values }];
    });
    const project = (cwd: string | undefined) => projectRoot(cwd ?? process.cwd());
    const authOf = async (name: string): Promise<AgentAuth | undefined> => {
      if (!chats.installed(name)) return undefined;
      if (chats.drivers[name]?.providerKeys) {
        const user = context.account.user();
        if (user && !readDisabledProviders(context.home).has(OHMYGAME_PROVIDER) && hasOhMyGameChatModels(context.home)) {
          const account = user.email || user.name;
          return { signedIn: true, ...(account ? { account } : {}), detail: "OhMyGame" };
        }
        return piHasKey(context.home) ? { signedIn: true, detail: "API key" } : { signedIn: false };
      }
      return chats.auth(name);
    };
    /**
     * What an installed agent still needs before its own models answer: signing in to its program (Claude Code,
     * Codex), or a key for a language model (Pi). OhMyGame's models need neither.
     */
    const needsOf = async (name: string, auth?: AgentAuth): Promise<"signIn" | "key" | undefined> => {
      if (!chats.installed(name)) return undefined;
      const resolved = auth ?? (await authOf(name));
      if (chats.drivers[name]?.providerKeys) return resolved?.signedIn ? undefined : "key";
      return resolved?.signedIn === false ? "signIn" : undefined;
    };
    // Paid and public calls an agent makes from a chat wait for the person there. A paid one can be allowed for
    // the rest of the chat (H9: three images were three questions); publishing asks every time.
    context.askInChat(async (request) => {
      const ownerRoot = request.cwd ? chatOwnerProjectSync(request.cwd) : await project(undefined);
      const known = chats.find(ownerRoot, request.chat);
      if (!known) return false;
      const paid = request.entry.risk === "paid";
      const answer = await chats.ask(known, { title: request.title, ...(request.detail ? { detail: request.detail } : {}), always: paid, ...(paid ? { key: `omg ${request.entry.name}` } : {}), publishes: request.entry.risk === "public" }, request.signal);
      return answer !== "no";
    });
    context.onChatFiles((chatId, cwd, files) => {
      void (cwd ? Promise.resolve(chatOwnerProjectSync(cwd)) : project(undefined))
        .then((root) => {
          const known = chats.find(root, chatId);
          if (known) chats.noteGeneratedFiles(known, files);
        })
        .catch(() => {});
    });
    const named = async (cwd: string | undefined, id: string | undefined) => {
      const root = await project(cwd);
      const chat = chats.find(root, id);
      if (!chat) throw new EngineError("not_found", "This project has no chats yet.", { next: 'omg chat send "<message>"' });
      return chat;
    };
    const agentInput = Type.Optional(Type.String({ description: `Which agent: ${chats.agents.join(", ") || "none yet"}; the first installed one by default` }));
    const titleOf = (agent: string) => chats.drivers[agent]?.title ?? agent;
    const panelInput = Type.Optional(Type.String({ pattern: "^[a-z0-9-]+/[a-z0-9-]+$", description: "A plugin page's own chats (<plugin>/<page>), which the project's list leaves out; its page passes it" }));
    const modelInput = Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The agent's model, by its id (see `omg chat models`); kept for the chat's later messages" }));
    const effortInput = Type.Optional(Type.String({ pattern: "^[a-z]{1,20}$", description: "How hard the model thinks: one of its levels (see `omg chat models`), or `default` for the agent's own; kept for the chat's later messages until the model changes" }));
    const speedInput = Type.Optional(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,32}$", description: "Speed tier for the model: one of its `speeds` (see `omg chat models`, e.g. `priority`, `ultrafast`, `fast`), `standard` for normal speed, or `default` for the agent's own; kept until the model changes" }));
    const checkTurnOptions = (named: string | undefined, options: { plan?: boolean; model?: string; effort?: string; speed?: string }) => {
      if (options.plan && !(named && chats.drivers[named]?.plans)) throw new EngineError("invalid_input", `${named ? titleOf(named) : "This agent"} does not support plan mode.`);
      const checkEffort = Boolean(named && options.effort && options.effort !== "default");
      const checkSpeed = Boolean(named && options.speed && options.speed !== "default" && options.speed !== "standard");
      if (!checkEffort && !checkSpeed) return;
      // Checked against cached model capabilities without spawning the agent; when uncached or unlisted, the agent itself says.
      const offered = chats.cachedModels(named!, true).find((each) => (options.model ? each.id === options.model : each.default));
      if (checkEffort && offered && !offered.efforts?.includes(options.effort!))
        throw new EngineError("invalid_input", offered.efforts ? `${offered.title} thinks at ${offered.efforts.join(", ")}, or "default"; not ${options.effort}.` : `${offered.title} has no effort levels to choose from.`, { next: "omg chat models" });
      if (checkSpeed && offered && !offered.speeds?.some((tier) => tier.id === options.speed))
        throw new EngineError("invalid_input", offered.speeds?.length ? `${offered.title} offers speed ${offered.speeds.map((tier) => tier.id).join(", ")}, "standard", or "default"; not ${options.speed}.` : `${offered.title} has no speed tiers to choose from.`, { next: "omg chat models" });
    };

    context.catalog.register(
      defineEntry({
        name: "usage_stats",
        command: ["chat", "usage"],
        agents: false,
        summary: "Show the tokens agents used in chats on this computer, by model and project",
        description:
          'Adds up what each turn\'s agent reported in the chats of every project on the projects list, or one registered project with --project (pass a folder or . for the current project): the last --days days (0 for all), the models and projects that used the most, and the agents\' time. --json has every day\'s rows for the whole history, by project, agent and model ("" for the agent\'s default), with pricing coverage; --time-zone sets which day a turn falls on, this computer\'s by default. The API-price figure is estimated at public API rates; a subscription isn\'t charged it.',
        risk: "read",
        scope: "global",
        input: Type.Object({
          days: Type.Integer({ minimum: 0, maximum: 3660, default: 30, description: "How many days back the summary covers, today included; 0 for all" }),
          timeZone: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "An IANA time zone, such as Asia/Shanghai" })),
          project: Type.Optional(Type.String({ minLength: 1, description: "Limit usage to one registered project (its folder, or . for the current project)" })),
        }),
        async run(input, call) {
          let today: string;
          try {
            today = dayIn(input.timeZone)(new Date());
          } catch {
            throw new EngineError("invalid_input", `${input.timeZone} isn't a time zone.`);
          }
          const registry = ProjectRegistry.for(context.home);
          const display = (entry: { name: string; title?: string }) => (entry.title && entry.title !== UNTITLED_PROJECT ? entry.title : entry.name);
          let scopedProject: { root: string; name: string } | undefined;
          let projects: { root: string; name: string }[];
          if (input.project !== undefined) {
            const raw = input.project.trim();
            if (!raw) throw new EngineError("invalid_input", "Give a project folder.");
            const resolved = path.resolve(call.cwd ?? process.cwd(), expandTilde(raw));
            const canonicalResolved = await realpath(resolved).catch(() => resolved);
            const records = await registry.records();
            // Match an exact registered root first so a missing nested project never silently resolves to its parent.
            let record = records.find((each) => samePath(each.root, canonicalResolved));
            if (!record) {
              const found = await findProject(resolved).catch(() => undefined);
              if (found) {
                const candidate = chatOwnerProjectSync(found);
                record = records.find((each) => samePath(each.root, candidate));
              }
            }
            if (!record) {
              throw new EngineError("not_found", `${input.project} isn't on the projects list.`, { next: "omg project list" });
            }
            const present = await stat(path.join(record.root, PROJECT_FILE)).then(
              (info) => info.isFile(),
              () => false,
            );
            if (!present) {
              throw new EngineError("not_found", `${record.root} isn't on disk anymore.`);
            }
            const title = await chosenTitle(record.root);
            scopedProject = { root: record.root, name: display({ name: path.basename(record.root), title }) };
            projects = [scopedProject];
          } else {
            projects = (await registry.list({ visuals: false }))
              .filter((project) => !project.missing)
              .map((project) => ({ root: project.root, name: display(project) }));
          }
          const unpriced = new Map<UsageRow, UnpricedBucket>();
          const rows = usageRows(
            projects.map((project) => project.root),
            input.timeZone,
            unpriced,
          );
          const needCost = [...new Set([...unpriced.keys()].filter((row) => row.model).map((row) => row.model))];
          if (needCost.length) {
            const rates: Record<string, ModelCost> = await lookupModelsDevCosts(needCost, call.signal).catch(() => ({}));
            for (const [row, bucket] of unpriced) {
              const rate = row.model ? rates[row.model] : undefined;
              if (rate) {
                row.costUsd = Math.round((row.costUsd + estimateTokenCost(bucket, rate)) * 1e9) / 1e9;
                row.pricing.estimatedTurns += bucket.turns;
                row.pricing.unpricedTurns = Math.max(0, row.pricing.unpricedTurns - bucket.turns);
              }
            }
          }
          const canonicalCache = new Map<string, string>();
          const matchRegistered = (target: string) => projects.find((entry) => samePath(entry.root, target))?.root;
          const normalizeProject = (rawProject: string): string => {
            const cached = canonicalCache.get(rawProject);
            if (cached !== undefined) return cached;
            const direct = matchRegistered(rawProject);
            if (direct) {
              canonicalCache.set(rawProject, direct);
              return direct;
            }
            // Unwrap legacy Skill Studio `<studio>/sandbox` media rows and symlinks onto their owning registered project.
            const owner = existsSync(path.join(rawProject, PROJECT_FILE)) ? chatOwnerProjectSync(rawProject) : rawProject;
            const normalized = matchRegistered(owner) ?? owner;
            canonicalCache.set(rawProject, normalized);
            return normalized;
          };
          const mediaRows = mediaUsageRows(context.home, input.timeZone, {
            ...(scopedProject ? { project: scopedProject.root } : {}),
            normalizeProject,
          });
          const names = Object.fromEntries(projects.map((project) => [project.root, project.name]));
          const agents = Object.fromEntries(Object.entries(chats.drivers).map(([id, driver]) => [id, driver.title]));
          return {
            text: describeUsageRows(rows, input.days, today, names, agents, mediaRows, scopedProject ? { projectName: scopedProject.name } : undefined),
            data: { rows, mediaRows, today, projects, agents },
          };
        },
      }),
      defineEntry({
        name: "chats",
        command: ["chat", "list"],
        agents: false,
        summary: "List this project's chats with coding agents",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ archived: Type.Optional(Type.Boolean({ description: "List the archived chats instead" })), panel: panelInput }),
        async run(input, call) {
          await userPathRead();
          const root = await project(call.cwd);
          const needs = await Promise.all(chats.agents.map((name) => needsOf(name)));
          // Snapshot chats after async auth probes settle so concurrent turns' model/effort updates aren't missed.
          const list = chats.list(root, input.archived ?? false, input.panel);
          const text = list.length
            ? list.map((chat) => `${chat.id}  ${chat.agent.padEnd(8)}  ${chat.status.padEnd(7)}  ${localTime(chat.updatedAt)}  ${chat.title || "(no messages)"}`).join("\n")
            : input.archived
              ? "No archived chats."
              : 'No chats yet. Start one with omg chat send "<message>".';
          // The default once every agent has said whether it is signed in: one asked later may change it.
          const chosen = chats.defaultAgent;
          const hidden = chats.hidden;
          const agents = chats.agents.map((name, index) => {
            const install: AgentInstall | undefined = chats.drivers[name]?.install;
            const need = needs[index];
            return { name, title: titleOf(name), installed: chats.installed(name), default: name === chosen, ...(hidden.has(name) ? { hidden: true } : {}), ...(install ? { install } : {}), ...(chats.drivers[name]?.steers ? { steers: true } : {}), ...(chats.drivers[name]?.plans ? { plans: true } : {}), ...(need ? { needs: need } : {}) };
          });
          const missing = agents.filter((agent) => !agent.installed);
          const notes = !missing.length ? "" : missing.length === agents.length ? `\n\nNo coding agent is installed. ${missing.flatMap((agent) => (agent.install ? [`${agent.title}: ${agent.install.command}`] : [])).join("; ")}.` : "";
          return { text: text + notes, data: { chats: list, agents, defaultPermission: chats.defaultPermission() } };
        },
      }),
      defineEntry({
        name: "agents",
        command: ["chat", "agents"],
        agents: false,
        summary: "List the coding agents chats can use: installed or not, their versions, and which one new chats use",
        description: "New chats without --agent use the first one installed and signed in; OhMyGame (Pi) comes last. One not installed comes with its official install command.",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        async run() {
          await userPathRead();
          const hidden = chats.hidden;
          const programs = agentPrograms(context.home);
          const installedPluginSet = new Set(context.plugins.snapshot().active.map((plugin) => plugin.name));
          const found = await Promise.all(
            chats.agents.map(async (name) => {
              const driver = chats.drivers[name];
              const installed = chats.installed(name);
              const version = installed ? await driver?.version?.().catch(() => undefined) : undefined;
              const auth = await authOf(name);
              const needs = await needsOf(name, auth);
              // Where its program is, and whether Settings may say (`chat_program`): not when the environment does.
              const activeProgram = installed ? driver?.program?.() : undefined;
              const program = driver?.program ? { program: activeProgram ?? null, programSet: programs[name] ?? null, programFixed: programFromEnv(name) } : {};
              const updateCommand = installed ? agentUpdateCommand(name, activeProgram, driver?.install) : undefined;
              const client = name === "claude" ? { identifyAsOhMyGame: chats.identifyClaudeAsOhMyGame } : {};
              const authInfo = auth ? { signedIn: auth.signedIn, ...(auth.account ? { account: auth.account } : {}), ...(auth.detail ? { authDetail: auth.detail } : {}) } : {};
              const icon = await driver?.icon?.().catch(() => undefined);
              return { name, title: titleOf(name), installed, hidden: hidden.has(name), ...(driver?.plugin ? { plugin: driver.plugin, ...(installedPluginSet.has(driver.plugin) ? { pluginInstalled: true } : {}) } : {}), ...(icon ? { icon } : {}), ...(version ? { version } : {}), ...(driver?.install ? { install: driver.install } : {}), ...(updateCommand ? { updateCommand } : {}), ...(needs ? { needs } : {}), ...authInfo, ...program, ...client };
            }),
          );
          // The default once every agent has said whether it is signed in: one asked later may change it.
          const chosen = chats.defaultAgent;
          const agents = found.map((agent) => ({ ...agent, default: agent.name === chosen }));
          const width = Math.max(0, ...agents.map((agent) => agent.name.length));
          const needed = (agent: (typeof agents)[number]) => (agent.needs === "signIn" ? `  not signed in${agent.install ? `: ${agent.install.signIn}` : ""}` : agent.needs === "key" ? "  no language model yet: omg account login, or omg provider key <provider> <key>" : "");
          const text = agents
            .map((agent) => `${agent.name.padEnd(width)}  ${agent.title}${agent.installed ? `${agent.version ? `  ${agent.version}` : ""}${agent.default ? "  (new chats)" : ""}${needed(agent)}` : `  not installed${agent.install ? `: ${agent.install.command}` : ""}`}`)
            .join("\n");
          return { text: text || "No agents.", data: { agents } };
        },
      }),
      defineEntry({
        name: "chat_program",
        command: ["chat", "program"],
        agents: false,
        localOnly: true,
        summary: "Say where an agent's program is, when OhMyGame doesn't find it; without a path, look for it again",
        description: "For Claude Code, Codex and the agents plugins add (not Pi, which comes with OhMyGame). An OMG_<AGENT> variable the engine started with wins.",
        risk: "write",
        scope: "global",
        positional: ["agent", "path"],
        input: Type.Object({ agent: Type.String({ minLength: 1, description: "The agent, as `omg chat agents` names it" }), path: Type.Optional(Type.String({ minLength: 1, description: "The program's absolute path (~ for home)" })) }),
        async run(input) {
          if (!chats.drivers[input.agent]?.program) throw new EngineError("invalid_input", `${input.agent} has no program to point to; \`omg chat agents\` lists the agents.`);
          const title = titleOf(input.agent);
          if (programFromEnv(input.agent)) {
            throw new EngineError("invalid_input", `${title}'s program is set by ${agentSetting(input.agent)} in the environment and can't be changed here.`);
          }
          const typed = setProgram(context.home, input.agent, input.path);
          chats.programChanged(input.agent);
          if (input.agent === "codex" || input.agent === "antigravity") context.publish("providers.changed", { agent: input.agent });
          return { text: typed ? `${title} runs ${typed}.` : `${title} is looked for again on this computer.`, data: { agent: input.agent, program: typed ?? null } };
        },
      }),
      defineEntry({
        name: "ai_answer",
        command: ["ai", "answer"],
        agents: false,
        summary: "One answer from the person's agent's model, in no project, changing nothing and keeping nothing",
        description: `For plugins: words, names, ideas, a little JSON. Asks the agent new chats use (or --agent) once, in an empty folder of the engine's (Claude Code with no tools, Codex read-only), and uses the person's subscription or credits as a chat turn does; up to ${ANSWER_MS / 60_000} minutes. A plugin calls it (host.call, or its page) once the person lets it use their AI (\`omg plugin ai\`).`,
        risk: "read",
        ai: true,
        scope: "global",
        positional: ["prompt"],
        input: Type.Object({ prompt: Type.String({ minLength: 1, maxLength: 20_000 }), agent: agentInput }),
        async run(input, call) {
          const answer = await chats.answerOnce(input.prompt, { ...(input.agent ? { agent: input.agent } : {}), signal: AbortSignal.any([call.signal, AbortSignal.timeout(ANSWER_MS)]) });
          return { text: answer.text, data: { agent: answer.agent, answer: answer.text } };
        },
      }),
      defineEntry({
        name: "chat_models",
        command: ["chat", "models"],
        agents: false,
        summary: "List the models a chat's agent offers",
        description: "Asks the agent's own program (no model request, so no cost). Pass one to `omg chat start --model` or `omg chat send --model`, one of its effort levels to `omg chat start --effort` or `omg chat send --effort`, and one of its speed tiers to `omg chat start --speed` or `omg chat send --speed`.",
        risk: "read",
        scope: "global",
        experimental: true,
        input: Type.Object({
          agent: agentInput,
          all: Type.Optional(Type.Boolean({ default: false, description: "Include models hidden in Settings" })),
          refresh: Type.Optional(Type.Boolean({ default: false, description: "Ask the agent's program again instead of using the cached list" })),
        }),
        async run(input, call) {
          const agent = input.agent ?? chats.defaultAgent ?? "";
          if (input.refresh && context.account.user()) {
            await relayCatalogFor(context.home)?.refresh({ force: true, signal: call.signal }).catch(() => {});
          }
          let models: ChatModel[];
          try {
            models = await chats.models(agent, input.all, input.refresh, call.signal);
          } catch (cause) {
            if (cause instanceof EngineError) throw cause;
            if (call.signal.aborted) throw new EngineError("cancelled", "Cancelled.");
            throw new EngineError("unavailable", cause instanceof Error ? cause.message : String(cause));
          }
          const text = models.length
            ? models
                .map(
                  (model) =>
                    `${model.id.padEnd(16)}  ${model.title}${model.default ? " (default)" : ""}${model.description ? `: ${model.description}` : ""}${model.efforts ? ` · effort ${model.efforts.map((level) => (level === model.defaultEffort ? `${level} (default)` : level)).join(", ")}` : ""}${model.speeds?.length ? ` · speed ${model.speeds.map((tier) => (tier.id === model.defaultSpeed ? `${tier.id} (default)` : tier.id)).join(", ")}` : ""}`,
                )
                .join("\n")
            : `${titleOf(agent)} lists no models.`;
          return { text, data: { agent, models } };
        },
      }),
      defineEntry({
        name: "chat_limits",
        command: ["chat", "limits"],
        agents: false,
        summary: "Show how much of the agents' subscription limits is used",
        description: "Claude Code's and Codex's 5-hour and weekly windows on the person's subscription: asked from the agent's own program (no model request) at most once a minute, else as its last turn reported them. An agent signed in with an API key has none.",
        risk: "read",
        scope: "global",
        experimental: true,
        input: Type.Object({ agent: Type.Optional(Type.String({ minLength: 1, description: "One agent (see `omg chat agents`); all that are installed when absent" })) }),
        async run(input) {
          const names = input.agent ? [input.agent] : chats.agents.filter((name) => chats.installed(name));
          const now = Date.now();
          const agents = await Promise.all(
            names.map(async (agent) => {
              try {
                return { agent, title: titleOf(agent), ...(await chats.limits(agent)) };
              } catch (cause) {
                if (input.agent) throw cause;
                return { agent, title: titleOf(agent), limits: [] };
              }
            }),
          );
          const width = Math.max(0, ...agents.map((each) => each.title.length));
          const text = agents
            .filter((each) => input.agent || each.limits.length)
            .map((each) => `${each.title.padEnd(width)}  ${each.limits.length ? each.limits.map((limit) => describeLimit(limit, each.agent, now)).join(" · ") : "no subscription limits"}`)
            .join("\n");
          return { text: text || "No agent has subscription limits.", data: { agents } };
        },
      }),
      defineEntry({
        name: "chat_commands",
        command: ["chat", "commands"],
        agents: false,
        summary: "List the / commands a chat's agent runs in this project",
        description: "Its Skills, the person's own commands and the built-in ones that work in a chat, asked from the agent's own program (no model request). A message that starts with `/<name>` runs one.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ agent: agentInput }),
        async run(input, call) {
          const agent = input.agent ?? chats.defaultAgent ?? "";
          let commands: ChatCommand[];
          try {
            commands = await chats.commands(agent, await project(call.cwd));
          } catch (cause) {
            if (cause instanceof EngineError) throw cause;
            throw new EngineError("unavailable", cause instanceof Error ? cause.message : String(cause));
          }
          const width = Math.max(0, ...commands.map((command) => command.name.length + 1));
          const text = commands.length ? commands.map((command) => `${`/${command.name}`.padEnd(width)}  ${oneLine(command.description ?? "", 100)}`.trimEnd()).join("\n") : `${titleOf(agent)} has no / commands here.`;
          return { text, data: { agent, commands } };
        },
      }),
      defineEntry({
        name: "chat_start",
        command: ["chat", "start"],
        agents: false,
        summary: "Start a chat with a coding agent in this project",
        description: "Makes a chat and starts its agent, ready for the first message. Chats are kept in .ohmygame/chats/ in the project.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({
          agent: agentInput,
          model: modelInput,
          effort: effortInput,
          speed: speedInput,
          panel: panelInput,
          mode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("bypass")], { description: "Permission mode for the new chat: ask, accept-edits, auto, or bypass" })),
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          chats.assertWritable(root);
          const named = input.agent ?? chats.defaultAgent;
          checkTurnOptions(named, { model: input.model, effort: input.effort, speed: input.speed });
          const chat = chats.start(root, {
            agent: input.agent,
            model: input.model,
            effort: input.effort,
            speed: input.speed,
            panel: input.panel,
            permission: input.mode as ChatPermissionMode | undefined,
          });
          return { text: `Started chat ${chat.meta.id} with ${titleOf(chat.meta.agent)}.`, data: chat.summary() };
        },
      }),
      defineEntry({
        name: "chat_send",
        command: ["chat", "send"],
        agents: false,
        summary: "Send a message to a chat's agent and wait for its reply",
        description:
          "Sends the message to the chat (the project's latest, or a new one with --agent when there is none) and waits until the agent's turn ends. With --chat and another --agent, the chat moves to that agent from this message on: each agent keeps its own session in the chat, and one coming back is told what happened since it left. While the agent is busy the message waits in the chat's queue and goes when the turns before it end (`omg chat unqueue`, `omg chat send-now`). Its reply, tool calls and questions are also events (chat.item, chat.delta) for every frontend. When the agent asks for a yes, answer with `omg chat answer`. Cancelling the job stops the turn.",
        risk: "write",
        ai: true,
        scope: "project",
        experimental: true,
        positional: ["text"],
        input: Type.Object({
          text: Type.String({ minLength: 1, description: "The message; @<plugin> or @<Skill> in it tells the agent about that plugin's commands or to use that Skill" }),
          images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_IMAGES, description: "Pictures to send with it: files, or data: URLs (PNG, JPEG, WebP, GIF; up to 5 MB each)" })),
          files: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: MAX_FILES, description: "Other files to send with it (documents, ZIPs, sounds…, up to 500 MB each and 1 GB in all): copied into the chat's folder, and the agent told where; a small picture among them is sent as a picture. A folder is not copied: the agent is told where it is" })),
          names: Type.Optional(Type.Array(Type.String({ maxLength: 255 }), { maxItems: MAX_FILES, description: "The files' own names, in the same order, for ones a page uploaded (PUT /v1/uploads)" })),
          chat: chatInput,
          panel: panelInput,
          agent: agentInput,
          model: modelInput,
          board: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "The canvas board the person has open: the agent is told which it is" })),
          nodes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 500, description: "The nodes selected on that board, which the message is about" })),
          elements: Type.Optional(Type.Array(PickedElement, { maxItems: MAX_ELEMENTS, description: "Elements the person picked in the game preview, which the message is about" })),
          skill: Type.Optional(Type.Boolean({ description: "Save what the chat worked out (in a new chat, the Skill its message describes) as a Skill in the project's .agents/skills; the reply lists the Skills written" })),
          style: Type.Optional(Type.Boolean({ description: "With --skill and --nodes: the Skill keeps the art style of the selected pictures" })),
          document: Type.Optional(Type.String({ minLength: 1, maxLength: 500, description: "A project document file (such as docs/design.md) to send a copy of with the message" })),
          plan: Type.Optional(Type.Boolean({ description: "Plan mode (for agents that support it): the agent inspects and proposes a plan without modifying files; send again without it to carry the plan out" })),
          now: Type.Optional(Type.Boolean({ description: "While the agent is busy, send now instead of queueing: steer mid-turn when supported, else stop the active turn and go next" })),
          delivery: Type.Optional(
            Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")], {
              description: 'How to deliver while the agent is busy: "queue" (default, wait for next turn), "steer" (inject mid-turn when supported, otherwise queue safely without stopping), or "interrupt" (stop the active turn and go next)',
            }),
          ),
          mode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("bypass")], { description: "Permission mode for this chat: ask, accept-edits, auto, or bypass" })),
          effort: effortInput,
          speed: speedInput,
        }),
        async run(input, call) {
          const before = arrived;
          let placed!: () => void;
          arrived = new Promise((resolve) => (placed = resolve));
          let sending: ReturnType<Chats["prepareAndSend"]>;
          let chat: Chat;
          try {
            await before;
            if (input.now && input.delivery) throw new EngineError("invalid_input", "Pass either --delivery or --now, not both.");
            const delivery = input.delivery ?? (input.now ? ("now" as const) : undefined);
            const root = await project(call.cwd);
            const found = input.chat === undefined && (input.agent !== undefined || input.panel !== undefined) ? undefined : chats.find(root, input.chat);
            if (found && input.panel !== undefined && found.meta.panel !== input.panel) {
              throw new EngineError("unauthorized", `Chat ${found.meta.id} does not belong to panel ${input.panel}.`);
            }
            chats.assertWritable(root, found?.meta.id);
            const base = found ? effectiveChatConfig(found.meta, found.visibleQueue()) : undefined;
            const named = input.agent ?? base?.agent ?? chats.defaultAgent;
            // Another agent for this chat: validate against the projected queue state, but preserve any explicit `input.agent`
            // on `Outgoing` so `--now` or unqueuing an earlier switch can never run on the wrong agent.
            const switching = found && input.agent && input.agent !== base?.agent ? input.agent : undefined;
            const explicitAgent = found && input.agent && (input.agent !== found.meta.agent || input.agent !== base?.agent) ? input.agent : undefined;
            const model = input.model ?? (switching ? found?.meta.others?.[switching]?.model : base?.model) ?? undefined;
            checkTurnOptions(named, { plan: input.plan, model, effort: input.effort, speed: input.speed });
            chat =
              found ??
              chats.start(root, {
                agent: input.agent,
                model: input.model,
                effort: input.effort,
                speed: input.speed,
                panel: input.panel,
                permission: input.mode as ChatPermissionMode | undefined,
              });
            if (found && input.mode) chats.setMode(chat, input.mode as ChatPermissionMode);
            const prepare = async (): Promise<Outgoing> => {
              const control = isSlashControlCommand(input.text, named);
              const images = input.images?.length ? await savePictures(root, chat.meta.id, call.cwd ?? root, input.images) : [];
              const { files, folders } = input.files?.length ? await saveFiles(root, chat.meta.id, call.cwd ?? root, call.home, input.files, input.names ?? [], images) : { files: [], folders: [] };
              if (input.style && !(input.skill && input.nodes?.length)) throw new EngineError("invalid_input", "--style goes with --skill and the pictures' --nodes.");
              const sent = input.document ? await documentContext(root, input.document) : undefined;
              const canvas = !control && input.board ? await canvasContext(chat, input.board, input.nodes ?? [], Boolean(explicitAgent)) : undefined;
              const picked = input.elements?.length ? elementContext(input.elements) : undefined;
              const design = control ? "" : await designContext(chat);
              const trailing = (usesMcp: boolean) =>
                (sent?.context ?? "") + (canvas?.context?.(usesMcp) ?? "") + (picked?.context ?? "") + (input.skill ? saveSkillNote(usesMcp) + (input.style ? saveStyleNote(usesMcp) : "") : "");
              // Format `@` mentions, canvas/skill hints, and panel context when dispatching to the receiving agent (after any queued agent switches).
              const turnContext = (usesMcp: boolean) =>
                design + (control ? "" : mentionContext(input.text, call.home, root, catalog.document().entries, chat.meta.panel, usesMcp, context.plugins.snapshot())) + trailing(usesMcp);
              const outgoing: Outgoing = { text: input.text, ...(explicitAgent ? { agent: explicitAgent } : {}), images, ...(files.length ? { files } : {}), ...(folders.length ? { folders } : {}), ...(input.model ? { model: input.model } : {}), ...(input.effort ? { effort: input.effort } : {}), ...(input.speed ? { speed: input.speed } : {}), ...(turnContext ? { context: turnContext } : {}), ...(canvas ? { canvas: canvas.canvas, ...(canvas.canvasStamp ? { canvasStamp: canvas.canvasStamp } : {}) } : {}), ...(picked ? { elements: picked.elements } : {}), ...(input.skill ? { skill: true } : {}), ...(input.style ? { style: true } : {}), ...(sent ? { document: sent.title } : {}), ...(input.plan ? { plan: true } : {}), ...(delivery ? { delivery } : {}) };
              return outgoing;
            };
            sending = chats.prepareAndSend(chat, prepare, (message) => call.progress(message), call.signal);
          } finally {
            placed();
          }
          const turn = await sending;
          const agent = titleOf(chat.meta.agent);
          const said = turn.items.filter((item) => item.kind !== "user").map((item) => describeItem(item, agent, titleOf));
          const text = said.length ? said.join("\n") : `${agent} said nothing.`;
          if (turn.error && !turn.items.some((item) => item.kind === "agent" && item.text.trim())) throw new EngineError("failed", turn.error, { next: `omg chat show --chat ${chat.meta.id}` });
          return { text, data: { chat: chat.summary(), items: turn.items } };
        },
      }),
      defineEntry({
        name: "chat_delegate",
        command: ["chat", "delegate"],
        summary: "Delegate a task to a worker coding agent in another registered project and return its job id immediately",
        description:
          "Starts (or continues with --child) a worker chat in a distinct, non-overlapping registered project folder (for example one just made with `omg new`), asks the person for explicit confirmation, and returns immediately with its chat id and job id. Launch multiple workers back-to-back and wait together with `omg job wait` (or MCP `job_wait` with `job_ids`). Workers inherit at most the parent chat's permission mode (capped at auto) and cannot delegate further.",
        risk: "write",
        ai: true,
        scope: "project",
        experimental: true,
        input: Type.Object({
          project: Type.String({ minLength: 1, description: "Target registered project folder (relative, ~/..., or absolute), distinct from this project" }),
          text: Type.String({ minLength: 1, maxLength: 60_000, description: "Task instructions for the worker agent" }),
          agent: agentInput,
          model: modelInput,
          effort: effortInput,
          speed: speedInput,
          child: Type.Optional(Type.String({ pattern: "^[a-z0-9]+$", description: "Existing delegated child chat id owned by this chat to continue" })),
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Short task label shown in the parent timeline" })),
        }),
        async run(input, call) {
          if (!call.chat) {
            throw new EngineError("invalid_input", "chat_delegate runs from an active chat turn; use `omg chat send` from the terminal.", { next: 'omg chat send "<message>"' });
          }
          const root = await project(call.cwd);
          const started = await chats.delegate(root, call.chat, input, {
            signal: call.signal,
            validateTurn: (agent, opts) => checkTurnOptions(agent, opts),
          });
          const label = titleOf(started.agent);
          const text = [
            `Delegated to ${label} in ${started.projectName} (chat ${started.chat}, job ${started.jobId}).`,
            `Wait with \`omg job wait ${started.jobId}\` (or MCP \`job_wait\` with \`{"job_id":"${started.jobId}"}\` / \`job_ids\` for parallel workers), or cancel with \`omg job cancel ${started.jobId}\` (\`job_cancel\`).`,
          ].join("\n");
          return { text, data: started };
        },
      }),
      defineEntry({
        name: "chat_delegates",
        command: ["chat", "delegates"],
        summary: "List delegated worker chats owned by this chat, and optionally discover available worker agents and models",
        description:
          "Lists every worker chat delegated from this chat with live status, outcome, and job id. Pass --agents (or agents: true) to also list ready coding agents and their models, efforts, and speed tiers in a compact format.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({
          agents: Type.Optional(Type.Boolean({ default: false, description: "Include compact ready worker agents and their models/efforts/speeds" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          const targetChatId = call.chat ?? input.chat;
          const parent = chats.find(root, targetChatId);
          const delegates = parent ? chats.listDelegates(parent) : [];
          const lines: string[] = [];
          if (delegates.length) {
            for (const each of delegates) {
              const suffix = [
                each.outcome ? `outcome=${each.outcome}` : undefined,
                each.waiting ? `waiting: ${each.waiting}` : undefined,
                each.jobId ? `job ${each.jobId}` : undefined,
              ]
                .filter(Boolean)
                .join(" · ");
              lines.push(`${each.chat}  ${each.agent}  ${each.status.padEnd(7)}  ${each.projectName}  ${each.title}${suffix ? `  (${suffix})` : ""}`);
            }
          } else {
            lines.push("No delegated workers yet.");
          }
          let availableAgents:
            | {
                id: string;
                title: string;
                ready: boolean;
                models?: { id: string; title: string; default?: boolean; efforts?: string[]; defaultEffort?: string; speeds?: string[]; defaultSpeed?: string }[];
              }[]
            | undefined;
          if (input.agents) {
            await userPathRead();
            const hidden = chats.hidden;
            const visible = chats.agents.filter((name) => !hidden.has(name) && chats.installed(name));
            availableAgents = await Promise.all(
              visible.map(async (id) => {
                const need = await needsOf(id);
                const ready = !need;
                const models = ready
                  ? (await chats.models(id, false, false, call.signal).catch(() => [])).map((m) => ({
                      id: m.id,
                      title: m.title,
                      ...(m.default ? { default: true } : {}),
                      ...(m.efforts?.length ? { efforts: m.efforts } : {}),
                      ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
                      ...(m.speeds?.length ? { speeds: m.speeds.map((s) => s.id) } : {}),
                      ...(m.defaultSpeed ? { defaultSpeed: m.defaultSpeed } : {}),
                    }))
                  : undefined;
                return { id, title: titleOf(id), ready, ...(models?.length ? { models } : {}) };
              }),
            );
            lines.push("");
            lines.push("Available worker agents:");
            for (const each of availableAgents) {
              const modelSummary = each.models?.length
                ? each.models
                    .slice(0, 8)
                    .map((m) => `${m.id}${m.default ? "*" : ""}${m.efforts?.length ? `[${m.efforts.join(",")}]` : ""}`)
                    .join(", ")
                : each.ready
                  ? "(default)"
                  : "(sign-in or key needed)";
              lines.push(`  ${each.id} (${each.title}): ${modelSummary}`);
            }
          }
          return { text: lines.join("\n"), data: { delegates, ...(availableAgents ? { availableAgents } : {}) } };
        },
      }),
      defineEntry({
        name: "chat_edit",
        command: ["chat", "edit"],
        agents: false,
        summary: "Go back to one of your messages in a chat and send it again, changed or as it was",
        description:
          "Everything after the message is folded (still there to read) and the files later turns changed are put back, as `omg chat undo` does: a file edited since is a conflict, and nothing goes until you choose --conflicts keep or overwrite. The agent carries on from just before the message in its own session (Pi, Claude Code and Codex can), else in a new one told what was said. Waits for the reply as `omg chat send` does.",
        risk: "write",
        ai: true,
        scope: "project",
        experimental: true,
        positional: ["item", "text"],
        input: Type.Object({
          item: Type.String({ pattern: "^[0-9]+$", description: "Your message's number, as `omg chat show` lists it" }),
          text: Type.Optional(Type.String({ minLength: 1, description: "The message as it should be now; sent again as it was when absent" })),
          conflicts: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("overwrite")], { description: "For files changed since a turn: keep them as they are, or overwrite them" })),
          agent: agentInput,
          plan: Type.Optional(Type.Boolean({ description: "Run in plan mode (true) or normal mode (false); keeps the original message's mode when absent" })),
          model: modelInput,
          effort: effortInput,
          speed: speedInput,
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const switching = Boolean(input.agent && input.agent !== chat.meta.agent);
          const targetAgent = input.agent ?? chat.meta.agent;
          checkTurnOptions(targetAgent, {
            plan: input.plan,
            model: input.model ?? (switching ? undefined : chat.meta.model ?? undefined),
            effort: input.effort,
            speed: input.speed,
          });
          const turn = await chats.edit(chat, input.item, input.text, input.conflicts, (message) => call.progress(message), call.signal, {
            ...(input.agent ? { agent: input.agent } : {}),
            ...(input.plan !== undefined ? { plan: input.plan } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.speed ? { speed: input.speed } : {}),
          });
          const agent = titleOf(chat.meta.agent);
          const said = turn.items.filter((item) => item.kind !== "user").map((item) => describeItem(item, agent, titleOf));
          if (turn.error && !turn.items.some((item) => item.kind === "agent" && item.text.trim())) throw new EngineError("failed", turn.error, { next: `omg chat show --chat ${chat.meta.id}` });
          return { text: said.length ? said.join("\n") : `${agent} said nothing.`, data: { chat: chat.summary(), items: turn.items } };
        },
      }),
      defineEntry({
        name: "chat_branch",
        command: ["chat", "branch"],
        agents: false,
        summary: "Start a new chat from a chat's conversation up to the end of one turn",
        description: "The new chat has the messages through the turn the item is in (the latest turn by default) and its agent carries on from there; this chat and the project's files stay as they are.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["item"],
        input: Type.Object({
          item: Type.Optional(Type.String({ pattern: "^[0-9]+$", description: "Any item of the turn to branch after, as `omg chat show` lists it" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const folded = foldedItems(chat.items.values());
          const item = input.item ?? [...chat.items.values()].findLast((each) => !folded.has(each.id))?.id ?? "1";
          const branched = chats.branch(chat, item);
          return { text: `Started chat ${branched.meta.id}: ${branched.meta.title}`, data: { chat: branched.summary() } };
        },
      }),
      defineEntry({
        name: "chat_later",
        command: ["chat", "later"],
        agents: false,
        summary: "Send a message to a chat later: at a time, or once the agent's usage limit resets",
        description:
          "when: 30m, 2h, 1d (a plain number is hours) or 02:30 (its next time on this computer's clock), or limit: once the usage limit the agent reported resets. The engine keeps running while messages wait. One that comes due while the engine is stopped isn't sent by itself: `omg chat show` lists it as missed, to send or take out (`omg chat unschedule`). Without text it says to continue where it left off.",
        risk: "write",
        ai: true,
        scope: "project",
        experimental: true,
        positional: ["when", "text"],
        input: Type.Object({
          when: Type.String({ minLength: 1, maxLength: 20, description: "30m, 2h, 1d, 02:30, or limit" }),
          text: Type.Optional(Type.String({ minLength: 1, description: "The message; to continue where it left off by default" })),
          chat: chatInput,
          panel: panelInput,
          agent: agentInput,
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          const found = input.chat === undefined && (input.agent !== undefined || input.panel !== undefined) ? undefined : chats.find(root, input.chat);
          if (found && input.panel !== undefined && found.meta.panel !== input.panel) {
            throw new EngineError("unauthorized", `Chat ${found.meta.id} does not belong to panel ${input.panel}.`);
          }
          const chat = found ?? chats.start(root, { agent: input.agent, ...(input.panel ? { panel: input.panel } : {}) });
          const { at, afterLimit } = laterTime(input.when, Date.now(), () => (isOwnModel(chat.meta.model ?? undefined) ? undefined : chats.limitAt(chat.meta.agent)));
          const item = later.add(chat.project, chat.meta.id, input.text?.trim() || CONTINUE, at, afterLimit);
          return { text: `${describeLater(item)} (omg chat unschedule ${item.id} takes it out)`, data: { later: item, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_unschedule",
        command: ["chat", "unschedule"],
        agents: false,
        summary: "Take out a message set to go later",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({ id: Type.String({ pattern: "^l[0-9a-f]+$", description: "The scheduled message, as `omg chat show` lists it (l…)" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const gone = later.remove(chat.project, chat.meta.id, input.id);
          return { text: `Took out ${gone.id}: ${oneLine(gone.text, TITLE_LENGTH)}`, data: { later: gone } };
        },
      }),
      defineEntry({
        name: "chat_unqueue",
        command: ["chat", "unqueue"],
        agents: false,
        summary: "Take a queued message out before it is sent",
        description: "A message sent while the agent is busy waits in the chat's queue (`omg chat show` lists it as [q1]) and goes when the turn ends. Taken out, it isn't sent; its `omg chat send` ends.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({ id: Type.String({ pattern: "^q[0-9]+$", description: "The queued message, as `omg chat show` lists it (q1)" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const gone = chats.unqueue(chat, input.id);
          return { text: `Took ${gone.id} out of the queue: ${oneLine(gone.text, TITLE_LENGTH)}`, data: { queued: gone, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_send_now",
        command: ["chat", "send-now"],
        agents: false,
        summary: "Send a queued message now: steer into the active turn when supported (Codex, Pi), else stop the turn and send it next",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["id"],
        input: Type.Object({
          id: Type.String({ pattern: "^q[0-9]+$", description: "The queued message, as `omg chat show` lists it (q1)" }),
          delivery: Type.Optional(
            Type.Union([Type.Literal("steer"), Type.Literal("interrupt")], {
              description: '"steer" injects into the active turn when supported without stopping (keeps it queued if unavailable); "interrupt" stops the active turn and sends next; omitted steers when supported else stops and sends',
            }),
          ),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const { queued: moved, steered } = await chats.sendNow(chat, input.id, input.delivery);
          const text = steered
            ? `Sent ${moved.id} into the turn: the agent reads it after its current step.`
            : input.delivery === "steer"
              ? `${moved.id} stayed in the queue: the turn could not take a mid-turn steer.`
              : `Stopping the turn; ${moved.id} goes next.`;
          return { text, data: { queued: moved, steered, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_mode",
        command: ["chat", "mode"],
        agents: false,
        summary: "Show or set a chat's permission mode: ask, accept-edits, auto, or bypass",
        description:
          "Maps onto each agent's native permission/sandbox mode. `ask` prompts for edits and commands, `accept-edits` auto-approves in-project edits, `auto` approves commands and spending while still asking on publishing, and `bypass` auto-approves operations including publishing (explicit human confirmations still apply).",
        risk: "write",
        scope: "project",
        positional: ["mode"],
        input: Type.Object({
          mode: Type.Optional(Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("bypass")], { description: "ask, accept-edits, auto, or bypass" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          if (input.mode) chats.setMode(chat, input.mode as ChatPermissionMode);
          const mode = permissionOf(chat.meta);
          return { text: `Chat ${chat.meta.id} permission mode: ${mode}.`, data: { mode, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_permissions",
        command: ["chat", "permissions"],
        agents: false,
        summary: "List or clear project-scoped always-allow rules kept by the engine",
        risk: "write",
        scope: "project",
        input: Type.Object({
          clear: Type.Optional(Type.Boolean({ description: "Clear all saved always-allow rules for this project" })),
        }),
        async run(input, call) {
          const root = await project(call.cwd);
          if (input.clear) {
            chats.clearProjectPermissions(root);
            return { text: "Cleared saved always-allow rules for this project.", data: { rules: [] } };
          }
          const rules = chats.projectPermissions(root);
          return { text: rules.length ? rules.join("\n") : "No saved always-allow rules for this project.", data: { rules } };
        },
      }),
      defineEntry({
        name: "chat_auto",
        command: ["chat", "auto"],
        agents: false,
        summary: "Turn auto on or off: the chat answers its agent's questions and spending yes by itself; publishing still asks",
        description: "In auto, what the agent asks to do (run a command, change files) and the OhMyGame tools it runs that spend go ahead without a question; open questions are answered yes when it turns on. Sharing and publishing still ask. New chats start as the chat.auto setting says.",
        risk: "write",
        scope: "project",
        positional: ["state"],
        input: Type.Object({ state: Type.Union([Type.Literal("on"), Type.Literal("off")], { description: "on or off" }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          chats.setAuto(chat, input.state === "on");
          return { text: input.state === "on" ? `Chat ${chat.meta.id} is in auto: its agent's questions and spending are answered yes; publishing still asks.` : `Chat ${chat.meta.id} asks again.`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_rename",
        command: ["chat", "rename"],
        agents: false,
        summary: "Rename a chat",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["title"],
        input: Type.Object({ title: Type.String({ minLength: 1, maxLength: 200, description: `The chat's new name (up to ${TITLE_LENGTH} characters are kept)` }), chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          chats.rename(chat, input.title);
          return { text: `Renamed chat ${chat.meta.id}: ${chat.meta.title}`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_archive",
        command: ["chat", "archive"],
        agents: false,
        summary: "Archive a chat: out of the list, its agent closed; or bring one back",
        description: "The record stays in .ohmygame/chats/ (`omg chat list --archived` lists them). Sending a message to an archived chat brings it back too. Not while its agent works.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput, restore: Type.Optional(Type.Boolean({ description: "Bring the archived chat back instead" })) }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          await chats.archive(chat, !input.restore);
          return { text: input.restore ? `Brought back chat ${chat.meta.id}: ${chat.meta.title || "(no messages)"}` : `Archived chat ${chat.meta.id}: ${chat.meta.title || "(no messages)"} (omg chat archive --restore --chat ${chat.meta.id} brings it back)`, data: { chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_delete",
        command: ["chat", "delete"],
        agents: false,
        summary: "Delete an archived chat for good",
        description: "Its record in .ohmygame/chats/ and its scheduled messages go; the project's files and the agent's own session files (Claude Code's, Codex's, Pi's) stay. Only an archived chat: `omg chat archive` first.",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: Type.String({ pattern: "^[a-z0-9]+$", description: "Which archived chat (see `omg chat list --archived`)" }) }),
        async preview(input, call) {
          const chat = await named(call.cwd, input.chat);
          if (!chat.meta.archived) throw new EngineError("conflict", "Only an archived chat can be deleted; archive it first.", { next: `omg chat archive --chat ${chat.meta.id}` });
          return { text: `Delete chat ${chat.meta.id} for good: ${chat.meta.title || "(no messages)"}, ${chat.items.size} items. It can't be brought back.`, data: { chat: chat.summary() } };
        },
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          await chats.delete(chat);
          later.drop(chat.project, chat.meta.id);
          return { text: `Deleted chat ${chat.meta.id}.`, data: { deleted: chat.meta.id } };
        },
      }),
      defineEntry({
        name: "chat_instructions",
        command: ["chat", "instructions"],
        agents: false,
        summary: "Show what OhMyGame tells a chat's agent: its instructions, yours, and the Skills and MCP servers it gets",
        description: "The agent's own system prompt isn't included: Claude Code, Codex and Pi keep it themselves. Your instructions for every agent are the chat.instructions setting.",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const shown = chats.instructions(chat);
          const text = [
            `OhMyGame's instructions for ${shown.agent}:\n${shown.instructions ?? "(none)"}`,
            `Yours (chat.instructions):\n${shown.own ?? "(none)"}`,
            `Skills: ${shown.skills.join(", ") || "none"}`,
            `MCP servers: ${shown.mcp.join(", ") || "none"}`,
          ].join("\n\n");
          return { text, data: shown };
        },
      }),
      defineEntry({
        name: "chat_stop",
        command: ["chat", "stop"],
        agents: false,
        summary: "Stop what a chat's agent is doing",
        risk: "write",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const stopped = chats.stop(chat);
          return { text: stopped ? `Stopping chat ${chat.meta.id}.` : `Chat ${chat.meta.id} wasn't doing anything.`, data: { stopped, chat: chat.summary() } };
        },
      }),
      defineEntry({
        name: "chat_answer",
        command: ["chat", "answer"],
        agents: false,
        summary: "Answer a chat agent's question: yes, always or no, or its questions with choices",
        description:
          "A yes-or-no question (`?` in `omg chat show`) takes yes, always (don't ask again for this) or no. Questions with choices take --answers, a JSON object from each question's id (as `omg chat show` lists them; 0 when there is one) to a list of its options' labels, or the person's own words where the question takes them, e.g. --answers '{\"0\":[\"Pixel art\"]}'; or --skip to tell the agent they weren't answered.",
        risk: "write",
        scope: "project",
        experimental: true,
        positional: ["question", "answer"],
        input: Type.Object({
          question: Type.String({ pattern: "^[0-9]+$", description: "The question's number, as `omg chat show` lists it" }),
          answer: Type.Optional(Type.Union([Type.Literal("yes"), Type.Literal("always"), Type.Literal("no")], { description: "For a yes-or-no question: yes, always (don't ask again for this), or no" })),
          answers: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String({ maxLength: 4000 }), { maxItems: 20 }), { description: "For questions with choices: each question's id to the labels picked or the person's own words" })),
          skip: Type.Boolean({ default: false, description: "For questions with choices: skip them" }),
          hold: Type.Boolean({ default: false, description: "For questions with choices: don't take the recommended answers by themselves (chat.answerAfter); answer later" }),
          chat: chatInput,
        }),
        async run(input, call) {
          if (call.chat) throw new EngineError("unauthorized", "Only the person answers questions in a chat; an agent in one can't.");
          const chat = await named(call.cwd, input.chat);
          if (input.hold) {
            if (chat.items.get(input.question)?.kind !== "questions") throw new EngineError("invalid_input", `${input.question} isn't questions with choices.`);
            return { text: "Waiting for your answers.", data: { item: chats.holdQuestions(chat, input.question) } };
          }
          if (chat.items.get(input.question)?.kind === "questions") {
            if (input.answer || (input.answers ? input.skip : !input.skip)) throw new EngineError("invalid_input", `${input.question} is questions with choices: give --answers or --skip.`);
            const item = chats.answerQuestions(chat, input.question, input.skip ? undefined : { ...input.answers });
            return { text: input.skip ? "Skipped the questions." : "Answered the questions.", data: { item } };
          }
          if (!input.answer) throw new EngineError("invalid_input", "Answer yes, always or no.");
          const item = chats.answer(chat, input.question, input.answer);
          return { text: `Answered ${input.answer}: ${item.kind === "confirm" ? item.title : ""}`, data: { item } };
        },
      }),
      ...(["undo", "redo"] as const).map((direction) =>
        defineEntry({
          name: `chat_${direction}`,
          command: ["chat", direction],
          agents: false,
          summary: direction === "undo" ? "Put back the project files a chat turn changed" : "Put a turn's file changes back after undoing them",
          description:
            direction === "undo"
              ? "Each turn that changed files ends with a changes item (`omg chat show` lists it as ~ [<id>]). Undo puts those files back as they were before the turn. A file changed again since is a conflict: nothing changes until you choose --conflicts keep (leave those files) or overwrite."
              : "Puts the files of a turn undone with `omg chat undo` back as the turn left them. Files changed since the undo are conflicts, as for undo.",
          risk: "write",
          scope: "project",
          experimental: true,
          positional: ["item"],
          input: Type.Object({
            item: Type.String({ pattern: "^[0-9]+$", description: "The changes item's number, as `omg chat show` lists it" }),
            conflicts: Type.Optional(Type.Union([Type.Literal("keep"), Type.Literal("overwrite")], { description: "For files changed since: keep them as they are, or overwrite them" })),
            chat: chatInput,
          }),
          async run(input, call) {
            const chat = await named(call.cwd, input.chat);
            const { item, changed, kept } = await chats.undo(chat, input.item, direction, input.conflicts);
            const done = direction === "undo" ? "Put back" : "Redid";
            const text = [
              changed.length ? `${done} ${changed.length === 1 ? "1 file" : `${changed.length} files`}: ${changed.join(", ")}` : "Nothing to change: the files are already that way.",
              ...(kept.length ? [`Kept as they are: ${kept.join(", ")}`] : []),
            ].join("\n");
            return { text, data: { item, changed, kept } };
          },
        }),
      ),
      defineEntry({
        name: "file_history",
        command: ["file", "history"],
        agents: false,
        summary: "Show the project's file history: the turns whose file changes can be undone, and the disk they take",
        description: "Every chat turn that changed files is kept so it can be undone, until you clear that time's history (`omg file history-clear`) or the files.historyDays setting clears it. With --before, also what clearing would take.",
        risk: "read",
        scope: "project",
        input: Type.Object({ before: Type.Optional(beforeInput) }),
        async run(input, call) {
          const root = await project(call.cwd);
          const cutoff = input.before === undefined ? undefined : cutoffOf(input.before);
          const kept = await history(root, cutoff);
          const lines = [kept.turns ? `${kept.turns} turn${kept.turns === 1 ? "" : "s"} kept, ${formatBytes(kept.bytes)}, since ${localTime(kept.oldest!)}` : `No turns kept${kept.bytes ? ` (${formatBytes(kept.bytes)} of files no turn uses)` : ""}.`];
          if (kept.clearable && cutoff !== undefined) lines.push(`Clearing before ${localTime(new Date(cutoff).toISOString())}: ${describeClear(kept.clearable)}`);
          return { text: lines.join("\n"), data: kept };
        },
      }),
      defineEntry({
        name: "file_history_clear",
        command: ["file", "history-clear"],
        agents: false,
        summary: "Clear the project's file history from before a time: those turns can no longer be undone",
        description: "Your files and chats stay as they are. Not while an agent works in the project.",
        risk: "write",
        scope: "project",
        positional: ["before"],
        input: Type.Object({ before: beforeInput }),
        async preview(input, call) {
          const cutoff = cutoffOf(input.before);
          const { clearable } = await history(await project(call.cwd), cutoff);
          return { text: `Clear the file history from before ${localTime(new Date(cutoff).toISOString())}: ${describeClear(clearable!)} This can't be undone.`, data: { before: new Date(cutoff).toISOString(), ...clearable } };
        },
        async run(input, call) {
          const cutoff = cutoffOf(input.before);
          const cleared = await chats.clearHistory(await project(call.cwd), cutoff);
          return { text: `Cleared the file history: ${describeClear(cleared)}`, data: { before: new Date(cutoff).toISOString(), ...cleared } };
        },
      }),
      defineEntry({
        name: "chat_diff",
        command: ["chat", "diff"],
        agents: false,
        summary: "Show what a chat turn changed in the project's files, line by line",
        description:
          "The turn's changes item (`omg chat show` lists it as ~ [<id>]; the chat's latest by default), as a unified diff of each file or of the one named, from the contents kept when the turn ran: what the turn did, not what the files are now. A binary file, or one over 1 MB, is told in sizes only; past 2,000 lines a file's diff is cut short.",
        risk: "read",
        scope: "project",
        experimental: true,
        positional: ["item", "file"],
        input: Type.Object({
          item: Type.Optional(Type.String({ pattern: "^[0-9]+$", description: "The changes item's number; the chat's latest by default" })),
          file: Type.Optional(Type.String({ minLength: 1, description: "Only this file, as the changes item names it" })),
          chat: chatInput,
        }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const item = input.item ? chat.items.get(input.item) : [...chat.items.values()].findLast((each) => each.kind === "changes");
          if (item?.kind !== "changes")
            throw new EngineError("not_found", input.item ? `Chat ${chat.meta.id} has no file changes ${input.item}; \`omg chat show\` lists them.` : `Chat ${chat.meta.id} hasn't changed any files yet.`);
          const file = input.file ? { path: input.file, recordedChange: item.files.find((entry) => entry.path === input.file)?.change } : undefined;
          const files = await checkpointDiff(chat.project, item.checkpoint, file);
          const size = (bytes: number | undefined) => (bytes === undefined ? "nothing" : formatBytes(bytes));
          const describe = (file: FileDiff) => {
            if (file.change === "renamed") return `Renamed ${file.from} → ${file.path} (unchanged, ${size(file.bytes.after)})`;
            if (file.binary || file.large) return `${file.binary ? "Binary file" : "Large file"} ${file.path} ${file.change}: ${size(file.bytes.before)} → ${size(file.bytes.after)}`;
            if (!file.hunks?.length) return `${file.path} ${file.change}: ${file.bytes.before === 0 || file.bytes.after === 0 ? "empty" : "only line endings differ"}`;
            return unified(file.path, file.change, file.hunks) + (file.clipped ? `\n… cut short: ${file.added} lines added and ${file.removed} removed in all` : "");
          };
          const head = `Changes [${item.id}]: ${files.reduce((total, file) => total + file.added, 0)} lines added, ${files.reduce((total, file) => total + file.removed, 0)} removed in ${files.length === 1 ? "1 file" : `${files.length} files`}${item.undone ? " (undone since)" : ""}`;
          return { text: [head, ...files.map(describe)].join("\n\n"), data: { item: item.id, files } };
        },
      }),
      defineEntry({
        name: "chat_show",
        command: ["chat", "show"],
        agents: false,
        summary: "Show a chat: messages, tool calls and questions",
        risk: "read",
        scope: "project",
        experimental: true,
        input: Type.Object({ chat: chatInput }),
        async run(input, call) {
          const chat = await named(call.cwd, input.chat);
          const agent = titleOf(chat.meta.agent);
          const cursor = context.eventCursor?.();
          const said = speakers(chat.items.values(), chat.meta.agent);
          const items = snapshotChatItems(chat);
          const head = `Chat ${chat.meta.id} with ${agent} (${chat.status})${chat.meta.title ? `: ${chat.meta.title}` : ""}`;
          // What a chat went back from is left out of the text; `data.items` has it, `data.folded` says which.
          const folded = foldedItems(items);
          const usage = chatUsage(items);
          const queued = chat.visibleQueue().map((waiting) => `Queued [${waiting.id}]: ${oneLine(waiting.text, TITLE_LENGTH)}`);
          const scheduled = later.list(chat.project, chat.meta.id);
          const foot = [...queued, ...scheduled.map(describeLater), ...(usage ? [`Used ${describeUsage(usage)}, over ${usage.turns} turn${usage.turns === 1 ? "" : "s"} that reported it.`] : [])];
          return { text: [head, ...items.filter((item) => !folded.has(item.id)).map((item) => describeItem(item, titleOf(said(item.id)), titleOf)), ...foot].join("\n"), data: { chat: chat.summary(), items, folded: [...folded], later: scheduled, ...(usage ? { usage } : {}), ...(cursor ? { boot: cursor.boot, event: cursor.latest } : {}) } };
        },
      }),
      defineEntry({
        name: "chat_export",
        command: ["chat", "export"],
        agents: false,
        summary: "Export a chat transcript as Markdown or JSON for review and sharing",
        description:
          "Exports a chat with timestamps, tool calls and results, errors, agents/models, and token/context usage, with secrets redacted. Defaults to Markdown printed to stdout; pass --format json for structured JSON, --scope messages|user|agent to filter who is included, --include-folded to include earlier retried/edited branches in Markdown, or a file path to write directly to disk (local only, never overwriting an existing file).",
        risk: "read",
        scope: "project",
        positional: ["file"],
        input: Type.Object({
          file: Type.Optional(Type.String({ minLength: 1, description: "Optional output file path (not replaced if it exists); prints to stdout when omitted" })),
          chat: chatInput,
          format: Type.Union([Type.Literal("markdown"), Type.Literal("json")], { default: "markdown", description: "Output format: markdown (default) or json" }),
          scope: Type.Union([Type.Literal("all"), Type.Literal("messages"), Type.Literal("user"), Type.Literal("agent")], {
            default: "all",
            description: "What to include: all (default, with tools and usage), messages (user and agent only), user (user messages only), or agent (agent replies only)",
          }),
          includeFolded: Type.Boolean({ default: false, description: "Include folded attempts from earlier edits or retries in Markdown (JSON always keeps them)" }),
        }),
        async run(input, call) {
          if (input.file) requireLocal(call);
          const chat = await named(call.cwd, input.chat);
          const projectTitle = await chosenTitle(chat.project).catch(() => undefined);
          const projectName = projectTitle && projectTitle !== UNTITLED_PROJECT ? projectTitle : path.basename(chat.project);
          const exported = exportChat({
            chat: chat.summary(),
            items: snapshotChatItems(chat),
            projectName,
            permission: permissionOf(chat.meta),
            titleOf,
            format: input.format,
            scope: input.scope,
            includeFolded: input.includeFolded,
          });
          if (input.file) {
            const out = path.resolve(call.cwd ?? process.cwd(), expandTilde(input.file));
            const problem = nameProblem(path.basename(out));
            if (problem) throw new EngineError("invalid_input", `${path.basename(out)} can't be a file name; ${problem}.`);
            await mkdir(path.dirname(out), { recursive: true });
            await writeFile(out, exported.content, { encoding: "utf8", flag: "wx" }).catch((cause: NodeJS.ErrnoException) => {
              if (cause.code === "EEXIST") throw new EngineError("conflict", `${out} is already there; give another name.`);
              throw cause;
            });
            return {
              text: `Exported chat ${chat.meta.id} to ${out} (${exported.format}, ${formatBytes(exported.bytes)}).`,
              data: { file: out, format: exported.format, scope: exported.scope, filename: exported.filename, mimeType: exported.mimeType, bytes: exported.bytes, summary: exported.summary },
              files: [out],
            };
          }
          return {
            text: exported.content,
            data: exported,
          };
        },
      }),
    );
    return {
      activeChats: () => chats.active(),
      closing: () => chats.closing(),
      stop: () => {
        later.stop();
        return chats.close();
      },
    };
  };
}
