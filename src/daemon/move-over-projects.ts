import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { ZipFile } from "yazl";
import type {
  PlanState,
  ProjectAppearance,
  ProjectState,
  PublicationState,
  ThreadItem,
} from "../shared/contracts.js";
import type { MoveOverBackupResult, MoveOverGuideResult } from "../shared/move-over.js";
import { conversationItems } from "./agent.js";
import { compressArchiveFile } from "./archive-compression.js";
import { isDesignCanvasFile } from "./canvas-files.js";
import {
  NATIVE_REASONING_ENTRY,
  savedConversationReasoningLevel,
  sessionDirectory,
} from "./conversations.js";
import { readJson, writeAtomicText } from "./move-over-settings.js";
import { replaceFile } from "./replace-file.js";

/** Project details needed when migrating projects, chats, metadata, and backups to Beta 6. */
export interface MoveOverProjectInput {
  id: string;
  name: string;
  type: string;
  workspacePath: string;
  storagePath?: string;
  publication?: PublicationState;
  appearance?: ProjectAppearance;
  pluginType?: { id: string; plugin?: string };
}

/** Legacy v2 plugin that cannot be mapped directly to an official Beta 6 v3 plugin. */
export interface UnmigratedPluginInput {
  id: string;
  root?: string;
  reason: string;
}

/** Legacy official plugin names mapped to their Beta 6 v3 plugin names. */
export const OFFICIAL_V3_PLUGINS: Record<string, string> = {
  godot: "godot",
  unity: "unity",
  "unreal-engine": "unreal",
  "cocos-creator": "cocos-creator",
  blender: "blender",
  aseprite: "aseprite",
  tiled: "tiled",
  "taptap-maker": "taptap-maker",
  "wechat-minigame": "wechat-minigame",
  "douyin-minigame": "douyin-minigame",
  "bilibili-minigame": "bilibili-minigame",
  "pixel-sprites": "pixel-sprites",
  sketchfab: "sketchfab",
};

const OFFICIAL_V3_PLUGIN_VALUES = new Set(Object.values(OFFICIAL_V3_PLUGINS));
const VALID_V3_PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const MAX_PROJECT_TITLE = 60;
const CHAT_TITLE_MAX_LENGTH = 80;
const TOOL_DETAIL_MAX_LENGTH = 500;
const HANDOFF_CHARS = 30_000;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const DEFAULT_CLOUD_URL = "https://ohmygame.ai";

const EXCLUDED_PROJECT_ARCHIVE_DIRS = new Set(["node_modules", ".git"]);
const EXCLUDED_PLUGIN_ARCHIVE_DIRS = new Set(["node_modules"]);

type JsonRecord = Record<string, unknown>;

type Beta6ChatItem = { id: string; at: string } & (
  | { kind: "user"; text: string; images?: string[] }
  | { kind: "agent"; text: string }
  | { kind: "plan"; text: string }
  | { kind: "tool"; title: string; detail?: string; status: "done" | "failed" }
  | { kind: "note"; text: string; about?: "error" }
);

interface ParsedLegacySession {
  sessionId: string;
  title: string;
  createdAt: string;
  archived: boolean;
  manager: SessionManager;
  items: ThreadItem[];
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeAtomicJson(destination: string, value: unknown): Promise<void> {
  return writeAtomicText(destination, `${JSON.stringify(value, null, 2)}\n`);
}

function truncateText(text: string, maxLength: number): string {
  const chars = [...text];
  if (chars.length <= maxLength) return text;
  return `${chars.slice(0, Math.max(0, maxLength - 3)).join("").trimEnd()}...`;
}

function normalizeTitle(value: string, maxLength = CHAT_TITLE_MAX_LENGTH): string {
  return truncateText(value.replace(/\s+/g, " ").trim(), maxLength);
}

function safeSegment(raw: string, fallback: string): string {
  // oxlint-disable-next-line no-control-regex -- strip control characters invalid in file paths
  const cleaned = raw.replace(/[\\/<>:"|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").replace(/^\.+/, "").replace(/\.+$/, "").trim().slice(0, 80);
  if (!cleaned) return fallback;
  return WINDOWS_RESERVED_NAME.test(cleaned) ? `${cleaned}-item` : cleaned;
}

function documentSlug(raw: string): string {
  const cleaned = [...raw.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "")]
    .slice(0, 60)
    .join("")
    .replace(/-+$/, "");
  if (!cleaned) return "design";
  return WINDOWS_RESERVED_NAME.test(cleaned) ? `${cleaned}-doc` : cleaned;
}

function validIso(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/** A folder from a project's name, free in `parent`. */
export function freeFolder(parent: string, name: string): string {
  // oxlint-disable-next-line no-control-regex -- control characters can't be in a folder's name
  const base = name.replace(/[\\/<>:"|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").replace(/^\.+/, "").trim().slice(0, 80) || "Untitled project";
  for (let number = 1; ; number++) {
    const candidate = path.join(parent, number === 1 ? base : `${base} ${number}`);
    // Not a folder of that name, nor one a stopped copy left: neither is ours to fill.
    if (!existsSync(candidate) && !existsSync(`${candidate}.moving`)) return candidate;
  }
}

/**
 * Migrates a legacy `canvas/` workspace into Beta 6's layout (PR #1676):
 * - Extracts `canvas/documents/*.md` into `<root>/docs/<slug>.md` with relative link depth adjusted (`](../../` -> `](../`).
 * - Strips `documents` and `mainDocumentId` from `index.json`.
 * - Rewrites `document` board nodes from `data.documentId` to `data.path`.
 * - Atomically places the migrated canvas into `<root>/.ohmygame/canvas`.
 * - When `move` is true, cleans up migrated design files from `canvas/` while leaving any game files untouched.
 */
export async function moveProjectCanvas(root: string, move: boolean): Promise<{ designDoc?: string }> {
  const canvas = path.join(root, "canvas");
  const kept = path.join(root, ".ohmygame", "canvas");
  const indexPath = path.join(canvas, "index.json");
  if (!existsSync(indexPath) || existsSync(kept)) return {};

  const indexRaw = await readFile(indexPath, "utf8");
  const parsedIndex = JSON.parse(indexRaw) as unknown;
  if (!isRecord(parsedIndex)) {
    throw new Error("canvas/index.json is not a valid JSON object");
  }

  const files: string[] = [];
  for (const entry of await readdir(canvas, { withFileTypes: true })) {
    if (entry.isFile() && isDesignCanvasFile(["canvas", entry.name])) {
      files.push(entry.name);
    } else if (entry.isDirectory()) {
      for (const inner of await readdir(path.join(canvas, entry.name), { withFileTypes: true })) {
        if (inner.isFile() && isDesignCanvasFile(["canvas", entry.name, inner.name])) {
          files.push(`${entry.name}/${inner.name}`);
        }
      }
    }
  }

  const docFiles = files.filter((file) => file.startsWith("documents/"));
  const otherFiles = files.filter((file) => !file.startsWith("documents/"));

  const docsDir = path.join(root, "docs");
  const docMap = new Map<string, string>();
  const usedNames = new Set<string>();

  const diskDocs = new Map<string, string>();
  for (const file of docFiles) {
    diskDocs.set(path.basename(file, ".md"), file);
  }

  const orderedDocs: Array<{ id: string; title?: string; file: string }> = [];
  const rawIndexDocs = Array.isArray(parsedIndex.documents) ? parsedIndex.documents : [];
  for (const entry of rawIndexDocs) {
    if (!isRecord(entry) || typeof entry.id !== "string") continue;
    const file = diskDocs.get(entry.id);
    if (!file) continue;
    orderedDocs.push({
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : undefined,
      file,
    });
    diskDocs.delete(entry.id);
  }
  for (const stem of [...diskDocs.keys()].sort((a, b) => a.localeCompare(b))) {
    orderedDocs.push({ id: stem, file: diskDocs.get(stem)! });
  }

  if (orderedDocs.length > 0) {
    await mkdir(docsDir, { recursive: true });
    for (const doc of orderedDocs) {
      const sourcePath = path.join(canvas, ...doc.file.split("/"));
      const markdown = (await readFile(sourcePath, "utf8")).replaceAll("](../../", "](../");

      const slug = documentSlug(doc.title?.trim() || doc.id);
      let chosen = `${slug}.md`;
      let reused = false;
      for (let suffix = 2; ; suffix++) {
        const candidatePath = path.join(docsDir, chosen);
        if (!usedNames.has(chosen.toLowerCase())) {
          if (!existsSync(candidatePath)) break;
          const existing = await readFile(candidatePath, "utf8").catch(() => undefined);
          if (existing === markdown) {
            reused = true;
            break;
          }
        }
        chosen = `${slug}-${suffix}.md`;
      }
      usedNames.add(chosen.toLowerCase());
      if (!reused) {
        await writeAtomicText(path.join(docsDir, chosen), markdown);
      }

      const relPosix = `docs/${chosen}`;
      docMap.set(doc.id, relPosix);
      docMap.set(path.basename(doc.file, ".md"), relPosix);
    }
  }

  const mainDocumentId = typeof parsedIndex.mainDocumentId === "string" ? parsedIndex.mainDocumentId : undefined;
  const designDoc = mainDocumentId ? docMap.get(mainDocumentId) : undefined;

  const building = `${kept}.moving`;
  await rm(building, { recursive: true, force: true });
  await mkdir(building, { recursive: true });

  try {
    for (const file of otherFiles) {
      const src = path.join(canvas, ...file.split("/"));
      const dst = path.join(building, ...file.split("/"));
      await mkdir(path.dirname(dst), { recursive: true });

      if (file === "index.json") {
        const sanitized: JsonRecord = { ...parsedIndex };
        delete sanitized.documents;
        delete sanitized.mainDocumentId;
        await writeFile(dst, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");
      } else if (file.startsWith("boards/") && file.endsWith(".json")) {
        let boardText: string | undefined;
        try {
          const board = JSON.parse(await readFile(src, "utf8")) as unknown;
          if (isRecord(board) && Array.isArray(board.nodes)) {
            for (const node of board.nodes) {
              if (!isRecord(node) || node.type !== "document") continue;
              const data = isRecord(node.data) ? { ...node.data } : {};
              const docId =
                typeof data.documentId === "string"
                  ? data.documentId
                  : typeof node.documentId === "string"
                    ? node.documentId
                    : undefined;
              const mappedPath = docId ? docMap.get(docId) : undefined;
              if (!mappedPath) continue;
              data.path = mappedPath;
              delete data.documentId;
              node.data = data;
              if ("documentId" in node) delete node.documentId;
            }
            boardText = `${JSON.stringify(board, null, 2)}\n`;
          }
        } catch {
          // Leave unparseable board files untouched via byte-for-byte copy below.
        }
        if (boardText !== undefined) await writeFile(dst, boardText, "utf8");
        else await copyFile(src, dst);
      } else {
        await copyFile(src, dst);
      }
    }

    await replaceFile(building, kept);
  } catch (cause) {
    await rm(building, { recursive: true, force: true }).catch(() => {});
    throw cause;
  }

  if (move) {
    for (const file of files) {
      await rm(path.join(canvas, ...file.split("/")), { force: true });
    }
    const subdirs = [...new Set(files.flatMap((file) => (file.includes("/") ? [file.split("/")[0]!] : [])))];
    for (const folder of subdirs) {
      await rmdir(path.join(canvas, folder)).catch(() => {});
    }
    await rmdir(canvas).catch(() => {});
  }

  return designDoc ? { designDoc } : {};
}

function mapOfficialPlugin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const colon = trimmed.lastIndexOf(":");
  const pluginId = colon > 0 ? trimmed.slice(0, colon) : trimmed;
  if (pluginId.includes("/")) {
    const [publisher, name] = pluginId.split("/");
    if (!publisher || !name || publisher.toLowerCase() !== "ohmygame") return undefined;
    return OFFICIAL_V3_PLUGINS[name];
  }
  return OFFICIAL_V3_PLUGINS[pluginId];
}

function normalizeProjectTitle(raw: string): string | undefined {
  const cleaned = [...raw.replace(/[\p{Cc}\p{Cf}]/gu, "").trim()].slice(0, MAX_PROJECT_TITLE).join("").trim();
  return cleaned || undefined;
}

/**
 * Syncs project metadata into `<root>/ohmygame.json` and migrates cloud share state into `<root>/.ohmygame/share.json`.
 * Preserves existing manifest fields and returns the list of official Beta 6 v3 plugin names referenced by the project.
 */
export async function syncProjectMetadata(
  root: string,
  project: MoveOverProjectInput,
  designDoc?: string,
  options?: { cloudUrl?: string; publisherId?: string },
): Promise<string[]> {
  const manifestPath = path.join(root, "ohmygame.json");
  const existed = existsSync(manifestPath);
  const manifest: JsonRecord = existed ? ((await readJson(manifestPath)) ?? {}) : {};
  const before = JSON.stringify(manifest);

  if (!(typeof manifest.title === "string" && manifest.title.trim())) {
    const title = normalizeProjectTitle(project.name);
    if (title) manifest.title = title;
  }

  if (designDoc && !(typeof manifest.design === "string" && manifest.design.trim())) {
    manifest.design = designDoc;
  }

  const appearance = project.appearance;
  if (manifest.cover === undefined && appearance?.cover !== "template") {
    if (existsSync(path.join(root, ".ohmygame", "cover.webp"))) {
      manifest.cover = ".ohmygame/cover.webp";
    } else if (existsSync(path.join(root, ".ohmygame", "cover-frozen.webp"))) {
      manifest.cover = ".ohmygame/cover-frozen.webp";
    }
  }
  if (manifest.icon === undefined && appearance?.logo === true && existsSync(path.join(root, ".ohmygame", "logo.webp"))) {
    manifest.icon = ".ohmygame/logo.webp";
  }
  if (manifest.symbol === undefined && (appearance?.icon !== undefined || appearance?.tone !== undefined)) {
    const symbol: { icon?: string; tone?: number } = {};
    if (typeof appearance.icon === "string" && appearance.icon.trim()) symbol.icon = appearance.icon.trim();
    if (typeof appearance.tone === "number" && Number.isInteger(appearance.tone) && appearance.tone >= 0 && appearance.tone < 4) {
      symbol.tone = appearance.tone;
    }
    if (Object.keys(symbol).length > 0) manifest.symbol = symbol;
  }

  const normalizedPlugins: string[] = [];
  const seenPlugins = new Set<string>();
  const officialPlugins: string[] = [];
  const seenOfficial = new Set<string>();

  const addPlugin = (name: string) => {
    if (!seenPlugins.has(name)) {
      seenPlugins.add(name);
      normalizedPlugins.push(name);
    }
    if (OFFICIAL_V3_PLUGIN_VALUES.has(name) && !seenOfficial.has(name)) {
      seenOfficial.add(name);
      officialPlugins.push(name);
    }
  };

  if (Array.isArray(manifest.plugins)) {
    for (const item of manifest.plugins) {
      if (typeof item !== "string") continue;
      const mapped = mapOfficialPlugin(item);
      if (mapped) addPlugin(mapped);
      else if (VALID_V3_PLUGIN_NAME.test(item.trim())) addPlugin(item.trim());
    }
  } else if (isRecord(manifest.plugins)) {
    for (const [key, value] of Object.entries(manifest.plugins)) {
      if (value === false) continue;
      const mapped = mapOfficialPlugin(key);
      if (mapped) addPlugin(mapped);
    }
  }

  const typeCandidates = [
    project.pluginType?.plugin,
    project.pluginType?.id,
    typeof manifest.type === "string" ? manifest.type : undefined,
    project.type === "godot-game" ? "godot" : undefined,
  ];
  for (const candidate of typeCandidates) {
    if (!candidate) continue;
    const mapped = mapOfficialPlugin(candidate);
    if (mapped) addPlugin(mapped);
  }

  if (Array.isArray(manifest.plugins)) {
    manifest.plugins = normalizedPlugins;
  } else if (isRecord(manifest.plugins)) {
    if (normalizedPlugins.length > 0) manifest.plugins = normalizedPlugins;
    else delete manifest.plugins;
  } else if (normalizedPlugins.length > 0) {
    manifest.plugins = normalizedPlugins;
  }

  if (!existed || JSON.stringify(manifest) !== before) {
    await writeAtomicJson(manifestPath, manifest);
  }

  const publication = project.publication;
  const shareUrl = publication?.pageUrl || publication?.playUrl;
  const sharePath = path.join(root, ".ohmygame", "share.json");
  const publisherId = options?.publisherId?.trim();
  if (publication?.gameId && shareUrl && publisherId && !existsSync(sharePath)) {
    const cloud = (options?.cloudUrl ?? process.env.OMG_CLOUD_URL ?? DEFAULT_CLOUD_URL).replace(/\/+$/, "");
    const title = publication.title?.trim() || project.name.trim() || path.basename(root);
    const description = publication.description?.trim();
    const name = publication.name?.trim();
    const sharedAt = validIso(publication.publishedAt) ?? new Date().toISOString();
    await writeAtomicJson(sharePath, {
      version: 1,
      cloud,
      publisherId,
      gameId: publication.gameId,
      title,
      ...(description ? { description } : {}),
      ...(name ? { name } : {}),
      url: shareUrl,
      sharedAt,
    });
  }

  return officialPlugins;
}

function formatPlanMarkdown(plan: PlanState): string {
  const parts: string[] = [];
  if (plan.explanation?.trim()) parts.push(plan.explanation.trim());
  const lines = plan.steps
    .filter((step) => step.step.trim().length > 0)
    .map((step) => {
      if (step.status === "completed") return `- [x] ${step.step.trim()}`;
      if (step.status === "in_progress") return `- [ ] ${step.step.trim()} *(in progress)*`;
      return `- [ ] ${step.step.trim()}`;
    });
  if (lines.length > 0) parts.push(lines.join("\n"));
  return parts.join("\n\n");
}

async function discoverLegacySessionFiles(project: MoveOverProjectInput): Promise<Array<{ file: string; archived: boolean }>> {
  const activeDir = sessionDirectory(project as ProjectState);
  const archivedDir = path.join(activeDir, "archived");
  const result: Array<{ file: string; archived: boolean }> = [];

  for (const [directory, archived] of [
    [activeDir, false],
    [archivedDir, true],
  ] as const) {
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names.filter((entry) => entry.endsWith(".jsonl")).sort((a, b) => a.localeCompare(b))) {
      result.push({ file: path.join(directory, name), archived });
    }
  }
  return result;
}

async function loadLegacySession(
  project: MoveOverProjectInput,
  file: string,
  archived: boolean,
): Promise<ParsedLegacySession | undefined> {
  const raw = await readFile(file, "utf8");
  const entries = parseSessionEntries(raw);
  if (entries[0]?.type !== "session") return undefined;

  const manager = SessionManager.inMemory(project.workspacePath, undefined, entries);
  const branch = manager.getBranch();
  const items = conversationItems(branch, true);
  const header = manager.getHeader();
  const createdAt = validIso(header?.timestamp) ?? new Date().toISOString();

  let sessionName = manager.getSessionName()?.trim();
  if (!sessionName) {
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index];
      if (entry?.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
        sessionName = entry.name.trim();
        break;
      }
    }
  }

  const firstUserItem = items.find(
    (item): item is Extract<ThreadItem, { type: "userMessage" }> => item.type === "userMessage" && item.text.trim().length > 0,
  );
  const title = normalizeTitle(sessionName || firstUserItem?.text || "") || "Untitled chat";

  return {
    sessionId: manager.getSessionId(),
    title,
    createdAt,
    archived,
    manager,
    items,
  };
}

function mapSessionAgentAndModel(manager: SessionManager): { agent: string; model?: string; effort?: string } {
  const sessionModel = manager.buildSessionContext().model;
  let agent = "pi";
  let model: string | undefined;

  if (sessionModel?.provider === "claude-code") {
    agent = "claude";
    model = sessionModel.modelId || undefined;
  } else if (sessionModel?.provider === "codex-cli") {
    agent = "codex";
    model = sessionModel.modelId || undefined;
  } else if (sessionModel?.provider === "opencode-cli") {
    agent = "opencode";
    model = sessionModel.modelId || undefined;
  } else if (sessionModel?.provider && sessionModel.modelId) {
    model = `${sessionModel.provider}/${sessionModel.modelId}`;
  }

  const branch = manager.getBranch();
  let nativeEffort: string | undefined;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry?.type !== "custom" || entry.customType !== NATIVE_REASONING_ENTRY) continue;
    const data = isRecord(entry.data) ? entry.data : undefined;
    if (data?.version !== 1 || typeof data.level !== "string" || !data.level.trim()) continue;
    if (sessionModel && (data.provider !== sessionModel.provider || data.model !== sessionModel.modelId)) continue;
    nativeEffort = data.level.trim();
    break;
  }

  const effort = nativeEffort ?? savedConversationReasoningLevel(manager);
  return {
    agent,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function buildHandoff(items: readonly Beta6ChatItem[]): string | undefined {
  let said = items
    .flatMap((item) => {
      if (item.kind === "user" && item.text.trim()) return [`Person: ${item.text}`];
      if (item.kind === "agent" && item.text.trim()) return [`Agent: ${item.text}`];
      return [];
    })
    .join("\n\n");
  if (!said) return undefined;
  if (said.length > HANDOFF_CHARS) said = `…${said.slice(-HANDOFF_CHARS)}`;
  return `\n\n(This chat was brought over from OhMyGame v5. What was said before this message, oldest first:\n\n${said}\n\nLook at the project's files to see where things stand now.)`;
}

/**
 * Migrates active and archived legacy Pi sessions for `project` into Beta 6 native chat logs
 * under `<targetRoot>/.ohmygame/chats/<id>.jsonl`, including decoded inline image attachments and handoff context.
 */
export async function migrateProjectChats(
  project: MoveOverProjectInput,
  targetRoot: string,
): Promise<{ migrated: number; failed: string[] }> {
  const sessionFiles = await discoverLegacySessionFiles(project);
  let migrated = 0;
  const failed: string[] = [];

  for (const { file, archived } of sessionFiles) {
    try {
      const parsed = await loadLegacySession(project, file, archived);
      if (!parsed) continue;

      const chatId = createHash("sha256").update(parsed.sessionId).digest("hex").slice(0, 16);
      const chatFile = path.join(targetRoot, ".ohmygame", "chats", `${chatId}.jsonl`);
      if (existsSync(chatFile)) continue;

      const chatItems: Beta6ChatItem[] = [];
      const pendingImages: Array<{ relPath: string; bytes: Buffer }> = [];
      let nextItemId = 1;
      let imgIdx = 0;

      const itemAt = (timestamp?: number): string =>
        typeof timestamp === "number" && Number.isFinite(timestamp)
          ? new Date(timestamp).toISOString()
          : parsed.createdAt;

      for (const item of parsed.items) {
        const at = itemAt(item.timestamp);
        if (item.type === "userMessage") {
          const images: string[] = [];
          for (const image of item.images ?? []) {
            if (typeof image.data !== "string" || !image.data) continue;
            const bytes = Buffer.from(image.data, "base64");
            if (bytes.length === 0) continue;
            imgIdx += 1;
            const ext = IMAGE_EXTENSIONS[image.mediaType] ?? "png";
            const relPath = `.ohmygame/chats/${chatId}/${imgIdx}.${ext}`;
            pendingImages.push({ relPath, bytes });
            images.push(relPath);
          }
          if (item.text.trim() || images.length > 0) {
            chatItems.push({
              id: String(nextItemId++),
              at,
              kind: "user",
              text: item.text,
              ...(images.length > 0 ? { images } : {}),
            });
          }
        } else if (item.type === "agentMessage") {
          if (item.text.trim()) {
            chatItems.push({
              id: String(nextItemId++),
              at,
              kind: "agent",
              text: item.text,
            });
          } else if (item.error?.message) {
            chatItems.push({
              id: String(nextItemId++),
              at,
              kind: "note",
              text: item.error.message,
              about: "error",
            });
          }
        } else if (item.type === "proposedPlan") {
          if (item.markdown.trim()) {
            chatItems.push({
              id: String(nextItemId++),
              at,
              kind: "plan",
              text: item.markdown,
            });
          }
        } else if (item.type === "plan") {
          const text = formatPlanMarkdown(item.plan);
          if (text) {
            chatItems.push({
              id: String(nextItemId++),
              at,
              kind: "plan",
              text,
            });
          }
        } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
          const title = item.type === "mcpToolCall" && item.server ? `${item.server}/${item.tool}` : item.tool;
          const rawDetail = item.output?.trim();
          const detail = rawDetail ? truncateText(rawDetail, TOOL_DETAIL_MAX_LENGTH) : undefined;
          chatItems.push({
            id: String(nextItemId++),
            at,
            kind: "tool",
            title,
            status: item.status === "failed" ? "failed" : "done",
            ...(detail ? { detail } : {}),
          });
        } else if (item.type === "contextCompaction") {
          const summary = item.summary?.trim();
          chatItems.push({
            id: String(nextItemId++),
            at,
            kind: "note",
            text: summary ? `Context compacted: ${summary.slice(0, TOOL_DETAIL_MAX_LENGTH)}` : "Context compacted.",
          });
        }
      }

      if (!chatItems.some((item) => item.kind === "user" || item.kind === "agent")) continue;

      const { agent, model, effort } = mapSessionAgentAndModel(parsed.manager);
      const updatedAt = chatItems.at(-1)?.at ?? parsed.createdAt;
      const handoff = buildHandoff(chatItems);

      for (const image of pendingImages) {
        const dest = path.join(targetRoot, ...image.relPath.split("/"));
        await writeAtomicText(dest, image.bytes);
      }

      const meta: JsonRecord = {
        version: 1,
        id: chatId,
        agent,
        title: parsed.title,
        createdAt: parsed.createdAt,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(handoff ? { handoff } : {}),
        ...(parsed.archived ? { archived: updatedAt } : {}),
      };

      const lines = [
        JSON.stringify({ meta }),
        ...chatItems.map((item) => JSON.stringify({ item })),
      ];
      await writeAtomicText(chatFile, `${lines.join("\n")}\n`);
      migrated += 1;
    } catch (cause) {
      failed.push(`${project.name} (${path.basename(file)}): ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  return { migrated, failed };
}

function formatLegacyChatMarkdown(projectName: string, session: ParsedLegacySession): string | undefined {
  const parts: string[] = [`# ${session.title}`];
  parts.push(`_Project: ${projectName} · Created: ${session.createdAt}${session.archived ? " · Archived" : ""}_`);

  let hasDialogue = false;
  for (const item of session.items) {
    if (item.type === "userMessage" && item.text.trim()) {
      hasDialogue = true;
      parts.push(`## You\n\n${item.text.trim()}`);
    } else if (item.type === "agentMessage" && item.text.trim()) {
      hasDialogue = true;
      parts.push(`## Agent\n\n${item.text.trim()}`);
    } else if (item.type === "proposedPlan" && item.markdown.trim()) {
      parts.push(item.markdown.trim());
    } else if (item.type === "plan") {
      const markdown = formatPlanMarkdown(item.plan);
      if (markdown) parts.push(markdown);
    } else if (item.type === "dynamicToolCall" || item.type === "mcpToolCall") {
      const label = item.type === "mcpToolCall" && item.server ? `${item.server}/${item.tool}` : item.tool;
      parts.push(`> ${label}`);
    }
  }

  if (!hasDialogue) return undefined;
  return `${parts.join("\n\n")}\n`;
}

/**
 * Copies un-migratable legacy plugin projects and retired/third-party v2 plugins into `<into>/OhMyGame-v5-archive/`.
 * Creates nothing and returns `undefined` when there are no items to archive.
 */
export async function archiveLegacyItems(options: {
  into: string;
  pluginProjects: MoveOverProjectInput[];
  unmigratedPlugins: UnmigratedPluginInput[];
  reportSummary?: string;
}): Promise<string | undefined> {
  if (options.pluginProjects.length === 0 && options.unmigratedPlugins.length === 0) return undefined;

  const archiveRoot = path.join(options.into, "OhMyGame-v5-archive");
  await mkdir(archiveRoot, { recursive: true });

  const archivedPluginProjects: Array<{ name: string; folder: string; source: string }> = [];
  const usedProjectNames = new Set<string>();

  for (const project of options.pluginProjects) {
    if (!existsSync(project.workspacePath)) continue;
    let folderName = safeSegment(project.name, project.id || "plugin-project");
    if (usedProjectNames.has(folderName.toLowerCase())) {
      folderName = safeSegment(`${folderName}-${project.id.slice(0, 8)}`, project.id);
    }
    usedProjectNames.add(folderName.toLowerCase());

    const destination = path.join(archiveRoot, "plugin-projects", folderName);
    if (!existsSync(destination)) {
      await mkdir(path.dirname(destination), { recursive: true });
      const staging = `${destination}.moving`;
      await rm(staging, { recursive: true, force: true });
      await cp(project.workspacePath, staging, {
        recursive: true,
        preserveTimestamps: true,
        verbatimSymlinks: true,
        filter: (source) => !EXCLUDED_PROJECT_ARCHIVE_DIRS.has(path.basename(source)),
      });
      await rename(staging, destination);
    }
    archivedPluginProjects.push({ name: project.name, folder: `plugin-projects/${folderName}`, source: project.workspacePath });
  }

  const archivedPlugins: Array<{ id: string; folder?: string; reason: string }> = [];
  const usedPluginNames = new Set<string>();

  for (const plugin of options.unmigratedPlugins) {
    let folderName = safeSegment(plugin.id.replace(/\//g, "__"), "plugin");
    if (usedPluginNames.has(folderName.toLowerCase())) {
      let suffix = 2;
      while (usedPluginNames.has(`${folderName}-${suffix}`.toLowerCase())) suffix++;
      folderName = `${folderName}-${suffix}`;
    }
    usedPluginNames.add(folderName.toLowerCase());

    let folder: string | undefined;
    if (plugin.root && existsSync(plugin.root)) {
      const destination = path.join(archiveRoot, "legacy-plugins", folderName);
      if (!existsSync(destination)) {
        await mkdir(path.dirname(destination), { recursive: true });
        const staging = `${destination}.moving`;
        await rm(staging, { recursive: true, force: true });
        await cp(plugin.root, staging, {
          recursive: true,
          preserveTimestamps: true,
          verbatimSymlinks: true,
          filter: (source) => !EXCLUDED_PLUGIN_ARCHIVE_DIRS.has(path.basename(source)),
        });
        await rename(staging, destination);
      }
      folder = `legacy-plugins/${folderName}`;
    }
    archivedPlugins.push({ id: plugin.id, folder, reason: plugin.reason });
  }

  const reportLines: string[] = [
    "# OhMyGame v5 Migration Archive",
    "",
    "This folder holds items from OhMyGame v5 that could not be imported automatically into OhMyGame v6.",
  ];
  if (options.reportSummary?.trim()) {
    reportLines.push("", options.reportSummary.trim());
  }
  if (archivedPluginProjects.length > 0) {
    reportLines.push("", "## Plugin Projects", "", "Legacy v2 plugin workspace projects use the v2 plugin API and were preserved here for reference or porting to v3:", "");
    for (const item of archivedPluginProjects) {
      reportLines.push(`- **${item.name}** -> \`${item.folder}/\` (copied from \`${item.source}\`)`);
    }
  }
  if (archivedPlugins.length > 0) {
    reportLines.push("", "## Unmigrated v2 Plugins", "", "These installed v2 plugins have no automatic v3 replacement:", "");
    for (const item of archivedPlugins) {
      const location = item.folder ? ` -> \`${item.folder}/\`` : " (files not present on disk)";
      reportLines.push(`- **${item.id}**${location}: ${item.reason}`);
    }
  }

  await writeAtomicText(path.join(archiveRoot, "migration-report.md"), `${reportLines.join("\n")}\n`);
  return archiveRoot;
}

async function collectFilesForZip(
  root: string,
  excludedDirs: ReadonlySet<string>,
  relative = "",
  files: string[] = [],
): Promise<string[]> {
  const directory = relative ? path.join(root, ...relative.split("/")) : root;
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && excludedDirs.has(entry.name.toLowerCase())) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await collectFilesForZip(root, excludedDirs, child, files);
    else if (entry.isFile()) files.push(child);
  }
  return files;
}

function uniqueZipPath(used: Set<string>, candidate: string): string {
  if (!used.has(candidate.toLowerCase())) {
    used.add(candidate.toLowerCase());
    return candidate;
  }
  const ext = path.posix.extname(candidate);
  const stem = ext ? candidate.slice(0, -ext.length) : candidate;
  for (let suffix = 2; ; suffix++) {
    const next = `${stem}-${suffix}${ext}`;
    if (!used.has(next.toLowerCase())) {
      used.add(next.toLowerCase());
      return next;
    }
  }
}

/**
 * Creates a standalone `.zip` backup containing Markdown exports of all legacy chats,
 * all v2 plugin projects, all unmigrated v2 plugins, and a migration report.
 */
export async function exportLegacyBackupZip(options: {
  outputPath: string;
  projects: MoveOverProjectInput[];
  unmigratedPlugins: UnmigratedPluginInput[];
}): Promise<MoveOverBackupResult> {
  const usedPaths = new Set<string>();
  const buffers: Array<{ zipPath: string; content: Buffer }> = [];
  const diskFiles: Array<{ zipPath: string; source: string }> = [];

  let chats = 0;
  let pluginProjects = 0;
  let legacyPlugins = 0;

  const chatSummaries: string[] = [];
  const pluginProjectSummaries: string[] = [];
  const legacyPluginSummaries: string[] = [];

  const usedProjectDirs = new Set<string>();
  const projectFolderFor = (project: MoveOverProjectInput): string => {
    let base = safeSegment(project.name, project.id || "project");
    if (usedProjectDirs.has(base.toLowerCase())) {
      base = safeSegment(`${base}-${project.id.slice(0, 8)}`, project.id);
    }
    usedProjectDirs.add(base.toLowerCase());
    return base;
  };

  for (const project of options.projects) {
    const projectDir = projectFolderFor(project);

    const sessionFiles = await discoverLegacySessionFiles(project);
    for (const { file, archived } of sessionFiles) {
      try {
        const parsed = await loadLegacySession(project, file, archived);
        if (!parsed) continue;
        const markdown = formatLegacyChatMarkdown(project.name, parsed);
        if (!markdown) continue;
        const chatFileName = `${safeSegment(parsed.title, parsed.sessionId.slice(0, 12))}.md`;
        const zipPath = uniqueZipPath(usedPaths, `chats/${projectDir}/${chatFileName}`);
        buffers.push({ zipPath, content: Buffer.from(markdown, "utf8") });
        chatSummaries.push(`- ${project.name}: \`${zipPath}\`${archived ? " (archived)" : ""}`);
        chats += 1;
      } catch {
        // Skip unreadable sessions so the rest of the backup still completes.
      }
    }

    if (project.type === "plugin" && existsSync(project.workspacePath)) {
      const files = await collectFilesForZip(project.workspacePath, EXCLUDED_PROJECT_ARCHIVE_DIRS);
      for (const rel of files) {
        const zipPath = uniqueZipPath(usedPaths, `plugin-projects/${projectDir}/${rel}`);
        diskFiles.push({ zipPath, source: path.join(project.workspacePath, ...rel.split("/")) });
      }
      pluginProjectSummaries.push(`- **${project.name}** -> \`plugin-projects/${projectDir}/\` (${files.length} files)`);
      pluginProjects += 1;
    }
  }

  for (const plugin of options.unmigratedPlugins) {
    const pluginDir = safeSegment(plugin.id.replace(/\//g, "__"), "plugin");
    if (plugin.root && existsSync(plugin.root)) {
      const files = await collectFilesForZip(plugin.root, EXCLUDED_PLUGIN_ARCHIVE_DIRS);
      for (const rel of files) {
        const zipPath = uniqueZipPath(usedPaths, `legacy-plugins/${pluginDir}/${rel}`);
        diskFiles.push({ zipPath, source: path.join(plugin.root, ...rel.split("/")) });
      }
      legacyPluginSummaries.push(`- **${plugin.id}** -> \`legacy-plugins/${pluginDir}/\` (${files.length} files): ${plugin.reason}`);
      legacyPlugins += 1;
    } else {
      legacyPluginSummaries.push(`- **${plugin.id}** (not on disk): ${plugin.reason}`);
    }
  }

  const reportLines: string[] = [
    "# OhMyGame v5 Legacy Backup Report",
    "",
    `- Exported chats: ${chats}`,
    `- Plugin projects: ${pluginProjects}`,
    `- Legacy v2 plugins: ${legacyPlugins}`,
  ];
  if (chatSummaries.length > 0) {
    reportLines.push("", "## Exported Chats", "", ...chatSummaries);
  }
  if (pluginProjectSummaries.length > 0) {
    reportLines.push("", "## Plugin Projects", "", ...pluginProjectSummaries);
  }
  if (legacyPluginSummaries.length > 0) {
    reportLines.push("", "## Legacy v2 Plugins", "", ...legacyPluginSummaries);
  }

  const reportPath = uniqueZipPath(usedPaths, "migration-report.md");
  buffers.unshift({ zipPath: reportPath, content: Buffer.from(`${reportLines.join("\n")}\n`, "utf8") });

  await mkdir(path.dirname(options.outputPath), { recursive: true });
  const tmpPath = `${options.outputPath}.${randomUUID()}.tmp`;

  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  zip.on("error", (error: Error) => output.destroy(error));

  try {
    const written = pipeline(output, createWriteStream(tmpPath, { flags: "wx" }));
    try {
      for (const entry of buffers) {
        zip.addBuffer(entry.content, entry.zipPath, { compress: true });
      }
      for (const entry of diskFiles) {
        zip.addFile(entry.source, entry.zipPath, { compress: compressArchiveFile(entry.zipPath) });
      }
      zip.end();
    } catch (cause) {
      output.destroy(cause as Error);
    }

    await written;
    await replaceFile(tmpPath, options.outputPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }

  return {
    path: options.outputPath,
    chats,
    pluginProjects,
    legacyPlugins,
  };
}

/**
 * Writes a lightweight Markdown guide listing the original OhMyGame v5 data locations,
 * every project's original and migrated path, and manual recovery steps. Never copies game files
 * and never includes API keys, tokens, or other secrets.
 */
export async function writeMigrationGuideMarkdown(options: {
  outputPath: string;
  dataDirectory: string;
  piAgentDirectory: string;
  targetProjectsFolder: string;
  projects: MoveOverProjectInput[];
  migrated?: Readonly<Record<string, string>>;
  keptInPlace?: ReadonlySet<string>;
  archivePath?: string;
  unmigratedPlugins?: UnmigratedPluginInput[];
  failed?: readonly string[];
}): Promise<MoveOverGuideResult> {
  const gameProjects = options.projects.filter((project) => project.type !== "plugin");
  const pluginProjects = options.projects.filter((project) => project.type === "plugin");
  // Chinese, then English: whoever opens it (or is sent it for help) reads one of them.
  const section = (zh: boolean): string[] => {
    const say = (chinese: string, english: string) => (zh ? chinese : english);
    const lines = [
      say("## 中文", "## English"),
      "",
      say(
        "> **旧版 OhMyGame 的数据没有被删除。** 即使升级中途退出、断电、磁盘空间不够或新版装不上，原来的游戏、对话和设置都还在下面这些位置。",
        "> **Your old OhMyGame data has not been deleted.** Even if the upgrade stopped, the computer lost power, the disk was full or the new app couldn't install, your games, chats and settings are still at the places below.",
      ),
      "",
      `- ${say("旧版数据文件夹", "Old data folder")}: \`${options.dataDirectory}\``,
      `- ${say("旧版智能体设置", "Old agent settings")}: \`${options.piAgentDirectory}\``,
      `- ${say("新版游戏文件夹", "New games folder")}: \`${options.targetProjectsFolder}\``,
      ...(options.archivePath ? [`- ${say("旧版插件存档", "Old plugins archive")}: \`${options.archivePath}\``] : []),
      "",
      say("### 游戏", "### Games"),
      "",
    ];
    if (gameProjects.length === 0) lines.push(say("没有游戏。", "No games."), "");
    for (const project of gameProjects) {
      const target = options.migrated?.[project.id];
      const missing = existsSync(project.workspacePath) ? "" : say("（找不到这个文件夹）", " (folder not found)");
      lines.push(`- **${project.name}**`, `  - ${say("原位置", "Was at")}: \`${project.workspacePath}\`${missing}`);
      if (!target) lines.push(`  - ${say("还没搬：原样留在原位置。", "Not moved yet: it stays as it was.")}`);
      else if (options.keptInPlace?.has(project.id)) lines.push(`  - ${say("磁盘空间不够复制，新版直接在原位置打开它（没有占用更多空间）", "Not enough space to copy it: the new app opens it where it is (no extra space used)")}: \`${target}\``);
      else if (target !== project.workspacePath) lines.push(`  - ${say("已复制到（原文件夹保留不动）", "Copied to (the original stays as it was)")}: \`${target}\``);
      else lines.push(`  - ${say("新版在原位置打开它", "The new app opens it where it is")}: \`${target}\``);
    }
    if (pluginProjects.length) {
      lines.push("", say("### 旧版插件项目", "### Old plugin projects"), "", ...pluginProjects.map((project) => `- **${project.name}**: \`${project.workspacePath}\``));
    }
    if (options.unmigratedPlugins?.length) {
      lines.push("", say("### 没有搬过去的旧版插件", "### Old plugins not moved"), "", ...options.unmigratedPlugins.map((plugin) => `- **${plugin.id}**${plugin.root ? ` (\`${plugin.root}\`)` : ""}: ${plugin.reason}`));
    }
    if (options.failed?.length) {
      lines.push("", say("### 没能自动搬过去的", "### Not moved automatically"), "", ...options.failed.map((item) => `- ${item}`));
    }
    lines.push(
      "",
      say("### 如果自动升级没有完成", "### If the upgrade didn't finish"),
      "",
      say("1. 从 <https://ohmygame.ai> 下载安装新版 OhMyGame。", "1. Download and install the new OhMyGame from <https://ohmygame.ai>."),
      say("2. 如果旧版还能打开，再打开一次旧版：它会接着搬，已经搬过的会跳过。", "2. If the old app still opens, open it once more: it carries on, skipping what already moved."),
      say(
        "3. 也可以在新版里用「导入项目 → 打开文件夹」直接打开上面列出的原位置，不用复制大的游戏文件夹。",
        "3. Or, in the new app, use Import project → Open folder on a place listed above: no need to copy a large game.",
      ),
      say("4. 旧版的对话在旧版数据文件夹里每个项目的 `session/` 文件夹中。", "4. The old app's chats are in each project's `session/` folder inside the old data folder."),
      "",
    );
    return lines;
  };
  const lines = ["# OhMyGame 旧版数据说明 / Old OhMyGame data", "", `${new Date().toISOString()}`, "", ...section(true), ...section(false)];

  await writeAtomicText(options.outputPath, `${lines.join("\n")}\n`);
  return {
    path: options.outputPath,
    dataDirectory: options.dataDirectory,
    projects: gameProjects.length,
  };
}
