// The page the engine served talks to that engine, signed in by its cookie.
import { EngineCallError, EngineClient } from "@omg/client";
import { ACCESS_SCOPE_HEADER, type EngineEvent, EVENTS_BOOT_HEADER, EVENTS_LATEST_HEADER, type JobState, UNTITLED_PROJECT, WEB_HEADER } from "@omg/protocol";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { inShell, shellInvoke } from "./appearance.ts";
import { language, t, type Words, wordsIn } from "./i18n.ts";
import { samePath, within } from "./paths.ts";

let streamOpened = false;
let currentBoot = "";
let baselineBoot = "";
let baselineId = Number.POSITIVE_INFINITY;

/** Identifier for the currently connected engine process boot (event IDs restart at 1 on each boot). */
export const engineBoot = (): string => currentBoot || baselineBoot;

/** Records the earliest pre-read event watermark for the current engine boot before the SSE stream opens. */
function noteEventBaseline(boot: string, latest: number, startedBeforeStream: boolean): void {
  if (!startedBeforeStream || !boot || !Number.isFinite(latest)) return;
  if (!streamOpened) {
    if (boot !== baselineBoot) {
      baselineBoot = boot;
      baselineId = latest;
    } else if (latest < baselineId) {
      baselineId = latest;
    }
    return;
  }
  // An initial read started before SSE opened and finished after: lower the cutoff and replay the missed gap from `seen`.
  if (boot === currentBoot && latest < liveAfter) {
    const previous = liveAfter;
    liveAfter = latest;
    for (let i = seenHead; i < seen.length; i++) {
      const event = seen[i];
      if (!event || event.id <= latest || event.id > previous) continue;
      const current = (listenerSnapshot ??= Array.from(listeners));
      for (let j = 0; j < current.length; j++) current[j]!(event);
    }
  }
}

let hostAccess: "local" | "lan" | undefined;
const accessListeners = new Set<() => void>();

function noteAccessScope(value: string | null): void {
  const next = value === "local" || value === "lan" ? value : undefined;
  if (!next || next === hostAccess) return;
  hostAccess = next;
  for (const listener of accessListeners) listener();
}

function subscribeAccess(listener: () => void): () => void {
  accessListeners.add(listener);
  return () => accessListeners.delete(listener);
}

export const trackedFetch: typeof fetch = async (input, init) => {
  const startedBeforeStream = !streamOpened;
  const response = await fetch(input, init?.cache ? init : { ...init, cache: "no-store" });
  noteAccessScope(response.headers.get(ACCESS_SCOPE_HEADER));
  if (startedBeforeStream) {
    const boot = response.headers.get(EVENTS_BOOT_HEADER);
    const latest = response.headers.get(EVENTS_LATEST_HEADER);
    if (boot && latest !== null) noteEventBaseline(boot, Number(latest), startedBeforeStream);
  }
  return response;
};

export const engine = new EngineClient({ url: "", fetch: trackedFetch });

/** Opened directly on loopback (`127.0.0.1`, `localhost`, `[::1]`): same physical machine as the engine. */
export function isLocal(): boolean {
  return typeof location !== "undefined" && (location.hostname === "127.0.0.1" || location.hostname === "localhost" || location.hostname === "[::1]");
}

/** Tri-state host access reported by `x-omg-access`, or `undefined` before the first engine response. */
export function hostAccessScope(): "local" | "lan" | undefined {
  return hostAccess;
}

/** Reactive `hostAccessScope()` hook so startup effects can distinguish unknown from confirmed `"lan"`. */
export function useHostAccessScope(): "local" | "lan" | undefined {
  return useSyncExternalStore(subscribeAccess, hostAccessScope, hostAccessScope);
}

/**
 * Whether this session talks to the engine's main host listener (allowed to run `localOnly` entries like custom
 * providers, keys, plugins, and settings) rather than the restricted LAN paired-device listener. Falls back to
 * `isLocal()` until the first response carrying `x-omg-access` arrives.
 */
export function canManageHost(): boolean {
  return hostAccess !== undefined ? hostAccess === "local" : isLocal();
}

/** Reactive `canManageHost()` hook for React components; updates automatically when the engine reports `x-omg-access`. */
export function useCanManageHost(): boolean {
  return useSyncExternalStore(subscribeAccess, canManageHost, canManageHost);
}

const PROJECT_CLIENT_LIMIT = 64;
const projectClients = new Map<string, EngineClient>();

/** A client for one project's entries: they act on the folder a call comes from. Cached per root for stable references. */
export function projectClient(root: string): EngineClient {
  const cached = projectClients.get(root);
  if (cached) {
    projectClients.delete(root);
    projectClients.set(root, cached);
    return cached;
  }
  if (projectClients.size >= PROJECT_CLIENT_LIMIT) {
    const oldest = projectClients.keys().next().value;
    if (oldest !== undefined) projectClients.delete(oldest);
  }
  const client = new EngineClient({ url: "", cwd: root, fetch: trackedFetch });
  projectClients.set(root, client);
  return client;
}

export type ProjectKind = "game" | "plugin" | "skill";

export interface ProjectPluginInfo {
  name: string;
  displayName?: Words;
  description?: Words;
  icon?: string;
  linkScope?: "global" | "studio" | "none";
  disabled?: boolean;
}

export interface ProjectSkillInfo {
  name: string;
  slug?: string;
  displayName?: Record<string, string>;
  description?: string;
  summary?: Record<string, string>;
  categories?: string[];
  cover?: string;
  coverVersion?: string;
  skills: string[];
  collection?: { repository?: string; title?: string; description?: string };
}

export interface Project {
  name: string;
  /** Workspace kind: game project, plugin studio, or skill studio. */
  kind?: ProjectKind;
  /** Human-facing display title stored in ohmygame.json (`omg project title`), decoupled from the folder name. */
  title?: string;
  root: string;
  missing: boolean;
  addedAt: string;
  lastUsedAt: string;
  cover?: string;
  /** Revision token (`<mtimeMs>-<bytes>`) for `cover`, matching `/v1/files`'s `?v=` immutable cache check. */
  coverVersion?: string;
  /** Its own icon (`omg project icon`): the sidebar shows it before the cover. */
  icon?: string;
  /** Revision token (`<mtimeMs>-<bytes>`) for `icon`, matching `/v1/files`'s `?v=` immutable cache check. */
  iconVersion?: string;
  /** The library icon and background it chose (`omg project icon --symbol`). */
  symbol?: { icon?: string; tone?: number };
  /** It makes a plugin (a plugin project). */
  plugin?: true;
  /** Metadata from `<plugin>/omg-plugin.json` so rails, command menus, and Plugins › Mine show the plugin's title and icon even when unlinked. */
  pluginInfo?: ProjectPluginInfo;
  /** It authors Agent Skills (a Skill Studio project). */
  skill?: true;
  /** Metadata from the Skill Studio's `skills/` folder so rails, command menus, and Skills › Mine show its name and summary even when unlinked. */
  skillInfo?: ProjectSkillInfo;
}

/** Resolves a project's workspace kind consistently across older and newer engine payloads. */
export const projectKind = (project: Pick<Project, "kind" | "plugin" | "skill">): ProjectKind =>
  project.kind ?? (project.plugin ? "plugin" : project.skill ? "skill" : "game");

/** True when `project` is an ordinary game/asset project (not a Plugin Studio or Skill Studio). */
export const isGameProject = (project: Pick<Project, "kind" | "plugin" | "skill">): boolean => projectKind(project) === "game";

/** The human-facing title of a plugin: its manifest `displayName` in the current language, else its slug. */
export const pluginTitle = (plugin: { name: string; displayName?: Words }): string =>
  plugin.displayName ? wordsIn(plugin.displayName) : plugin.name;

/** The human-facing title of a plugin secret: its manifest `title` in the current language, else its key name. */
export const pluginSecretTitle = (plugin: { keyTitles?: Record<string, Words> } | undefined, key: string): string =>
  plugin?.keyTitles?.[key] ? wordsIn(plugin.keyTitles[key]) : key;

/** Human-facing label for a project: plugin manifest displayName, Skill Studio primary name, ohmygame.json `title`, else folder name. */
export const projectDisplayName = (project: Pick<Project, "name" | "title" | "kind" | "plugin" | "pluginInfo" | "skill" | "skillInfo">): string => {
  if (projectKind(project) === "plugin" && project.pluginInfo) return pluginTitle(project.pluginInfo);
  if (projectKind(project) === "skill" && project.skillInfo) {
    return project.skillInfo.collection?.title || (project.skillInfo.displayName ? wordsIn(project.skillInfo.displayName) : "") || project.skillInfo.name;
  }
  if (project.title) return project.title === UNTITLED_PROJECT ? t("projects.untitled") : project.title;
  return project.name;
};

/** Sends a file to the engine (PUT /v1/uploads) and returns where it keeps it, for an entry such as `project_new --from`. */
export async function upload(body: Blob, name?: string): Promise<string> {
  // The name keeps the file's kind (its extension) for the entry that takes it.
  const response = await fetch(`/v1/uploads${name ? `?${new URLSearchParams({ name })}` : ""}`, { method: "PUT", headers: { [WEB_HEADER]: "1" }, body });
  const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: { message?: string } };
  if (!response.ok || !answer.path) throw new Error(answer.error?.message ?? `${response.status}`);
  return answer.path;
}

export interface UploadStream {
  readonly id: string;
  append(chunk: Blob): Promise<number>;
  finish(): Promise<string>;
  abort(): Promise<void>;
}

/** Opens a chunked upload on `/v1/uploads` so large streams (such as game recordings) append directly to disk. */
export async function openUploadStream(name?: string): Promise<UploadStream> {
  const response = await fetch(`/v1/uploads${name ? `?${new URLSearchParams({ name })}` : ""}`, { method: "POST", headers: { [WEB_HEADER]: "1" } });
  const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; id?: string; error?: { message?: string } };
  if (!response.ok || !answer.id) throw new Error(answer.error?.message ?? `${response.status}`);
  const id = answer.id;
  const encoded = encodeURIComponent(id);
  let closed = false;
  return {
    id,
    async append(chunk: Blob): Promise<number> {
      if (closed) throw new Error("Upload stream is closed.");
      const res = await fetch(`/v1/uploads/${encoded}`, { method: "PATCH", headers: { [WEB_HEADER]: "1" }, body: chunk });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; bytes?: number; error?: { message?: string } };
      if (!res.ok || typeof data.bytes !== "number") throw new Error(data.error?.message ?? `${res.status}`);
      return data.bytes;
    },
    async finish(): Promise<string> {
      if (closed) throw new Error("Upload stream is closed.");
      closed = true;
      const res = await fetch(`/v1/uploads/${encoded}/finish`, { method: "POST", headers: { [WEB_HEADER]: "1" } });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: { message?: string } };
      if (!res.ok || !data.path) throw new Error(data.error?.message ?? `${res.status}`);
      return data.path;
    },
    async abort(): Promise<void> {
      if (closed) return;
      closed = true;
      await fetch(`/v1/uploads/${encoded}`, { method: "DELETE", headers: { [WEB_HEADER]: "1" }, keepalive: true }).catch(() => {});
    },
  };
}

export interface PreparedExport {
  ticket: string;
  name: string;
  bytes: number;
  exported: string[];
  failed: string[];
}

/** Packs one or more projects via `project_export` and returns a one-time streaming download ticket. */
export async function prepareProjectExport(
  roots: string[],
  options: { chats?: boolean; game?: boolean; gameOnly?: boolean; web?: boolean } = {},
): Promise<PreparedExport> {
  const { game, gameOnly, ...rest } = options;
  const result = await engine.run("project_export", {
    roots,
    ticket: true,
    ...rest,
    ...((gameOnly ?? game) !== undefined ? { gameOnly: Boolean(gameOnly ?? game) } : {}),
  });
  const data = (result.data ?? {}) as Partial<PreparedExport>;
  if (!data.ticket) throw new Error("Export did not return a download ticket.");
  return {
    ticket: data.ticket,
    name: data.name ?? "export.zip",
    bytes: data.bytes ?? 0,
    exported: data.exported ?? [],
    failed: data.failed ?? [],
  };
}

export async function listProjects(): Promise<Project[]> {
  return ((await engine.run("project_list", { all: true })).data as { projects: Project[] }).projects;
}

/** Revision token matching `/v1/files`'s `?v=` immutable check (`<mtimeMs>-<bytes>`). */
export function fileVersion(file: { bytes?: number; size?: number; mtimeMs?: number; modifiedAt?: string } | undefined): string | undefined {
  if (!file) return undefined;
  const bytes = file.bytes ?? file.size;
  const mtime = file.mtimeMs ?? (file.modifiedAt ? Date.parse(file.modifiedAt) : Number.NaN);
  if (bytes === undefined || !Number.isFinite(mtime)) return undefined;
  return `${Math.trunc(mtime)}-${bytes}`;
}

/** The address of a file in a known project, for <img> and links; pass a revision string (`fileVersion`) for immutable caching. */
export function fileUrl(root: string, file: string, options?: string | { id: string; side: "before" | "after" }): string {
  const relative = within(root, file) ?? file;
  const params: Record<string, string> = { root, path: relative };
  if (typeof options === "string") {
    if (options) params.v = options;
  } else if (options) {
    params.checkpoint = options.id;
    params.side = options.side;
  }
  return `/v1/files?${new URLSearchParams(params)}`;
}

/** The project path a `fileUrl` address is for. */
export const fileOfUrl = (url: string) => new URL(url, location.href).searchParams.get("path") ?? undefined;

/** Engine-served local cover URL for an installed or project Skill (`GET /v1/skill-cover`). */
export function skillCoverUrl(
  skill: { name: string; scope?: string; plugin?: string; cover?: string; coverVersion?: string },
  root?: string,
): string | undefined {
  if (!skill.cover || (skill.scope === "project" && !root)) return undefined;
  const params: Record<string, string> = { name: skill.name };
  if (skill.scope) params.scope = skill.scope;
  if (skill.plugin) params.plugin = skill.plugin;
  if (skill.scope === "project" && root) params.root = root;
  if (skill.coverVersion) params.v = skill.coverVersion;
  return `/v1/skill-cover?${new URLSearchParams(params)}`;
}

const pageLoaded = new Promise<void>((resolve) => {
  if (document.readyState === "complete") resolve();
  else addEventListener("load", () => resolve(), { once: true });
});

/**
 * A second after the page has loaded, for what the first screen can do without (H3). The event stream holds one of the browser's six connections to the
 * engine for good; opened at once, it slows the first screen's pictures on a phone (H3).
 */
export const pageSettled = pageLoaded.then(() => new Promise<void>((resolve) => setTimeout(resolve, 1000)));

const listeners = new Set<(event: EngineEvent) => void>();
let listenerSnapshot: ((event: EngineEvent) => void)[] | undefined;
const resyncs = new Set<() => void>();
const unauthorizedListeners = new Set<() => void>();
const SEEN_LIMIT = 2_000;
let seen: (EngineEvent | undefined)[] = [];
let seenHead = 0;
let following = false;
let liveAfter = 0;

function clearSeen(): void {
  seen = [];
  seenHead = 0;
}

function pushSeen(event: EngineEvent): void {
  seen.push(event);
  if (seen.length - seenHead > SEEN_LIMIT) {
    seen[seenHead++] = undefined;
    if (seenHead >= SEEN_LIMIT) {
      seen = seen.slice(seenHead);
      seenHead = 0;
    }
  }
}

/** Called when the event stream is refused with HTTP 401 (expired or revoked session). Returns a function that stops listening. */
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

/** Whether `event` is part of the initial/resync history replay rather than a live event. */
export const isHistoricalEvent = (event: EngineEvent): boolean => event.id <= liveAfter;

/** Engine events from now on, without the ones already seen or historical replay. Returns a function that stops listening. */
export function onNewEvents(listener: (event: EngineEvent) => void): () => void {
  let live = false;
  const stop = onEvents((event) => live && !isHistoricalEvent(event) && listener(event));
  live = true;
  return stop;
}

/**
 * Called when the page has to read the engine's state again: its event stream came back to an engine that started
 * again (event ids start over), or to one that no longer had every event the page missed. Returns a function that
 * stops listening.
 */
export function onResync(listener: () => void): () => void {
  resyncs.add(listener);
  return () => resyncs.delete(listener);
}

/** No event, not even the engine's keep-alive (every 15 s), for this long: the connection is gone (a sleep, the network). */
const STALL_MS = 40_000;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
/** Minimum stream lifetime before resetting reconnect backoff, so rapid open/close loops still back off. */
const STABLE_STREAM_MS = 5_000;
/** Consecutive failed stream opens before surfacing a disconnected state or asking the desktop shell to wake the engine. */
const DISCONNECT_FAILURES = 2;

export type EngineConnection =
  | { status: "connected" }
  | { status: "reconnecting" }
  | { status: "disconnected"; error?: string; canStopOther?: boolean };

interface EnsureEngineOutcome {
  status?: "healthy" | "restarted" | "navigating" | "failed" | "busy" | "unavailable";
  message?: string;
  canStopOther?: boolean;
}

type BackoffOutcome = "timeout" | "retry" | "reset";

let connection: EngineConnection = { status: "connected" };
const connectionListeners = new Set<() => void>();
let updateHolding = false;
let streamRequestedEarly = false;
let wakeInitialStream: (() => void) | undefined;
let wakePending: ((reason: "retry" | "reset") => void) | undefined;
let autoWoke = false;
let wasDisconnected = false;

function sameConnection(a: EngineConnection, b: EngineConnection): boolean {
  if (a.status !== b.status) return false;
  if (a.status !== "disconnected" || b.status !== "disconnected") return true;
  return a.error === b.error && a.canStopOther === b.canStopOther;
}

function setConnection(next: EngineConnection): void {
  if (next.status !== "connected") wasDisconnected = true;
  if (sameConnection(connection, next)) return;
  connection = next;
  for (const listener of Array.from(connectionListeners)) listener();
}

function setDisconnected(outcome?: EnsureEngineOutcome): void {
  setConnection({
    status: "disconnected",
    ...(outcome?.message ? { error: outcome.message } : {}),
    ...(outcome?.canStopOther ? { canStopOther: true } : {}),
  });
}

/** Suppresses automatic wake and disconnect notices while an engine-driven update is replacing and restarting the engine. */
export function setEngineUpdateHold(holding: boolean): void {
  updateHolding = holding;
  if (holding && connection.status !== "connected") setConnection({ status: "connected" });
}

/** Current engine stream connectivity, updated once consecutive reconnects fail and cleared when the stream reopens. */
export function useEngineConnection(): EngineConnection {
  return useSyncExternalStore(
    (listener) => {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    () => connection,
  );
}

// Loopback connections stay reachable without internet access; only paired LAN clients wait for `navigator.onLine`.
const isPageActive = (): boolean =>
  (typeof document === "undefined" || document.visibilityState !== "hidden") &&
  (isLocal() || typeof navigator === "undefined" || navigator.onLine !== false);

const streamLife = new AbortController();
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    streamLife.abort();
  });
}

/** Waits until the page is visible (and online for LAN devices) before reconnecting the event stream. */
function waitUntilActive(signal: AbortSignal): Promise<void> {
  if (signal.aborted || isPageActive() || typeof window === "undefined") return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      window.removeEventListener("focus", check);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const check = () => {
      if (isPageActive()) done();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    window.addEventListener("focus", check);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Waits for cold-load `pageSettled` unless `ensureEventStream()` wakes the stream early for active user work. */
function waitInitialStream(signal: AbortSignal): Promise<void> {
  if (signal.aborted || streamRequestedEarly) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", finish);
      if (wakeInitialStream === finish) wakeInitialStream = undefined;
      resolve();
    };
    wakeInitialStream = finish;
    signal.addEventListener("abort", finish, { once: true });
    void pageSettled.then(finish);
  });
}

/** Waits up to `ms`, waking early on foreground/focus, network recovery, desktop engine wake, or an explicit retry. */
function waitBackoff(ms: number, signal: AbortSignal): Promise<BackoffOutcome> {
  if (signal.aborted) return Promise.resolve("timeout");
  return new Promise<BackoffOutcome>((resolve) => {
    const hasWindow = typeof window !== "undefined";
    const finish = (outcome: BackoffOutcome) => {
      clearTimeout(timer);
      if (hasWindow) {
        document.removeEventListener("visibilitychange", wake);
        window.removeEventListener("online", wake);
        window.removeEventListener("focus", wake);
        window.removeEventListener("omg-engine-ready", wakeReset);
      }
      signal.removeEventListener("abort", abort);
      if (wakePending === wakeReason) wakePending = undefined;
      resolve(outcome);
    };
    const wakeReason = (reason: "retry" | "reset") => finish(reason);
    const wakeReset = () => finish("reset");
    const wake = () => {
      if (isPageActive()) finish("reset");
    };
    const abort = () => finish("timeout");
    wakePending = wakeReason;
    const timer = setTimeout(abort, ms);
    if (hasWindow) {
      document.addEventListener("visibilitychange", wake);
      window.addEventListener("online", wake);
      window.addEventListener("focus", wake);
      window.addEventListener("omg-engine-ready", wakeReset);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function wakeEventStream(reason: "retry" | "reset"): void {
  streamRequestedEarly = true;
  if (wakeInitialStream) {
    wakeInitialStream();
    return;
  }
  if (wakePending) {
    wakePending(reason);
    return;
  }
  if (!following && listeners.size && !streamLife.signal.aborted) {
    following = true;
    void follow();
  }
}

/** Opens the shared SSE stream immediately (skipping cold-load deferral or reconnect backoff without resetting failure counts). */
export function ensureEventStream(): void {
  wakeEventStream("retry");
}

async function wakeDesktopEngine(stopFirst = false): Promise<EnsureEngineOutcome | undefined> {
  if (!inShell()) return undefined;
  try {
    return (await shellInvoke("ensure_engine", stopFirst ? { stopFirst: true } : {})) as EnsureEngineOutcome | undefined;
  } catch (cause) {
    return { status: "failed", message: cause instanceof Error ? cause.message : String(cause) };
  }
}

/** Actively tries to reconnect (and asks the desktop shell to restart a stopped engine when running in the shell). */
export async function reconnectEngine(options: { stopFirst?: boolean } = {}): Promise<void> {
  setConnection({ status: "reconnecting" });
  if (inShell()) {
    autoWoke = true;
    const outcome = await wakeDesktopEngine(Boolean(options.stopFirst));
    if (outcome?.status === "failed") {
      setDisconnected(outcome);
      return;
    }
    if (outcome?.status === "navigating") return;
  }
  wakeEventStream("reset");
  const healthy = await engine.health();
  if (!healthy) setDisconnected();
  else if (!listeners.size) setConnection({ status: "connected" });
}

/**
 * Engine events: the ones the page has seen first (from the engine's recent ones on), then each as it comes. The
 * whole page shares one stream, from a second after load (H3). When it drops (the engine restarted, the computer
 * slept, the network went), it comes back by itself: from the last event seen, so none is missed or comes twice; or,
 * when that can't be, with a resync (`onResync`). Returns a function that stops listening.
 */
export function onEvents(listener: (event: EngineEvent) => void): () => void {
  for (let i = seenHead; i < seen.length; i++) {
    const event = seen[i];
    if (event) listener(event);
  }
  listeners.add(listener);
  listenerSnapshot = undefined;
  if (!following && !streamLife.signal.aborted) {
    following = true;
    void follow();
  }
  return () => {
    if (listeners.delete(listener)) listenerSnapshot = undefined;
  };
}

async function follow(): Promise<void> {
  await waitInitialStream(streamLife.signal);
  let last = 0;
  let boot = "";
  for (let failures = 0; ; ) {
    await waitUntilActive(streamLife.signal);
    if (streamLife.signal.aborted || !listeners.size) {
      following = false;
      return;
    }
    let openedAt = 0;
    let received = false;
    let unauthorized = false;
    try {
      const stream = engine.events({
        since: last,
        signal: streamLife.signal,
        stallMs: STALL_MS,
        onOpen: (opened) => {
          openedAt = Date.now();
          const first = !streamOpened;
          streamOpened = true;
          const recovered = wasDisconnected;
          wasDisconnected = false;
          autoWoke = false;
          setConnection({ status: "connected" });
          const restarted = boot !== "" && opened.boot !== boot;
          const missed = !restarted && last > 0 && opened.oldest > last + 1;
          boot = opened.boot;
          currentBoot = opened.boot;
          if (first) liveAfter = baselineBoot === opened.boot && Number.isFinite(baselineId) ? Math.min(baselineId, opened.latest) : opened.latest;
          if (!restarted && !missed && !recovered) return;
          if (restarted) last = 0;
          liveAfter = opened.latest;
          clearSeen();
          for (const each of Array.from(resyncs)) each();
        },
      });
      for await (const event of stream) {
        received = true;
        if (event.id <= last) continue;
        last = event.id;
        pushSeen(event);
        // A snapshot: a listener added by another one gets this event from the replay, not twice.
        const current = (listenerSnapshot ??= Array.from(listeners));
        for (let i = 0; i < current.length; i++) current[i]!(event);
      }
    } catch (cause) {
      if (cause instanceof EngineCallError && cause.body.code === "unauthorized") unauthorized = true;
    }
    if (streamLife.signal.aborted) {
      following = false;
      return;
    }
    if (unauthorized) {
      following = false;
      streamOpened = false;
      currentBoot = "";
      baselineBoot = "";
      baselineId = Number.POSITIVE_INFINITY;
      wasDisconnected = false;
      autoWoke = false;
      clearSeen();
      setConnection({ status: "connected" });
      for (const each of Array.from(unauthorizedListeners)) each();
      return;
    }
    if (received || (openedAt > 0 && Date.now() - openedAt >= STABLE_STREAM_MS)) failures = 0;
    else failures++;
    if (failures >= DISCONNECT_FAILURES && !updateHolding && isPageActive()) {
      if (inShell() && !autoWoke) {
        autoWoke = true;
        setConnection({ status: "reconnecting" });
        const outcome = await wakeDesktopEngine(false);
        if (streamLife.signal.aborted) {
          following = false;
          return;
        }
        if (outcome?.status === "restarted" || outcome?.status === "healthy") {
          failures = 0;
          continue;
        }
        if (outcome?.status === "failed") setDisconnected(outcome);
        else if (outcome?.status !== "navigating") setDisconnected();
      } else if (!inShell()) {
        setDisconnected();
      } else if (connection.status === "reconnecting" && failures > DISCONNECT_FAILURES) {
        setDisconnected();
      }
    }
    const cap = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** Math.min(failures, 6));
    const delay = Math.round(cap * (0.5 + Math.random() * 0.5));
    const outcome = await waitBackoff(delay, streamLife.signal);
    if (outcome === "reset") {
      failures = 0;
      if (connection.status === "disconnected") autoWoke = false;
    }
  }
}

/** Generation jobs (paid entries) running now, kept current from the event stream; only those in `root` when given. */
export function useGenerating(paid: Set<string>, root?: string, onFinished?: (job: JobState) => void): JobState[] {
  const [jobs, setJobs] = useState(new Map<string, JobState>());
  const finished = useRef(onFinished);
  finished.current = onFinished;

  useEffect(() => {
    let stopped = false;
    let stop = () => {};
    // Not every job: reading the project is a job too, and refreshing on those would never end.
    const mine = (job: Partial<JobState>) => paid.has(job.entry ?? "") && (!root || samePath(job.cwd ?? "", root) || within(root, job.cwd ?? "") !== undefined);
    const update = (change: (next: Map<string, JobState>) => void) =>
      setJobs((current) => {
        const next = new Map(current);
        change(next);
        return next;
      });
    // No generators known yet (the catalog is still loading): nothing to show.
    if (!paid.size) return;
    void (async () => {
      await pageSettled;
      if (stopped) return;
      let ready = false;
      const buffered: EngineEvent[] = [];
      let known = new Map<string, JobState>();
      const apply = (event: EngineEvent) => {
        const data = event.data as JobState;
        if (event.type === "job.started" && mine(data)) {
          known.set(data.id, { ...data, status: "running", startedAt: event.at });
          update((next) => next.set(data.id, known.get(data.id)!));
        } else if (event.type === "job.progress" && known.has(data.id)) {
          update((next) => next.has(data.id) && next.set(data.id, { ...next.get(data.id)!, progress: data.progress! }));
        } else if (event.type === "job.finished" && (known.has(data.id) || mine(data))) {
          const job = known.get(data.id) ?? data;
          known.delete(data.id);
          update((next) => next.delete(data.id));
          finished.current?.(job);
        }
      };
      // Subscribe before the snapshot request so a completion observed mid-request still refreshes Assets once.
      stop = onNewEvents((event) => {
        if (!ready) buffered.push(event);
        else apply(event);
      });
      const listed = (await engine.run("jobs_list", { running: true }).catch(() => undefined))?.data as { jobs: JobState[] } | undefined;
      if (stopped) return;
      known = new Map((listed?.jobs ?? []).filter(mine).map((job) => [job.id, job]));
      setJobs(new Map(known));
      ready = true;
      for (const event of buffered) apply(event);
      buffered.length = 0;
    })();
    return () => {
      stopped = true;
      stop();
    };
  }, [paid, root]);

  return [...jobs.values()];
}

/** The time now, updated every second while `on`, for running clocks. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

/** "4m ago", "Just now", or the date after a week: as OhMyGame's project cards say it (project-card.tsx projectTime). */
export function ago(value: string, now = new Date()): string {
  const at = new Date(value);
  const elapsed = now.getTime() - at.getTime();
  if (!Number.isFinite(elapsed) || elapsed < 60_000) return t("projectCard.editedJustNow");
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return t("projectCard.editedMinutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("projectCard.editedHours", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("projectCard.editedDays", { count: days });
  return at.toLocaleDateString(language(), { month: "short", day: "numeric", ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}
