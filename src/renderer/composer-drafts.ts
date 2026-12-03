import type { PluginMention, PromptAttachment, PromptContext, PromptReference } from "../shared/contracts.js";
import type { ChatReference } from "./chat-reference.js";
import type { ComposerAttachment } from "./composer-attachments.js";
import type { SkillRequestKind } from "../shared/skill-request.js";
import { formatSkillInvocation } from "./composer-mentions.js";

export interface ComposerDraft {
  prompt: string;
  mentions: PluginMention[];
  /** The message asks the agent to save a Skill. */
  skillRequest?: SkillRequestKind;
}

export interface ComposerDraftScope {
  projectId: string;
  conversationId: string;
}

export interface SavedComposerDraft extends ComposerDraft {
  /** Home's starter plugin, which leads the message without showing in it. */
  selectedPlugin?: PluginMention;
  /** Home's other chosen plugins, sent as mentions after `selectedPlugin`. */
  extraPlugins?: PluginMention[];
  attachments: ComposerAttachment[];
  /** Files already in the project from a message that was not sent, such as a new project's first. Never saved. */
  uploaded?: PromptAttachment[];
  reference?: ChatReference;
  designReference?: { references: PromptReference[]; context: PromptContext };
  planning: boolean;
  /** These fields survive remounting, but are never restored after a reload. */
  submitting: boolean;
  focusRequestId?: string;
}

export interface ComposerDraftSession {
  getSnapshot: () => SavedComposerDraft;
  subscribe: (listener: () => void) => () => void;
  update: (patch: Partial<SavedComposerDraft> | ((current: SavedComposerDraft) => Partial<SavedComposerDraft>)) => void;
  clearSubmitted: (submitted: SavedComposerDraft) => boolean;
  insertPrompt: (text: string) => void;
}

/** Project ids are UUIDs, so Home drafts can never share a project's keys. */
export function homeDraftScope(surface: string): ComposerDraftScope {
  return { projectId: "home", conversationId: surface };
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
const STORAGE_PREFIX = "ohmygame:composer-draft:v1:";

/** A session belongs to a conversation, rather than to a mounted input box. */
export function createComposerDraftStore(storage?: DraftStorage) {
  const sessions = new Map<string, { session: ComposerDraftSession; forget: () => void }>();
  const watchers = new Map<string, Set<() => void>>();
  const notify = (key: string | undefined) => { for (const watcher of key ? watchers.get(key) ?? [] : []) watcher(); };

  function get(scope?: ComposerDraftScope, initialDraft?: ComposerDraft): ComposerDraftSession {
    const key = scope ? scopeKey(scope) : undefined;
    const existing = key ? sessions.get(key) : undefined;
    if (existing) return existing.session;

    const restored = readDraft(storage, key);
    let snapshot: SavedComposerDraft = {
      prompt: initialDraft?.prompt ?? "",
      mentions: initialDraft?.mentions ?? [],
      ...(initialDraft?.skillRequest ? { skillRequest: initialDraft.skillRequest } : {}),
      planning: false,
      ...restored,
      attachments: [],
      uploaded: undefined,
      submitting: false,
    };
    const listeners = new Set<() => void>();
    let active = true;
    let serializedDraft = serializeDraft(snapshot);

    const session: ComposerDraftSession = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      update: (patch) => {
        if (!active) return;
        const changes = typeof patch === "function" ? patch(snapshot) : patch;
        if (Object.entries(changes).every(([field, value]) => Object.is(snapshot[field as keyof SavedComposerDraft], value))) return;
        snapshot = { ...snapshot, ...changes };
        const serialized = serializeDraft(snapshot);
        if (serialized !== serializedDraft) {
          serializedDraft = serialized;
          saveDraft(storage, key, serialized);
        }
        for (const listener of listeners) listener();
        notify(key);
      },
      clearSubmitted: (submitted) => {
        // Mode and sending status can change while the server accepts a prompt.
        // Only clear the message that was sent, never a newer message or reference.
        if (!active || !sameMessage(snapshot, submitted)) return false;
        session.update({ prompt: "", mentions: [], selectedPlugin: undefined, extraPlugins: undefined,
          attachments: [], uploaded: undefined, reference: undefined, designReference: undefined, skillRequest: undefined, focusRequestId: undefined });
        return true;
      },
      insertPrompt: (text) => {
        session.update((current) => ({
          prompt: current.prompt.trim() ? `${current.prompt.trimEnd()}\n${text}` : text,
          focusRequestId: crypto.randomUUID(),
        }));
      },
    };

    if (key) {
      sessions.set(key, {
        session,
        forget: () => {
          active = false;
          snapshot = { prompt: "", mentions: [], attachments: [], planning: false, submitting: false };
          for (const listener of listeners) listener();
          notify(key);
        },
      });
      // Preserve initial plugin/skill drafts even if the input is never edited.
      if (!restored && serializedDraft !== null) saveDraft(storage, key, serializedDraft);
      notify(key);
    }
    return session;
  }

  /** A conversation's draft, without creating it: the input box sets it up with its first prompt and mode. */
  function peek(scope: ComposerDraftScope): SavedComposerDraft | undefined {
    return sessions.get(scopeKey(scope))?.session.getSnapshot();
  }

  /** Follows a conversation's draft, including once its input box creates it. */
  function watch(scope: ComposerDraftScope, listener: () => void): () => void {
    const key = scopeKey(scope);
    const set = watchers.get(key) ?? new Set();
    watchers.set(key, set.add(listener));
    return () => {
      set.delete(listener);
      if (!set.size) watchers.delete(key);
    };
  }

  function deleteProject(projectId: string): void {
    const prefix = projectPrefix(projectId);
    for (const [key, entry] of sessions) {
      if (!key.startsWith(prefix)) continue;
      entry.forget();
      sessions.delete(key);
    }
    try {
      if (!storage) return;
      const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
      for (const key of keys) if (key?.startsWith(prefix)) storage.removeItem(key);
    } catch { /* Memory drafts are still cleared when storage is unavailable. */ }
  }

  return { get, peek, watch, deleteProject };
}

function projectPrefix(projectId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(projectId)}:`;
}

function scopeKey(scope: ComposerDraftScope): string {
  return `${projectPrefix(scope.projectId)}${encodeURIComponent(scope.conversationId)}`;
}

function sameMessage(left: SavedComposerDraft, right: SavedComposerDraft): boolean {
  return left.prompt === right.prompt && left.mentions === right.mentions
    && left.selectedPlugin === right.selectedPlugin
    && left.extraPlugins === right.extraPlugins
    && left.attachments === right.attachments && left.uploaded === right.uploaded && left.reference === right.reference
    && left.designReference === right.designReference && left.skillRequest === right.skillRequest;
}

function serializeDraft(draft: SavedComposerDraft): string | null {
  if (!draft.prompt && !draft.selectedPlugin && !draft.extraPlugins?.length && !draft.reference && !draft.designReference && !draft.skillRequest && !draft.planning) return null;
  const { prompt, mentions, selectedPlugin, extraPlugins, reference, designReference, skillRequest, planning } = draft;
  return JSON.stringify({ version: 1, prompt, mentions, selectedPlugin, extraPlugins, reference, designReference, skillRequest, planning });
}

function saveDraft(storage: DraftStorage | undefined, key: string | undefined, serialized: string | null): void {
  if (!storage || !key) return;
  try {
    if (serialized === null) storage.removeItem(key);
    else storage.setItem(key, serialized);
  } catch { /* Complete drafts, including File objects, remain available in memory. */ }
}

function readDraft(storage: DraftStorage | undefined, key: string | undefined): Partial<SavedComposerDraft> | undefined {
  if (!storage || !key) return;
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? "null");
    if (!isRecord(value) || value.version !== 1 || typeof value.prompt !== "string" || !Array.isArray(value.mentions) || typeof value.planning !== "boolean") return;
    const design = value.designReference;
    const context = isRecord(design) ? design.context : undefined;
    return {
      // Skills used to sit in a slot of their own; they are now part of the text.
      prompt: formatSkillInvocation(typeof value.selectedSkill === "string" ? value.selectedSkill : undefined, value.prompt),
      mentions: value.mentions.filter(isPluginMention),
      selectedPlugin: isPluginMention(value.selectedPlugin) ? value.selectedPlugin : undefined,
      extraPlugins: Array.isArray(value.extraPlugins) ? value.extraPlugins.filter(isPluginMention) : undefined,
      planning: value.planning,
      reference: isRecord(value.reference) && typeof value.reference.text === "string" ? { text: value.reference.text } : undefined,
      designReference: isRecord(design) && Array.isArray(design.references)
        && design.references.every((ref) => isRecord(ref) && ref.type === "workspace-file" && typeof ref.path === "string")
        && isRecord(context) && context.kind === "design-document" && typeof context.label === "string" && typeof context.text === "string"
        ? { references: design.references as PromptReference[], context: { kind: context.kind, label: context.label, text: context.text } }
        : undefined,
      skillRequest: value.skillRequest === "conversation" || value.skillRequest === "style" ? value.skillRequest : undefined,
    };
  } catch { /* Corrupt or unavailable storage must not prevent composing a message. */ }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPluginMention(value: unknown): value is PluginMention {
  return isRecord(value) && typeof value.name === "string" && typeof value.displayName === "string" && typeof value.marketplaceId === "string";
}

function browserStorage(): DraftStorage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export const composerDrafts = createComposerDraftStore(browserStorage());
