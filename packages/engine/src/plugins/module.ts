// Plugins: folders with an omg-plugin.json whose entries join the catalog under the plugin's name
// (`omg elevenlabs speak`). `omg plugin add` installs from a folder or a GitHub release into <home>/plugins/;
// <home>/plugins.json lists what is installed. Keys live with the sign-in (keychain or a private file) and only
// the engine uses them. See docs/plugins.md.
import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { Default } from "typebox/value";
import { isLoopbackHostname, MAX_PLUGIN_CATEGORIES, PLUGIN_CATEGORIES, type EntryDescriptor, type PluginChangedEvent, type PluginDiagnostic, type PluginEventData, type PluginLogsEvent } from "@omg/protocol";
import { type CallContext, defineEntry, requireLocal, type Entry } from "../core/entry.ts";
import { EngineError } from "../core/errors.ts";
import type { Check, EngineModule } from "../core/module.ts";
import { changeSettings, chosenPlugin, claimStudioFolder, findProject, PROJECT_FILE, projectFileText, projectPlugins, projectPluginsFrom, projectRoot } from "../project/paths.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { DEFAULT_GITIGNORE, pluginTemplates, templatesOf } from "../project/templates.ts";
import { skillsOf } from "../skills/library.ts";
import { cleanBaseUrl, sameOrigin } from "../providers/custom.ts";
import { providerKeys } from "../providers/module.ts";
import { isOfficialSource, officialMarketSource, officialSharedProvider, PROVIDERS, sharedProvider } from "../providers/specs.ts";
import { Secret } from "../core/secrets.ts";
import { parseJson, parseStored, readText, refuseUnreadable, replaceFile, stringMapsOf, type Stored } from "../core/stored.ts";
import { ENGINE_VERSION } from "../core/version.ts";
import { BUNDLED_NAME, bundledFolder, bundledPluginsSync, providerMediaKinds } from "./seeds.ts";
import { categoryNotes, checkEntry, ENDPOINT_ID, endpointOriginOf, endpointSecretKey, endpointSecretPrefix, entryPrefix, type EntrySpec, iconOf, type Manifest, MANIFEST, MAX_PLUGIN_ENDPOINTS, MEDIA, type MediaKind, PACKAGED_BUNDLE, PLUGIN_NAME, pluginSecretsStatus, readManifest, tooNew, validatePluginCategories, wordsIn } from "./manifest.ts";
import { DATA } from "./programs.ts";
import { ManagedProcesses } from "./processes.ts";
import { agentPrograms, invalidatePluginAgents, pluginAgents, pluginProgram, pluginPrograms, setProgram } from "../chat/agents.ts";
import { PluginProcesses } from "./runner.ts";
import { newer } from "../update/module.ts";
import { downloadPlugin, hydrateIndexIcons, indexUrl, keptIndex, type MarketPlugin, readIndex, refreshIntervalMs } from "./market.ts";
import { type CachedPluginModels, type CachedPluginSpecs, type GitHubCachedRelease, type Installed, type PluginState as State, PluginStore, ReviewStore, type StoredPluginEndpoint } from "./store.ts";
import { applyDynamicModels, type DynamicModelOverlay, modelSourceInput, modelSourceProblems, parseDynamicModels } from "./dynamic-models.ts";
import { PLUGIN_PROJECT_NOTES, syncPluginSkill, writePluginSkillFiles } from "./plugin-skill.ts";
import { pluginUiNotes } from "./ui-lint.ts";
import { pluginFiles, scaffold } from "./scaffold.ts";
import { pluginHost, withDefaults } from "./host.ts";
import { download, fetchReleaseMeta, hashFolder, parseGitHubSource, unpack } from "./archive.ts";
import { folderProblems } from "./check.ts";
import { publishPlugin } from "./publish.ts";
import { pluginPages } from "./pages.ts";
import { pluginEvents } from "./events.ts";
import { copyProjectToSandbox, ensurePluginSandbox, resetPluginSandbox, resolvePluginTarget, validateSandboxCopySource } from "./lab.ts";
import { GitHubAccount } from "../github/account.ts";
import { REPOSITORY_NAME_PATTERN } from "../github/commit.ts";
import { cleanUserPath, expandTilde, isWithinPath, relativePath, samePath, shellPath } from "../core/relative.ts";
import { editedSince } from "../core/watch.ts";
import { openFolder, refreshUserPath, userPathRead } from "../core/process.ts";
import { redactSecrets } from "../core/redact.ts";
import { formatBytes } from "../share/pack.ts";

/** What a plugin's keys are and where each goes, for lists and previews; an older bundled copy inherits secret titles from the shipped copy. */
const keyFacts = (manifest: Manifest | undefined, shipped?: Manifest) => {
  const optionalKeys = Object.entries(manifest?.secrets ?? {})
    .filter(([, spec]) => Boolean(spec.optional))
    .map(([key]) => key);
  return {
    keyNotes: Object.fromEntries(Object.entries(manifest?.secrets ?? {}).map(([key, { about }]) => [key, about])),
    keyTitles: Object.fromEntries(
      Object.entries(manifest?.secrets ?? {}).flatMap(([key, { title }]) => {
        const resolved = title ?? shipped?.secrets[key]?.title;
        return resolved ? [[key, resolved]] : [];
      }),
    ),
    keyHosts: Object.fromEntries(Object.entries(manifest?.secrets ?? {}).map(([key, { hosts }]) => [key, hosts])),
    ...(optionalKeys.length ? { optionalKeys } : {}),
  };
};

const MAX_PLUGIN_LOGS = 200;
const STARTUP_CONCURRENCY = 4;
const SHA256 = /^[0-9a-f]{64}$/;
const BUILT_IN_AGENTS = new Set(["pi", "claude", "codex"]);

interface ChangedFacets {
  pages?: boolean;
  entries?: boolean;
  skills?: boolean;
  agents?: boolean;
  metadata?: boolean;
}

interface Loaded {
  manifest: Manifest;
  revision: number;
  scopeKey?: string;
  process?: PluginProcesses;
  entries: string[];
  /** Base entry specs before dynamic model overlays are applied (for zero-spawn recompilation on refresh). */
  baseSpecs?: EntrySpec[];
  /** Code/folder identity base used with `baseSpecs` and secret digests to derive the models cache key. */
  modelCacheBaseKey?: string;
  /** Installed source recorded at load time (for computing effective shared-provider secret digests). */
  modelCacheSource?: string;
  /** True when the plugin was loaded from `plugins-spec-cache.json` and should clear it on load-failure errors. */
  usedSpecCache?: boolean;
  problems: string[];
  incompatible?: string;
  fatalProblem?: boolean;
  changed?: ChangedFacets;
}

/** True when `next` shrinks permissions or capabilities relative to `prev`, forbidding fallback to `prev` on a failed reload. */
function permissionsShrank(prev: Manifest, next: Manifest): boolean {
  for (const [key, spec] of Object.entries(prev.secrets)) {
    const after = next.secrets[key];
    if (!after) return true;
    for (const host of spec.hosts) if (!after.hosts.includes(host)) return true;
  }
  if (prev.endpoints && !next.endpoints) return true;
  for (const [prog, spec] of Object.entries(prev.programs)) {
    const after = next.programs[prog];
    if (!after || JSON.stringify(after.find) !== JSON.stringify(spec.find)) return true;
  }
  const nextUses = new Set(next.uses ?? []);
  for (const wanted of prev.uses ?? []) if (!nextUses.has(wanted)) return true;
  if (JSON.stringify(prev.agents ?? []) !== JSON.stringify(next.agents ?? [])) return true;
  return false;
}

/** Extracts qualified model IDs currently advertised by a plugin's `provides` descriptors in the catalog. */
function descriptorModelIds(entries: readonly Entry[]): string[] {
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.descriptor.provides) continue;
    const owner = entry.descriptor.command[0]!;
    const props = (entry.descriptor.input as { properties?: Record<string, { enum?: unknown[]; anyOf?: { const?: unknown }[]; const?: unknown }> }).properties;
    const modelProp = props?.model;
    const raw =
      modelProp?.enum ??
      modelProp?.anyOf?.map((item) => item.const) ??
      (modelProp?.const !== undefined ? [modelProp.const] : undefined);
    const emptyModelList =
      (Array.isArray(modelProp?.enum) && modelProp.enum.length === 0) ||
      (Array.isArray(modelProp?.anyOf) && modelProp.anyOf.length === 0);
    if (Array.isArray(raw) && raw.length > 0) {
      for (const value of raw) if (typeof value === "string") ids.push(`${owner}/${value}`);
    } else if (!emptyModelList) {
      ids.push(`${owner}/${entry.descriptor.command.slice(1).join("-")}`);
    }
  }
  return ids;
}

/**
 * The plugins that come with OhMyGame as part of it: one that adds agents, one that provides media from a shipped
 * seed, or one Settings › Providers names as a company's models. They count as installed from the start
 * (`plugin list --all`), and nothing removes them.
 */
const comesInstalled = (manifest: Manifest, provides?: readonly MediaKind[]) =>
  Boolean(manifest.agents?.length) ||
  Boolean(provides?.length) ||
  PROVIDERS.some((provider) => provider.plugin?.name === manifest.name);

const TOOL_CATEGORIES = new Set(PLUGIN_CATEGORIES.filter((category) => category.group !== "models" && category.group !== "agents").map((category) => category.id));

/** Whether a plugin is a project tool, panel, or engine (rather than a global coding agent or AI model service). */
function isProjectTool(manifest: Manifest | undefined, provides: readonly string[] = []): boolean {
  if (!manifest) return true;
  if (manifest.pages?.some((page) => page.place === "project") || manifest.skills || manifest.templates || manifest.web) return true;
  const categories = manifest.categories ?? [];
  if (categories.includes("engine")) return true;
  if (manifest.agents?.length || categories.includes("agent")) return false;
  if (provides.length || categories.includes("gateway") || categories.includes("model")) return false;
  if (Object.keys(manifest.secrets).length && !categories.some((category) => TOOL_CATEGORIES.has(category))) return false;
  return true;
}

/** A plugin's pages as the web UI places them, without their files. */
const pagesOf = (manifest: Manifest) => (manifest.pages ?? []).map(({ file: _file, ...page }) => page);

export function pluginsModule(): EngineModule {
  return ({ home, release, catalog, config, log, loading, check, ask, publish, subscribe, activity, files, pageCalls, scopeResolver, onRelease, plugins: inventory }) => {
    const cacheRelease = release ?? ENGINE_VERSION;
    const store = new PluginStore(home, cacheRelease, log);
    const reviews = new ReviewStore();
    const folder = store.pluginsDir;
    const stateFile = store.stateFile;
    const inFlightRunners = new Set<PluginProcesses>();
    const drainingRunners = new Set<PluginProcesses>();
    const keys = new Secret(home, "plugin-keys.json", "plugin keys");
    const loaded = new Map<string, Loaded>();
    const revisions = new Map<string, number>();
    const revisionOf = (name: string) => revisions.get(name) ?? loaded.get(name)?.revision ?? 0;
    const nextRevision = (name: string) => {
      const next = (revisions.get(name) ?? 0) + 1;
      revisions.set(name, next);
      return next;
    };
    const stopInventorySub = inventory.subscribe(() => invalidatePluginAgents(home));
    config.onChange((key) => {
      if (key !== "network.proxy" && key !== "network.bypass") return;
      for (const current of loaded.values()) current.process?.servers.recycle();
    });
    /** Per-plugin runtime logs kept in memory (ring buffer), with stored keys redacted on write. */
    const pluginLogs = new Map<string, PluginDiagnostic[]>();
    /** Plugins linked with `omg plugin dev`: stops watching their folders and clears any pending reload timer. */
    const watchers = new Map<string, () => void>();
    let closing = false;
    const beginClosing = () => {
      if (closing) return;
      closing = true;
      for (const close of watchers.values()) close();
      watchers.clear();
      for (const runner of inFlightRunners) runner.stop();
      for (const runner of drainingRunners) runner.stop();
      drainingRunners.clear();
    };
    // Loading, installing and removing take turns, so a load at start can't land after an install replaced it.
    let busy: Promise<unknown> = Promise.resolve();
    const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
      const turn = busy.then(work);
      busy = turn.catch(() => {});
      return turn;
    };

    const loadState = () => store.loadState();
    const readState = () => store.readState();
    const installedOf = (state: State, name: string): Installed | undefined => (Object.hasOwn(state.plugins, name) ? state.plugins[name] : undefined);
    const writeState = async (state: State) => {
      await store.writeState(state);
      inventory.refresh();
    };
    const shared = providerKeys(home);
    /** Each plugin's own keys, as stored: what writes start from. */
    const loadKeys = (strict = false): Stored<Record<string, Record<string, string>>> => parseStored(keys.read({ strict }), {}, stringMapsOf);
    const ownKeys = () => loadKeys().value;
    let cachedSecrets: string[] | undefined;
    const keyDigest = (value: string | undefined) => (value ? createHash("sha256").update(value).digest("hex") : "");
    const sharedKeyDigests = new Map<string, string>(
      Object.entries(shared.read()).map(([id, value]) => [id, keyDigest(value)]),
    );
    const publishSecretChanged = (plugin: string, key: string, configured: boolean) => {
      publish("plugin.event", {
        event: "secret.changed",
        plugin,
        data: { key, configured },
      } satisfies PluginEventData);
    };
    type RefreshModelsResult = { text: string; data: { plugin: string; added: string[]; removed: string[]; total: number; models: string[]; truncated: boolean } };
    interface RefreshFlight {
      promise: Promise<RefreshModelsResult>;
      controller: AbortController;
      waiters: number;
    }
    const refreshingModels = new Map<string, RefreshFlight>();
    const activeModelSources = new Set<string>();
    const modelEpoch = new Map<string, number>();
    const bumpModelEpoch = (name: string) => modelEpoch.set(name, (modelEpoch.get(name) ?? 0) + 1);
    const awaitRefreshFlight = (flight: RefreshFlight, signal: AbortSignal): Promise<RefreshModelsResult> => {
      if (signal.aborted) return Promise.reject(new EngineError("cancelled", "Cancelled"));
      flight.waiters++;
      return new Promise<RefreshModelsResult>((resolve, reject) => {
        let settled = false;
        const release = () => {
          if (settled) return false;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          flight.waiters = Math.max(0, flight.waiters - 1);
          return true;
        };
        const onAbort = () => {
          if (!release()) return;
          if (flight.waiters === 0) flight.controller.abort();
          reject(new EngineError("cancelled", "Cancelled"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        flight.promise.then(
          (result) => {
            if (release()) resolve(result);
          },
          (cause) => {
            if (release()) reject(cause);
          },
        );
      });
    };
    let resetDynamicModelsRef: ((name: string) => Promise<void>) | undefined;
    const stopSharedSub = shared.onChange((providerId) => {
      cachedSecrets = undefined;
      const next = keyDigest(shared.read()[providerId]);
      const prev = sharedKeyDigests.get(providerId) ?? "";
      if (next === prev) return;
      sharedKeyDigests.set(providerId, next);
      const state = loadState().value.plugins;
      const invalidated = new Set<string>();
      for (const [name, current] of loaded) {
        const source = state[name]?.source;
        for (const [secret, spec] of Object.entries(current.manifest.secrets)) {
          const provider = officialSharedProvider(name, secret, source, spec.hosts, approvedSharedHosts(name, secret));
          if (provider?.id !== providerId) continue;
          publishSecretChanged(name, secret, Boolean(next));
          bumpModelEpoch(name);
          invalidated.add(name);
          if (prev && current.baseSpecs?.some((item) => item.provides && item.modelSource)) {
            void resetDynamicModelsRef?.(name);
          }
        }
      }
      // Also clear cached dynamic models for a disabled official provider plugin when its shared key rotates/clears.
      const officialPlugin = PROVIDERS.find((item) => item.id === providerId)?.plugin?.name;
      if (officialPlugin && !invalidated.has(officialPlugin)) {
        bumpModelEpoch(officialPlugin);
        void resetDynamicModelsRef?.(officialPlugin);
      }
    });
    const collectSecrets = (): string[] => [
      ...Object.values(ownKeys()).flatMap((map) => Object.values(map)),
      ...Object.values(shared.read()),
    ].filter((secret) => secret.length >= 6);
    const secretCache = () => (cachedSecrets ??= collectSecrets());
    /** Keeps each plugin's own keys; refuses over ones it can't read. */
    const writeKeys = (all: Record<string, Record<string, string>>) => {
      refuseUnreadable(loadKeys(true), `The plugin keys (in ${keys.keptIn})`);
      for (const name of Object.keys(all)) if (!Object.keys(all[name]!).length) delete all[name];
      if (Object.keys(all).length) keys.write(JSON.stringify(all));
      else keys.delete();
      cachedSecrets = undefined;
    };
    /** Approved hosts for a shared official provider key: test overrides via OMG_PLUGINS_DIR may use local hosts in non-packaged builds; packaged bundles strictly use PROVIDERS. */
    const approvedSharedHosts = (name: string, secret: string): readonly string[] | undefined => {
      if (PACKAGED_BUNDLE || !process.env.OMG_PLUGINS_DIR) return undefined;
      const root = bundledFolder(release);
      if (!root) return undefined;
      const manifestPath = path.join(root, name, MANIFEST);
      if (!existsSync(manifestPath)) return undefined;
      try {
        const raw = parseJson(readText(manifestPath) ?? "") as { secrets?: Record<string, { hosts?: unknown }> };
        const hosts = raw.secrets?.[secret]?.hosts;
        return Array.isArray(hosts) && hosts.every((host): host is string => typeof host === "string") ? hosts : undefined;
      } catch {
        return undefined;
      }
    };
    const loadEndpoints = () => store.readEndpoints();
    const endpointsFor = (name: string, allEndpoints = loadEndpoints().value): Record<string, StoredPluginEndpoint> => allEndpoints[name] ?? {};
    const endpointRowsFor = (name: string, allKeys = ownKeys(), allEndpoints = loadEndpoints().value) =>
      Object.entries(endpointsFor(name, allEndpoints)).map(([id, ep]) => {
        const origin = endpointOriginOf(ep.url);
        return {
          id,
          ...(ep.label ? { label: ep.label } : {}),
          url: ep.url,
          hasSecret: Boolean(origin && allKeys[name]?.[endpointSecretKey(id, origin)]),
        };
      });
    const requireEndpointsManifest = async (plugin: string, cwd?: string) => {
      const state = await readState();
      const installedState = installedOf(state, plugin);
      if (installedState?.studio) await assertStudioAccess(installedState, cwd, plugin);
      const current = loaded.get(plugin) ?? (installedState?.studio ? await ensureStudioLoaded(plugin) : undefined);
      const shipped =
        !current && !installedState
          ? bundledPluginsSync(release).find((each) => each.manifest.name === plugin && comesInstalled(each.manifest, each.provides))
          : undefined;
      const manifest =
        current?.manifest ??
        (installedState
          ? await readManifest(installedState.dev ? installedState.source : path.join(folder, plugin)).catch(() => undefined)
          : shipped?.manifest);
      if (!manifest) throw new EngineError("not_found", `No installed plugin ${plugin}`, { next: "omg plugin list" });
      if (!manifest.endpoints) throw new EngineError("invalid_input", `${plugin} does not declare user-configured endpoints.`);
      return { manifest, shipped };
    };
    const effectivePluginKeys = (
      name: string,
      manifest: Manifest,
      source: string | undefined,
      allOwn = ownKeys(),
      providers = shared.read(),
    ): Record<string, string> => {
      const own = { ...allOwn[name] };
      for (const [secret, spec] of Object.entries(manifest.secrets)) {
        const provider = officialSharedProvider(name, secret, source, spec.hosts, approvedSharedHosts(name, secret));
        if (provider && providers[provider.id]) own[secret] = providers[provider.id]!;
      }
      return own;
    };
    /** Composite cache key binding cached dynamic models to plugin code/folder, base specs, endpoints, and secret digests (never raw secrets). */
    const computeModelCacheKey = (
      name: string,
      manifest: Manifest,
      source: string | undefined,
      baseKey: string | undefined,
      baseSpecs: readonly EntrySpec[],
    ): string | undefined => {
      if (!baseKey || !baseSpecs.some((spec) => spec.provides && spec.modelSource)) return undefined;
      const effective = effectivePluginKeys(name, manifest, source);
      const secrets = Object.keys(manifest.secrets)
        .sort()
        .map((key) => [key, keyDigest(effective[key])]);
      const endpoints = manifest.endpoints
        ? Object.entries(endpointsFor(name))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([id, ep]) => {
              const origin = endpointOriginOf(ep.url);
              return [id, ep.url, keyDigest(origin ? effective[endpointSecretKey(id, origin)] : undefined)];
            })
        : [];
      return createHash("sha256").update(JSON.stringify({ baseKey, specs: baseSpecs, secrets, endpoints })).digest("hex");
    };
    /** The keys plugins use: their own, with a provider's shared key only for its official plugin and approved hosts. */
    const readKeys = (): Record<string, Record<string, string>> => {
      const state = loadState().value.plugins;
      const all = ownKeys();
      const providers = shared.read();
      for (const [name, current] of loaded) {
        const effective = effectivePluginKeys(name, current.manifest, state[name]?.source, all, providers);
        if (Object.keys(effective).length) all[name] = effective;
      }
      return all;
    };
    const isStudioOwner = async (studioRoot: string, cwd: string | undefined): Promise<boolean> => {
      if (!cwd) return false;
      const [realStudio, realCwd] = await Promise.all([
        realpath(studioRoot).catch(() => path.resolve(studioRoot)),
        realpath(cwd).catch(() => path.resolve(cwd)),
      ]);
      return isWithinPath(realStudio, realCwd);
    };
    const assertStudioAccess = async (installed: Installed | undefined, cwd: string | undefined, name: string): Promise<void> => {
      if (!installed?.studio) return;
      if (!(await isStudioOwner(installed.studio, cwd))) {
        throw new EngineError("not_found", `No plugin ${name}`, { next: "omg plugin list" });
      }
    };
    const resolvePluginRuntime = async (
      name: string,
      cwd: string | undefined,
      options: { wake?: boolean } = {},
    ): Promise<Loaded | undefined> => {
      const installed = installedOf(await readState(), name);
      if (installed?.studio) {
        if (!(await isStudioOwner(installed.studio, cwd))) return undefined;
      }
      const existing = loaded.get(name);
      if (existing) return existing;
      if (options.wake !== false && installed?.dev && installed.studio && !installed.disabled) {
        return ensureStudioLoaded(name);
      }
      return undefined;
    };
    scopeResolver(async (cwd, opts) => {
      if (!cwd) return undefined;
      const realCwd = await realpath(cwd).catch(() => path.resolve(cwd));
      const state = loadState().value.plugins;
      let matchedStudio: string | undefined;
      const toWake: string[] = [];
      for (const [pluginName, installed] of Object.entries(state)) {
        if (!installed.dev || !installed.studio || installed.disabled) continue;
        const realStudio = await realpath(installed.studio).catch(() => path.resolve(installed.studio!));
        if (!isWithinPath(realStudio, realCwd)) continue;
        matchedStudio = realStudio;
        if (opts?.wake && !loaded.has(pluginName)) toWake.push(pluginName);
      }
      if (toWake.length) {
        for (const pluginName of toWake) await ensureStudioLoaded(pluginName).catch(() => undefined);
      }
      return matchedStudio;
    });
    // Redact the full text BEFORE truncating so a secret crossing the length boundary never leaves a visible prefix.
    const redactLog = (text: string, secrets = secretCache()): string => {
      const clean = redactSecrets(text.trim(), { known: secrets, replacement: "[redacted]", minKnownLength: 1 });
      return clean.length > 1000 ? `${clean.slice(0, 1000)}…` : clean;
    };
    const errorCountOf = (name: string) => {
      const rev = revisionOf(name);
      return (pluginLogs.get(name) ?? []).filter((entry) => entry.level === "error" && (entry.revision === undefined || entry.revision === rev)).length;
    };
    const historicalErrorCountOf = (name: string) => {
      const rev = revisionOf(name);
      return (pluginLogs.get(name) ?? []).filter((entry) => entry.level === "error" && entry.revision !== undefined && entry.revision < rev).length;
    };
    const recordLog = (
      name: string,
      level: "info" | "error",
      text: string,
      meta?: {
        page?: string;
        instance?: string;
        entry?: string;
        source?: PluginDiagnostic["source"];
        revision?: number;
      },
    ) => {
      const clean = redactLog(text);
      if (!clean) return;
      const revision = meta?.revision ?? revisionOf(name);
      const list = pluginLogs.get(name) ?? [];
      const at = new Date().toISOString();
      const last = list[list.length - 1];
      let recorded: PluginDiagnostic;
      if (
        last &&
        last.level === level &&
        last.text === clean &&
        last.revision === revision &&
        last.page === meta?.page &&
        last.source === meta?.source &&
        last.entry === meta?.entry
      ) {
        last.at = at;
        last.occurrences = (last.occurrences ?? 1) + 1;
        recorded = last;
      } else {
        recorded = {
          at,
          level,
          text: clean,
          revision,
          ...(meta?.page ? { page: meta.page } : {}),
          ...(meta?.instance ? { instance: meta.instance } : {}),
          ...(meta?.entry ? { entry: meta.entry } : {}),
          ...(meta?.source ? { source: meta.source } : {}),
        };
        list.push(recorded);
        if (list.length > MAX_PLUGIN_LOGS) list.splice(0, list.length - MAX_PLUGIN_LOGS);
        pluginLogs.set(name, list);
      }
      if (!closing) {
        publish("plugin.logs", {
          plugin: name,
          revision: revisionOf(name),
          errorCount: errorCountOf(name),
          historicalErrorCount: historicalErrorCountOf(name),
          entry: recorded,
        } satisfies PluginLogsEvent);
      }
    };
    interface StagedRetentionPurge {
      dataBackup?: string;
      previousKeys?: Record<string, string>;
      previousEndpoints?: Record<string, StoredPluginEndpoint>;
      previousPrograms: [string, string][];
    }

    /**
     * Stages cleanup of keys, endpoints, AI consent, program overrides, and `plugin-data/<name>` left by `--keep-data`
     * when a different source installs the same plugin name. Keeps backups inside `stageParent` so rollback restores them intact.
     */
    const stageRetainedPurge = async (
      state: State,
      name: string,
      source: string,
      _manifest: Manifest | undefined,
      stageParent: string,
    ): Promise<StagedRetentionPurge | undefined> => {
      const keptSource = state.retained && Object.hasOwn(state.retained, name) ? state.retained[name] : undefined;
      if (!keptSource) return undefined;
      const sameOwner = keptSource === source || (isOfficialSource(name, keptSource) && isOfficialSource(name, source));
      delete state.retained![name];
      if (!Object.keys(state.retained!).length) delete state.retained;
      if (sameOwner) return undefined;
      // Refuse cross-owner installation if existing keys or endpoints cannot be read cleanly, so a new owner never inherits stale secrets/origins later.
      const loadedKeys = loadKeys(true);
      refuseUnreadable(loadedKeys, `The plugin keys (in ${keys.keptIn})`);
      const loadedEndpoints = loadEndpoints();
      refuseUnreadable(loadedEndpoints, store.endpointsFile);
      const purge: StagedRetentionPurge = { previousPrograms: [] };
      const dataPath = dataOf(name);
      try {
        // Move retained data to stageParent FIRST; if moving fails, keys and programs have not been mutated yet.
        if (existsSync(dataPath)) {
          const backup = path.join(stageParent, "retained-data");
          await replaceFile(dataPath, backup);
          purge.dataBackup = backup;
        }
        const allEndpoints = { ...loadedEndpoints.value };
        if (Object.hasOwn(allEndpoints, name) && allEndpoints[name]) {
          purge.previousEndpoints = { ...allEndpoints[name] };
          delete allEndpoints[name];
          await store.writeEndpoints(allEndpoints);
        }
        const all = loadedKeys.value;
        if (Object.hasOwn(all, name) && all[name]) {
          purge.previousKeys = { ...all[name] };
          delete all[name];
          writeKeys(all);
        }
        if (state.ai?.includes(name)) {
          state.ai = state.ai.filter((each) => each !== name);
          if (!state.ai.length) delete state.ai;
        }
        // Clear every saved `<name>/<program>` override regardless of what the incoming manifest declares.
        for (const [program, saved] of pluginPrograms(home, name)) {
          purge.previousPrograms.push([program, saved]);
          setProgram(home, `${name}/${program}`, undefined);
        }
        return purge;
      } catch (cause) {
        // Best-effort undo any partial purge steps before propagating the error.
        await restoreRetainedPurge(name, purge);
        throw cause;
      }
    };

    const restoreRetainedPurge = async (name: string, purge: StagedRetentionPurge | undefined): Promise<boolean> => {
      if (!purge) return true;
      let ok = true;
      if (purge.previousEndpoints) {
        try {
          const allEndpoints = { ...loadEndpoints().value };
          allEndpoints[name] = { ...purge.previousEndpoints };
          await store.writeEndpoints(allEndpoints);
        } catch (cause) {
          log(`plugin ${name}: failed to restore retained endpoints: ${cause instanceof Error ? cause.message : String(cause)}`);
          ok = false;
        }
      }
      if (purge.previousKeys) {
        try {
          const all = ownKeys();
          all[name] = { ...purge.previousKeys };
          writeKeys(all);
        } catch (cause) {
          log(`plugin ${name}: failed to restore retained keys: ${cause instanceof Error ? cause.message : String(cause)}`);
          ok = false;
        }
      }
      for (const [program, saved] of purge.previousPrograms) {
        try {
          setProgram(home, `${name}/${program}`, saved);
        } catch (cause) {
          log(`plugin ${name}: failed to restore retained program ${program}: ${cause instanceof Error ? cause.message : String(cause)}`);
          ok = false;
        }
      }
      if (purge.dataBackup && existsSync(purge.dataBackup)) {
        try {
          await rm(dataOf(name), { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
          await replaceFile(purge.dataBackup, dataOf(name));
        } catch (cause) {
          log(`plugin ${name}: failed to restore retained data from ${purge.dataBackup}: ${cause instanceof Error ? cause.message : String(cause)}`);
          ok = false;
        }
      }
      return ok;
    };

    const allowsAi = (name: string) => loadState().value.ai?.includes(name) ?? false;
    /** Lets the plugin use the person's AI (`plugin_ai`), or stops it; inside `exclusive`. */
    const letUseAi = async (name: string, allow: boolean) => {
      const stored = loadState();
      refuseUnreadable(stored, stateFile);
      const state = stored.value;
      const others = (state.ai ?? []).filter((each) => each !== name);
      state.ai = allow ? [...others, name] : others;
      if (!state.ai.length) delete state.ai;
      await writeState(state);
    };
    const processes = new ManagedProcesses({
      redact: (text) => redactLog(text),
      onLog: recordLog,
      onChange: (event) => {
        activity();
        publish("plugin.event", {
          event: "process.changed",
          plugin: event.plugin,
          ...(event.project ? { project: event.project } : {}),
          data: {
            id: event.id,
            program: event.program,
            status: event.status,
            ...(event.pid !== undefined ? { pid: event.pid } : {}),
            ...(event.status === "exited" ? { exitCode: event.exitCode ?? null, signal: event.signal ?? null, ...(event.stopped ? { stopped: true } : {}) } : {}),
          },
        } satisfies PluginEventData);
      },
    });
    const { dataOf, programAt, toEntries, pageCall } = pluginHost({
      home,
      catalog,
      ask,
      readKeys,
      readEndpoints: endpointsFor,
      allowsAi,
      ownEntries: (name) => loaded.get(name)?.entries ?? [],
      scopeOf: (name) => loaded.get(name)?.scopeKey,
      processes,
      isRefreshingModels: (name) => activeModelSources.has(name),
    });

    /** The entries a plugin calls, with their commands where this engine has them. */
    const usesOf = (manifest: { uses?: string[] } | undefined) =>
      (manifest?.uses ?? []).map((wanted) => {
        const entry = catalog.get(wanted)?.descriptor;
        return { name: wanted, ...(entry ? { command: entry.command.join(" "), risk: entry.risk, ...(entry.ai ? { ai: true } : {}) } : {}) };
      });


    /** What doesn't fit between its manifest and the entries it loaded: an entry "web" or `modelSource` names that it hasn't. */
    const wiringProblems = (manifest: Manifest, entries: Entry[], specs?: readonly EntrySpec[]): string[] => {
      const has = (entry: string) => entries.some((each) => each.descriptor.name === `${entryPrefix(manifest.name)}_${entry}`);
      const problems: string[] = [];
      if (manifest.web && !has(manifest.web.build)) problems.push(`"web" builds with ${manifest.web.build}, which isn't one of its entries`);
      if (specs) problems.push(...modelSourceProblems(specs));
      return problems;
    };

    const setSpecCache = (name: string, entry: CachedPluginSpecs) => store.setSpecCache(name, entry, () => closing);
    const deleteSpecCache = (name: string) => store.deleteSpecCache(name, () => closing);
    const readValidCachedSpecs = (name: string, version: string, sha256: string, snapshot?: Record<string, CachedPluginSpecs>) =>
      store.readValidCachedSpecs(name, version, sha256, snapshot);
    const setModelsCache = (name: string, entry: CachedPluginModels) => store.setModelsCache(name, entry, () => closing);
    const deleteModelsCache = (name: string) => store.deleteModelsCache(name, () => closing);
    const readValidCachedModels = (
      name: string,
      version: string,
      sha256: string,
      baseSpecs: readonly EntrySpec[],
      snapshot?: Record<string, CachedPluginModels>,
    ) => store.readValidCachedModels(name, version, sha256, baseSpecs, snapshot);

    const applyOverlaysToSpecs = (
      baseSpecs: readonly EntrySpec[],
      overlays: Record<string, DynamicModelOverlay> | undefined,
    ): EntrySpec[] => {
      if (!overlays) return [...baseSpecs];
      return baseSpecs.map((spec) => {
        const overlay = spec.provides && spec.modelSource ? overlays[spec.name] : undefined;
        if (!overlay) return spec;
        const applied = applyDynamicModels(spec, overlay);
        return "spec" in applied ? applied.spec : spec;
      });
    };

    const buildLoadedEntries = (
      name: string,
      manifest: Manifest,
      runner: PluginProcesses,
      specs: readonly EntrySpec[],
      usedSpecCache: boolean,
    ) => {
      const onRunFailure = usedSpecCache
        ? (cause: unknown, entryName: string) => {
            if (!(cause instanceof EngineError) || cause.code !== "failed") return;
            const loadFailed = cause.message.startsWith(`Plugin ${name} couldn't load:`) || cause.message.startsWith(`Plugin ${name} didn't load `);
            if (loadFailed || cause.message === `No entry ${entryName}`) return deleteSpecCache(name);
          }
        : undefined;
      return toEntries(name, manifest, runner, specs as unknown[], onRunFailure ? { onRunFailure } : undefined);
    };

    /** Restores a loaded plugin's static baseline model schemas (must run inside `exclusive`). */
    const restoreBaselineEntries = (name: string): boolean => {
      const current = loaded.get(name);
      if (!current?.process || !current.baseSpecs?.some((spec) => spec.provides && spec.modelSource)) return false;
      const made = buildLoadedEntries(name, current.manifest, current.process, current.baseSpecs, Boolean(current.usedSpecCache));
      const group = `plugin:${name}`;
      const prepared = current.scopeKey
        ? catalog.prepareScopedGroupReplacement(current.scopeKey, group, made.entries)
        : catalog.prepareGroupReplacement(group, made.entries);
      if (prepared.problems.length) return false;
      const changed = current.scopeKey
        ? catalog.commitScopedGroupReplacement(current.scopeKey, prepared)
        : catalog.commitGroupReplacement(prepared);
      current.entries = prepared.entries.map((entry) => entry.descriptor.name);
      return changed;
    };

    /** Unified post-mutation transition when a plugin's keys or endpoints change (must run inside `exclusive`). */
    const onConfigMutation = async (name: string, { resetModels, notifyProviders }: { resetModels: boolean; notifyProviders: boolean }): Promise<void> => {
      bumpModelEpoch(name);
      await deleteModelsCache(name);
      const changed = resetModels ? restoreBaselineEntries(name) : false;
      const current = loaded.get(name);
      const installed = loadState().value.plugins[name];
      if (current?.scopeKey || installed?.studio) return;
      const providesMedia = Boolean(
        current?.entries.some((entryName) => catalog.getForScope(entryName, current.scopeKey)?.descriptor.provides) || installed?.provides?.length,
      );
      if (changed || (notifyProviders && providesMedia)) publish("providers.changed", { provider: name });
    };

    /** Clears cached dynamic models and restores static baseline schemas after a key is replaced or cleared. */
    const resetDynamicModels = (name: string): Promise<void> =>
      exclusive(async () => {
        if (closing) return;
        await onConfigMutation(name, { resetModels: true, notifyProviders: false });
      });
    resetDynamicModelsRef = resetDynamicModels;

    interface LoadOptions {
      useCache?: boolean;
      oneShotDiscovery?: boolean;
      strictCatalog?: boolean;
      devReload?: boolean;
      touchedPages?: boolean;
      touchedSkills?: boolean;
      specSnapshot?: Record<string, CachedPluginSpecs>;
      modelsSnapshot?: Record<string, CachedPluginModels>;
      specBatch?: Map<string, CachedPluginSpecs | null>;
      pendingCatalog?: { group: string; entries: Entry[]; strict?: boolean }[];
    }

    const drainPreviousRunner = (runner: PluginProcesses | undefined) => {
      if (!runner) return;
      drainingRunners.add(runner);
      runner.retireAndDrain(5_000, () => {
        drainingRunners.delete(runner);
      });
    };

    const computeChangedFacets = (
      previous: Loaded | undefined,
      manifest: Manifest,
      entriesChanged: boolean,
      options: LoadOptions,
    ): ChangedFacets => {
      if (!previous) {
        return {
          pages: Boolean(manifest.pages?.length),
          entries: entriesChanged || Boolean(manifest.entries),
          skills: Boolean(manifest.skills),
          agents: Boolean(manifest.agents?.length),
          metadata: true,
        };
      }
      return {
        pages: Boolean(options.touchedPages) || JSON.stringify(previous.manifest.pages ?? []) !== JSON.stringify(manifest.pages ?? []),
        entries: entriesChanged,
        skills: Boolean(options.touchedSkills) || previous.manifest.skills !== manifest.skills,
        agents: JSON.stringify(previous.manifest.agents ?? []) !== JSON.stringify(manifest.agents ?? []),
        metadata:
          previous.manifest.version !== manifest.version ||
          JSON.stringify(previous.manifest.displayName ?? "") !== JSON.stringify(manifest.displayName ?? "") ||
          JSON.stringify(previous.manifest.description) !== JSON.stringify(manifest.description) ||
          JSON.stringify(previous.manifest.categories ?? []) !== JSON.stringify(manifest.categories ?? []) ||
          (previous.manifest.icon ?? "") !== (manifest.icon ?? ""),
      };
    };

    const load = async (name: string, options: LoadOptions = {}): Promise<Loaded | undefined> => {
      if (closing) return undefined;
      const pluginFolder = await realpath(path.join(folder, name));
      if (closing) return undefined;
      const installed = installedOf(loadState().value, name);
      const scopeKey =
        installed?.dev && installed.studio
          ? await realpath(installed.studio).catch(() => path.resolve(installed.studio!))
          : undefined;
      const previous = loaded.get(name);
      const manifest = await readManifest(pluginFolder);
      if (closing) return undefined;
      const group = `plugin:${name}`;
      const recordSpec = async (entry: CachedPluginSpecs | null) => {
        if (options.specBatch) options.specBatch.set(name, entry);
        else if (entry) await setSpecCache(name, entry);
        else await deleteSpecCache(name);
      };
      const stopChangedPrograms = async () => {
        if (!previous) return;
        const changedPrograms = new Set<string>();
        for (const [programName, prevSpec] of Object.entries(previous.manifest.programs)) {
          const nextSpec = manifest.programs[programName];
          if (!nextSpec || JSON.stringify(prevSpec.find) !== JSON.stringify(nextSpec.find)) changedPrograms.add(programName);
        }
        await processes.stopPrograms(name, changedPrograms);
      };
      const applyCatalog = (entries: Entry[], strict = false): { problems: string[]; changed: boolean } => {
        if (options.pendingCatalog && !scopeKey) {
          options.pendingCatalog.push({ group, entries, strict });
          return { problems: [], changed: entries.length > 0 || (previous?.entries.length ?? 0) > 0 };
        }
        const prepared = scopeKey
          ? catalog.prepareScopedGroupReplacement(scopeKey, group, entries)
          : catalog.prepareGroupReplacement(group, entries);
        if (strict && prepared.problems.length) return { problems: prepared.problems, changed: false };
        const changed = scopeKey
          ? catalog.commitScopedGroupReplacement(scopeKey, prepared)
          : catalog.commitGroupReplacement(prepared);
        return { problems: prepared.problems, changed };
      };
      const keepPreviousOnDevError = (problems: string[]): Loaded | undefined => {
        if (!options.devReload || !previous || previous.incompatible) return undefined;
        if (previous.scopeKey !== scopeKey || permissionsShrank(previous.manifest, manifest)) return undefined;
        const kept: Loaded = {
          ...previous,
          problems: [...problems],
          changed: { pages: false, entries: false, skills: false, agents: false, metadata: false },
        };
        for (const problem of problems) {
          recordLog(name, "error", problem, { source: "load", revision: previous.revision });
          log(`plugin ${name}: ${problem}`);
        }
        loaded.set(name, kept);
        return kept;
      };

      const old = tooNew(manifest, release);
      if (old) {
        drainPreviousRunner(previous?.process);
        await processes.stopPlugin(name);
        if (closing) return undefined;
        pageFiles.clearPlugin(name);
        await recordSpec(null);
        catalog.clearScopedGroup(group);
        catalog.replaceGroup(group, []);
        const revision = nextRevision(name);
        const state: Loaded = {
          manifest,
          revision,
          ...(scopeKey ? { scopeKey } : {}),
          entries: [],
          incompatible: old,
          problems: [`${old}, so its entries are off`],
          changed: computeChangedFacets(previous, manifest, (previous?.entries.length ?? 0) > 0, options),
        };
        for (const problem of state.problems) {
          recordLog(name, "error", problem, { source: "load", revision });
          log(`plugin ${name}: ${problem}`);
        }
        loaded.set(name, state);
        return state;
      }

      if (manifest.entries) {
        const data = dataOf(name);
        await mkdir(data, { recursive: true });
        const realData = await realpath(data);
        if (closing) return undefined;
        const entriesFile = path.join(pluginFolder, manifest.entries);
        // Build & validate candidate BEFORE retiring previous runtime (Staged Swap).
        const runner = new PluginProcesses(name, pluginFolder, entriesFile, realData, (level, text) =>
          recordLog(name, level, text, { source: "process" }),
        );
        try {
          const canCache = Boolean(installed && !installed.dev && manifest.version === installed.version);
          const digest = canCache ? (SHA256.test(installed!.sha256) ? installed!.sha256 : await hashFolder(pluginFolder).catch(() => undefined)) : undefined;
          if (closing) {
            runner.stop();
            return undefined;
          }
          const cached =
            options.useCache && canCache && digest && existsSync(entriesFile)
              ? readValidCachedSpecs(name, manifest.version, digest, options.specSnapshot)
              : undefined;
          const modelCacheBaseKey = installed?.dev ? `dev:${path.resolve(installed.source)}` : digest;
          const modelCacheSource = installed?.source;
          let baseSpecs: EntrySpec[];
          let made: { entries: Entry[]; specs: EntrySpec[]; problems: string[] };
          const usedSpecCache = Boolean(cached);
          const cachedOverlaysFor = (specs: readonly EntrySpec[]) => {
            if (options.modelsSnapshot && !(name in options.modelsSnapshot)) return undefined;
            const modelCacheKey = computeModelCacheKey(name, manifest, modelCacheSource, modelCacheBaseKey, specs);
            return modelCacheKey ? readValidCachedModels(name, manifest.version, modelCacheKey, specs, options.modelsSnapshot) : undefined;
          };
          if (cached) {
            baseSpecs = cached;
            made = buildLoadedEntries(name, manifest, runner, applyOverlaysToSpecs(baseSpecs, cachedOverlaysFor(baseSpecs)), true);
          } else {
            let rawEntries: unknown[];
            inFlightRunners.add(runner);
            try {
              if (closing) {
                runner.stop();
                return undefined;
              }
              rawEntries = await runner.entries(options.oneShotDiscovery ? { oneShot: true } : undefined);
            } finally {
              inFlightRunners.delete(runner);
            }
            if (closing) {
              runner.stop();
              return undefined;
            }
            const parsed = toEntries(name, manifest, runner, rawEntries);
            baseSpecs = parsed.specs;
            if (canCache && digest && !parsed.problems.length) {
              await recordSpec({ version: manifest.version, sha256: digest, release: cacheRelease, specs: baseSpecs });
            } else {
              await recordSpec(null);
            }
            const overlays = cachedOverlaysFor(baseSpecs);
            if (overlays) {
              const overlaid = buildLoadedEntries(name, manifest, runner, applyOverlaysToSpecs(baseSpecs, overlays), false);
              made = { entries: overlaid.entries, specs: overlaid.specs, problems: [...parsed.problems, ...overlaid.problems] };
            } else {
              made = parsed;
            }
          }
          if (closing) {
            runner.stop();
            return undefined;
          }
          const { entries, problems } = made;
          const strict = options.strictCatalog === true;
          const preWiring = wiringProblems(manifest, entries, baseSpecs);
          if (strict && (preWiring.length > 0 || (entries.length === 0 && problems.length > 0))) {
            runner.stop();
            const revision = nextRevision(name);
            const state: Loaded = {
              manifest,
              revision,
              ...(scopeKey ? { scopeKey } : {}),
              entries: [],
              problems: [...problems, ...preWiring],
              fatalProblem: true,
            };
            for (const problem of state.problems) {
              recordLog(name, "error", problem, { source: "load", revision });
              log(`plugin ${name}: ${problem}`);
            }
            loaded.set(name, state);
            return state;
          }
          if (options.devReload && (preWiring.length > 0 || (entries.length === 0 && problems.length > 0))) {
            runner.stop();
            const kept = keepPreviousOnDevError([...problems, ...preWiring]);
            if (kept) return kept;
          }
          // Stage catalog validation before swapping runtimes so strict failures never retire the running copy.
          const preCheck =
            options.pendingCatalog && !scopeKey
              ? undefined
              : scopeKey
                ? catalog.prepareScopedGroupReplacement(scopeKey, group, entries)
                : catalog.prepareGroupReplacement(group, entries);
          if (preCheck && preCheck.problems.length) {
            if (strict) {
              runner.stop();
              const revision = nextRevision(name);
              const state: Loaded = {
                manifest,
                revision,
                ...(scopeKey ? { scopeKey } : {}),
                entries: [],
                problems: [...problems, ...preCheck.problems],
                fatalProblem: true,
              };
              for (const problem of state.problems) {
                recordLog(name, "error", problem, { source: "load", revision });
                log(`plugin ${name}: ${problem}`);
              }
              loaded.set(name, state);
              return state;
            }
            if (options.devReload && entries.length > 0 && preCheck.entries.length === 0) {
              runner.stop();
              const kept = keepPreviousOnDevError([...problems, ...preCheck.problems]);
              if (kept) return kept;
            }
          }

          // Candidate validated: now commit swap cleanly.
          const revision = nextRevision(name);
          const cacheFields = {
            baseSpecs,
            ...(modelCacheBaseKey ? { modelCacheBaseKey } : {}),
            ...(modelCacheSource ? { modelCacheSource } : {}),
            usedSpecCache,
          };
          const draftState: Loaded = {
            manifest,
            revision,
            ...(scopeKey ? { scopeKey } : {}),
            process: runner,
            entries: entries.map((entry) => entry.descriptor.name),
            ...cacheFields,
            problems: [...problems],
          };
          // Store before committing catalog so subscribers reading `loaded` immediately see the new runtime.
          loaded.set(name, draftState);
          let entriesChanged = false;
          if (preCheck) {
            entriesChanged = scopeKey
              ? catalog.commitScopedGroupReplacement(scopeKey, preCheck)
              : catalog.commitGroupReplacement(preCheck);
            problems.push(...preCheck.problems);
          } else {
            const applied = applyCatalog(entries, strict);
            problems.push(...applied.problems);
            entriesChanged = applied.changed;
          }
          // Scope transition (global <-> studio) counts as an entry visibility change.
          if (previous && previous.scopeKey !== scopeKey) entriesChanged = true;
          // Drain previous runtime after the new one is live; rotate page token without wiping Dock presence.
          drainPreviousRunner(previous?.process);
          await stopChangedPrograms();
          if (previous) pageFiles.rotateToken(name);
          const registered =
            options.pendingCatalog && !scopeKey
              ? entries
              : entries.filter((entry) => catalog.getForScope(entry.descriptor.name, scopeKey) === entry);
          const postWiring = options.pendingCatalog && !scopeKey ? preWiring : wiringProblems(manifest, registered, baseSpecs);
          const finalState: Loaded = {
            ...draftState,
            entries: registered.map((entry) => entry.descriptor.name),
            problems: [...problems, ...postWiring],
            ...(postWiring.length ? { fatalProblem: true } : {}),
            changed: computeChangedFacets(previous, manifest, entriesChanged, options),
          };
          for (const problem of finalState.problems) {
            recordLog(name, "error", problem, { source: "load", revision });
            log(`plugin ${name}: ${problem}`);
          }
          loaded.set(name, finalState);
          return finalState;
        } catch (cause) {
          runner.stop();
          if (closing) return undefined;
          const message = cause instanceof Error ? cause.message : String(cause);
          const kept = keepPreviousOnDevError([message]);
          if (kept) return kept;
          drainPreviousRunner(previous?.process);
          await stopChangedPrograms();
          await recordSpec(null);
          const applied = applyCatalog([]);
          const revision = nextRevision(name);
          const state: Loaded = {
            manifest,
            revision,
            ...(scopeKey ? { scopeKey } : {}),
            entries: [],
            problems: [message],
            fatalProblem: true,
            changed: computeChangedFacets(previous, manifest, applied.changed, options),
          };
          recordLog(name, "error", message, { source: "load", revision });
          log(`plugin ${name}: ${message}`);
          loaded.set(name, state);
          return state;
        }
      }

      // Manifest has no entries module.
      drainPreviousRunner(previous?.process);
      await stopChangedPrograms();
      if (closing) return undefined;
      await recordSpec(null);
      const applied = applyCatalog([]);
      if (previous) pageFiles.rotateToken(name);
      const noEntriesWiring = wiringProblems(manifest, []);
      const revision = nextRevision(name);
      const state: Loaded = {
        manifest,
        revision,
        ...(scopeKey ? { scopeKey } : {}),
        entries: [],
        problems: noEntriesWiring,
        ...(noEntriesWiring.length ? { fatalProblem: true } : {}),
        changed: computeChangedFacets(previous, manifest, applied.changed || previous?.scopeKey !== scopeKey, options),
      };
      for (const problem of state.problems) {
        recordLog(name, "error", problem, { source: "load", revision });
        log(`plugin ${name}: ${problem}`);
      }
      loaded.set(name, state);
      return state;
    };

    const unload = async (name: string) => {
      bumpModelEpoch(name);
      watchers.get(name)?.();
      watchers.delete(name);
      loaded.get(name)?.process?.stop();
      await processes.stopPlugin(name);
      await deleteSpecCache(name);
      loaded.delete(name);
      pageFiles.clearPlugin(name);
      catalog.clearScopedGroup(`plugin:${name}`);
      catalog.replaceGroup(`plugin:${name}`, []);
    };

    /** Wakes a dormant Studio-only dev plugin lazily when its Studio or preview is accessed. */
    const ensureStudioLoaded = async (name: string): Promise<Loaded | undefined> => {
      const existing = loaded.get(name);
      if (existing) return existing;
      const installed = (await readState()).plugins[name];
      if (!installed?.dev || !installed.studio || installed.disabled || !existsSync(installed.source)) return undefined;
      return exclusive(async () => {
        const again = loaded.get(name);
        if (again) return again;
        const fresh = (await readState()).plugins[name];
        if (!fresh?.dev || !fresh.studio || fresh.disabled || !existsSync(fresh.source)) return undefined;
        await mkdir(folder, { recursive: true });
        const target = path.join(folder, name);
        if (!existsSync(target)) {
          await rm(target, { recursive: true, force: true, maxRetries: 10 });
          await symlink(fresh.source, target, process.platform === "win32" ? "junction" : "dir");
        }
        watchDev(name, fresh.source);
        return await load(name);
      });
    };

    /** Refuses a plugin made for a newer OhMyGame than this one. */
    const runnable = (manifest: Manifest) => {
      const reason = tooNew(manifest, release);
      if (reason) throw new EngineError("conflict", `${reason}. Update OhMyGame first.`, { next: "omg update" });
    };

    /** A folder named on the command line, from the caller's folder. */
    const folderOf = (given: string, cwd: string | undefined) => path.resolve(cwd ?? process.cwd(), expandTilde(cleanUserPath(given, cwd)));

    /** Resolves `given` to its canonical existing directory for `plugin_dev`, or throws `not_found` / `invalid_input`. */
    const existingFolder = async (given: string, cwd: string | undefined): Promise<string> => {
      const target = folderOf(given, cwd);
      const root = await realpath(target).catch(() => {
        throw new EngineError("not_found", `No folder ${target}`);
      });
      if (!(await stat(root).catch(() => undefined))?.isDirectory()) {
        throw new EngineError("invalid_input", `${target} is not a folder`);
      }
      return root;
    };

    /** Fetches or copies a source into a new folder and reads its manifest; nothing in it runs. */
    const stage = async (
      source: string,
      cwd: string | undefined,
      index = true,
      downloadUrl?: string,
    ): Promise<{ dir: string; root: string; manifest: Manifest; source: string; cleanup(): Promise<void> }> => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "omg-plugin-"));
      const cleanup = () => rm(dir, { recursive: true, force: true });
      try {
        const trimmed = cleanUserPath(source, cwd);
        const local = path.resolve(cwd ?? process.cwd(), expandTilde(trimmed));
        const isTilde = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
        let root: string;
        let recorded: string;
        // A bundled plugin's name wins over a folder of that name here, and so does OhMyGame's own in the index
        // (`godot` is ohmygame/godot); `./fal` is the folder.
        const bundled = BUNDLED_NAME.test(trimmed) ? bundledPluginsSync(release).find((plugin) => plugin.manifest.name === trimmed) : undefined;
        const official = BUNDLED_NAME.test(trimmed) && !bundled && index ? await fromIndex(`ohmygame/${trimmed}`, false) : undefined;
        if (bundled) {
          root = path.join(dir, "plugin");
          await cp(bundled.folder, root, { recursive: true });
          recorded = trimmed;
        } else if (official) {
          root = await unpack(await downloadPlugin(official, config.get("plugins.download").value), dir, official.id);
          recorded = `market:${official.id}`;
        } else if (existsSync(local) || trimmed.startsWith(".") || path.isAbsolute(trimmed) || isTilde) {
          const info = await stat(local).catch(() => undefined);
          if (!info) throw new EngineError("not_found", `No folder ${local}`);
          if (!info.isDirectory()) throw new EngineError("invalid_input", `${local} is not a folder`);
          const realLocal = await realpath(local);
          if (!existsSync(path.join(realLocal, MANIFEST))) {
            throw new EngineError("invalid_input", `No ${MANIFEST} in ${realLocal}`);
          }
          root = path.join(dir, "plugin");
          await cp(realLocal, root, { recursive: true, filter: (from) => !from.split(path.sep).includes(".git") });
          recorded = realLocal;
        } else {
          if (BUNDLED_NAME.test(trimmed))
            throw new EngineError("invalid_input", `${trimmed} is neither a plugin that comes with OhMyGame, a folder, nor ohmygame/${trimmed} in the plugin index`, { next: "omg plugin list --all" });
          const isMarket = trimmed.startsWith("market:");
          const ref = parseGitHubSource(isMarket ? trimmed.slice("market:".length) : trimmed);
          if (!ref || (isMarket && ref.tag))
            throw new EngineError("invalid_input", `${trimmed} is neither a plugin that comes with OhMyGame, a folder, a plugin in the index nor a GitHub repository (owner/repo[@tag] or https://github.com/owner/repo)`, { next: "omg plugin list --all" });
          // owner/name from the index when it has it: signed, from its mirror or GitHub; else a GitHub release.
          const listed = ref.tag || (!isMarket && !index) ? undefined : await fromIndex(`${ref.owner}/${ref.repo}`, isMarket);
          if (listed) {
            root = await unpack(await downloadPlugin(listed, config.get("plugins.download").value), dir, listed.id);
            recorded = `market:${listed.id}`;
          } else {
            root = await download(ref.owner, ref.repo, ref.tag, dir, {
              auth: GitHubAccount.for(home).publicAuth(),
              ...(downloadUrl ? { url: downloadUrl } : {}),
            });
            recorded = ref.tag ? `${ref.owner}/${ref.repo}@${ref.tag}` : `${ref.owner}/${ref.repo}`;
          }
        }
        const manifest = await readManifest(root);
        runnable(manifest);
        if (recorded.startsWith("market:") && manifest.name !== recorded.split("/")[1])
          throw new EngineError("invalid_input", `${recorded.slice("market:".length)} downloaded as the plugin ${manifest.name}`);
        return { dir, root, manifest, source: recorded, cleanup };
      } catch (cause) {
        await cleanup();
        throw cause;
      }
    };

    /** A plugin in the index, its newest version; `required` when only the index will do. Checks the pointer (reusing the cached index body on matching digest). */
    const fromIndex = async (id: string, required: boolean): Promise<MarketPlugin | undefined> => {
      const url = indexUrl(config.get("plugins.url").value);
      if (!url) {
        if (required) throw new EngineError("unavailable", "The plugin index is off (plugins.url)", { next: "omg config set plugins.url <address>" });
        return undefined;
      }
      const found = (await readIndex(home, url, release, true).catch((cause: unknown) => (required ? Promise.reject(cause) : undefined)))?.index.plugins.find(
        (plugin) => plugin.id.toLowerCase() === id.toLowerCase(),
      );
      if (!found && required) throw new EngineError("not_found", `The plugin index has no ${id}`, { next: "omg plugin market" });
      return found;
    };

    /**
     * A plugin's keys and settings belong to where it came from: one from the index doesn't take the place of one of
     * the same name from elsewhere, nor the other way round, until that one is removed. Official seeded plugins and
     * their signed `market:ohmygame/<name>` releases share the same provenance.
     */
    const replaceable = async (name: string, source: string) => {
      const earlier = (await readState()).plugins[name];
      if (earlier && isOfficialSource(name, earlier.source) && isOfficialSource(name, source)) return;
      if (earlier && earlier.source !== source && (earlier.source.startsWith("market:") || source.startsWith("market:")))
        throw new EngineError("conflict", `${name} is installed from ${earlier.source}; remove it first, with its keys (omg plugin remove ${name}), to install ${name} from ${source}`, { next: `omg plugin remove ${name}` });
    };

    const describe = (manifest: Manifest, source: string, earlier: Installed | undefined) =>
      [
        // A bundled plugin's source is its name; a folder's is a path, a release's owner/repo.
        `${earlier ? `Replace ${manifest.name} ${earlier.version} with` : "Install"} ${manifest.name} ${manifest.version}${source === manifest.name ? ", which comes with OhMyGame" : source.startsWith("market:") ? ` from the plugin index (${source.slice("market:".length)}, checked and signed)` : ` from ${source}`}: ${wordsIn(manifest.description)}`,
        `Keys: ${Object.entries(manifest.secrets).map(([key, { about, hosts }]) => `${key} (${wordsIn(about)}; sent only to ${hosts.join(", ")})`).join("; ") || "none"}`,
        ...(manifest.endpoints ? [`Endpoints: ${wordsIn(manifest.endpoints.about)} (you choose each server URL and optional HTTPS/localhost secret)`] : []),
        ...(manifest.uses?.length ? [`Calls: ${usesOf(manifest).map((each) => (each.command ? `omg ${each.command}` : `${each.name} (not in this engine)`)).join(", ")}`] : []),
        ...(Object.keys(manifest.programs).length ? [`Runs: ${Object.entries(manifest.programs).map(([program, { about }]) => `${program} (${wordsIn(about)})`).join("; ")}, in the project's folder`] : []),
        ...(manifest.agents?.length ? [`Agents: ${manifest.agents.map((agent) => `${agent.title} (${agent.id}, runs ${[agent.command, ...(agent.args ?? [])].join(" ")})`).join("; ")}`] : []),
        manifest.entries
          ? "Its code runs on this computer, uses the internet and can read only its own folder and the project it runs in. Install plugins you trust."
          : manifest.agents?.length
            ? "It adds coding agents to chats; OhMyGame starts their programs when you chat with them."
            : "It has no code.",
      ].join("\n");
    const previewAgents = (manifest: Manifest) =>
      manifest.agents?.length ? { agents: manifest.agents.map(({ id, title, command, args }) => ({ id, title, command, ...(args?.length ? { args } : {}) })) } : {};
    const installedSummary = (manifest: Manifest, entryCount: number) =>
      entryCount === 0 && manifest.agents?.length
        ? `${manifest.agents.length} agent${manifest.agents.length === 1 ? "" : "s"} (${manifest.agents.map((agent) => agent.id).join(", ")}; omg chat agents)`
        : `${entryCount} entr${entryCount === 1 ? "y" : "ies"} (omg ${manifest.name} --help)`;

    type Staged = Awaited<ReturnType<typeof stage>>;
    interface UpdatePlan {
      name: string;
      from: string;
      /** Source & content digest at planning time so serialized commit rejects concurrent same-version reinstalls. */
      fromSource: string;
      fromSha256: string;
      to: string;
      source: string;
      /** Set when there's a newer version to put in place. */
      staged?: Staged;
      /** New keys, keys sent to more hosts than before (key → the new hosts), new endpoints capability, new programs, and added/changed agents. */
      changes: { secrets: string[]; keyHosts: Record<string, string[]>; endpoints?: boolean; programs: string[]; uses: string[]; agents: string[] };
      /** Why there's nothing to do, when there isn't. */
      note: string;
    }

    const readGitHubCache = () => store.readGitHubCache();
    const writeGitHubCache = (repos: Record<string, GitHubCachedRelease>) => store.writeGitHubCache(repos);

    const githubRepoOf = (name: string, installed: Installed): { key: string; owner: string; repo: string } | undefined => {
      if (installed.dev || installed.source === name || installed.source.startsWith("market:") || path.isAbsolute(installed.source)) return undefined;
      const ref = parseGitHubSource(installed.source);
      return ref ? { key: `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}`, owner: ref.owner, repo: ref.repo } : undefined;
    };

    const githubOfferedVersion = (name: string, installed: Installed, cache = readGitHubCache()): string | undefined => {
      const repo = githubRepoOf(name, installed);
      return repo ? cache[repo.key]?.version : undefined;
    };

    /** Checks latest GitHub releases for directly-installed GitHub plugins using ETag conditional requests. */
    const refreshGitHubUpdates = async (state: State, force: boolean): Promise<void> => {
      const targets = new Map<string, { owner: string; repo: string }>();
      for (const [name, installed] of Object.entries(state.plugins)) {
        const repo = githubRepoOf(name, installed);
        if (repo) targets.set(repo.key, { owner: repo.owner, repo: repo.repo });
      }
      const prev = readGitHubCache();
      if (!targets.size) {
        if (Object.keys(prev).length) await writeGitHubCache({});
        return;
      }
      const freshMs = refreshIntervalMs(config.get("plugins.refresh").value);
      const auth = GitHubAccount.for(home).publicAuth();
      const next: Record<string, GitHubCachedRelease> = {};
      let dirty = Object.keys(prev).some((key) => !targets.has(key));
      await Promise.all(
        [...targets.entries()].map(async ([key, { owner, repo }]) => {
          const existing = prev[key];
          if (existing && !force && Date.now() - existing.at < freshMs) {
            next[key] = existing;
            return;
          }
          try {
            const meta = await fetchReleaseMeta(owner, repo, { ...(existing?.etag ? { etag: existing.etag } : {}), auth });
            dirty = true;
            if (meta.status === 304 && existing) {
              next[key] = { ...existing, at: Date.now() };
            } else if (meta.status === 200) {
              next[key] = { at: Date.now(), ...(meta.etag ? { etag: meta.etag } : {}), ...(meta.tag ? { tag: meta.tag } : {}), ...(meta.version ? { version: meta.version } : {}) };
            }
          } catch {
            if (existing) next[key] = existing;
          }
        }),
      );
      if (dirty) await writeGitHubCache(next);
    };

    /** Builds a normalized id → version map from the cached plugin index in a single O(1) read. */
    const cachedMarketVersions = (): Map<string, string> => {
      const url = indexUrl(config.get("plugins.url").value);
      const map = new Map<string, string>();
      if (!url) return map;
      for (const plugin of keptIndex(home, url, release)?.index.plugins ?? []) {
        map.set(plugin.id.toLowerCase(), plugin.version);
      }
      return map;
    };

    /** The newest version of `market:<id>` in the index as last read, without the network. */
    const indexedVersion = (source: string, marketVersions?: ReadonlyMap<string, string>): string | undefined => {
      const id = source.slice("market:".length).toLowerCase();
      return (marketVersions ?? cachedMarketVersions()).get(id);
    };

    /** Picks the highest compatible update for an official seeded or official market plugin (preferring local seed on tie). */
    const bestOfficialUpdate = (
      name: string,
      installedVersion: string,
      shipped: Map<string, Manifest>,
      marketVersion?: string,
      marketVersions?: ReadonlyMap<string, string>,
    ): { version: string; source: string } | undefined => {
      const shippedManifest = shipped.get(name);
      const shippedVer = shippedManifest && !tooNew(shippedManifest, release) ? shippedManifest.version : undefined;
      const marketVer = marketVersion ?? indexedVersion(officialMarketSource(name), marketVersions);
      let best: { version: string; source: string } | undefined;
      if (shippedVer && newer(shippedVer, installedVersion)) {
        best = { version: shippedVer, source: name };
      }
      if (marketVer && newer(marketVer, installedVersion) && (!best || newer(marketVer, best.version))) {
        best = { version: marketVer, source: officialMarketSource(name) };
      }
      return best;
    };

    /** Where a plugin's newer version comes from: what comes with OhMyGame, the index, or its GitHub repository; a folder can't say. */
    const updateSource = (name: string, installed: Installed): string | undefined => {
      if (installed.source === name || installed.source.startsWith("market:")) return installed.source;
      const ref = path.isAbsolute(installed.source) ? undefined : parseGitHubSource(installed.source);
      return ref ? `${ref.owner}/${ref.repo}` : undefined;
    };

    const updates = async (only: string | undefined, cwd: string | undefined): Promise<UpdatePlan[]> => {
      const state = await readState();
      if (only) {
        const target = installedOf(state, only);
        if (!target) throw new EngineError("not_found", `${only} isn't installed`, { next: "omg plugin list" });
        await assertStudioAccess(target, cwd, only);
      }
      const bundled = new Map(bundledPluginsSync(release).map((plugin) => [plugin.manifest.name, plugin.manifest]));
      const marketVersions = cachedMarketVersions();
      const githubCache = readGitHubCache();
      let githubCacheDirty = false;
      const plans: UpdatePlan[] = [];
      try {
        for (const [name, installed] of Object.entries(state.plugins)) {
          const githubRepo = githubRepoOf(name, installed);
          if (only ? name !== only : installed.source !== name && !installed.source.startsWith("market:") && !githubRepo) continue;
          const official = isOfficialSource(name, installed.source);
          let source = updateSource(name, installed);
          const unchanged = {
            name,
            from: installed.version,
            fromSource: installed.source,
            fromSha256: installed.sha256,
            to: installed.version,
            source: installed.source,
            changes: { secrets: [], keyHosts: {}, programs: [], uses: [], agents: [] },
          };
          if (installed.studio && !only) continue;
          if (installed.dev) {
            plans.push({ ...unchanged, note: `${name} is linked from ${installed.source} (omg plugin dev): it loads again as its files change.` });
            continue;
          }
          if (!source) {
            plans.push({ ...unchanged, note: `${name} came from ${installed.source}: add that folder again to update it (omg plugin add ${JSON.stringify(installed.source)}).` });
            continue;
          }
          if (official) {
            const liveMarket = only ? (await fromIndex(`ohmygame/${name}`, false))?.version : undefined;
            const best = bestOfficialUpdate(name, installed.version, bundled, liveMarket, marketVersions);
            if (!best) {
              const hasShipped = bundled.has(name);
              const note =
                installed.source === name && hasShipped && !indexedVersion(officialMarketSource(name), marketVersions) && !liveMarket
                  ? `${name} ${installed.version} is the newest that comes with this OhMyGame.`
                  : !only && !hasShipped
                    ? `${name} ${installed.version} is the newest in the plugin index as last read (omg plugin market --refresh reads it again).`
                    : `${name} ${installed.version} is the newest available.`;
              plans.push({ ...unchanged, note });
              continue;
            }
            source = best.source;
          } else {
            // Without a name, a non-official index plugin updates when the index as last read has a newer version.
            if (!only && source.startsWith("market:") && !newer(indexedVersion(source, marketVersions) ?? "0", installed.version)) {
              plans.push({ ...unchanged, note: `${name} ${installed.version} is the newest in the plugin index as last read (omg plugin market --refresh reads it again).` });
              continue;
            }
            // Without a name, a GitHub plugin only updates when the cached release check saw a newer version.
            if (!only && githubRepo && !newer(githubCache[githubRepo.key]?.version ?? "0", installed.version)) {
              continue;
            }
          }
          try {
            let preflightUrl: string | undefined;
            if (githubRepo) {
              const existing = githubCache[githubRepo.key];
              const meta = await fetchReleaseMeta(githubRepo.owner, githubRepo.repo, { ...(existing?.etag ? { etag: existing.etag } : {}), auth: GitHubAccount.for(home).publicAuth() });
              if (meta.status === 304 && existing) {
                githubCache[githubRepo.key] = { ...existing, at: Date.now() };
                githubCacheDirty = true;
                if (existing.version && !newer(existing.version, installed.version)) {
                  plans.push({ ...unchanged, note: `${name} ${installed.version} is the newest release of ${source}.` });
                  continue;
                }
              } else if (meta.status === 200) {
                githubCache[githubRepo.key] = { at: Date.now(), ...(meta.etag ? { etag: meta.etag } : {}), ...(meta.tag ? { tag: meta.tag } : {}), ...(meta.version ? { version: meta.version } : {}) };
                githubCacheDirty = true;
                if (meta.version && !newer(meta.version, installed.version)) {
                  plans.push({ ...unchanged, note: `${name} ${installed.version} is the newest release of ${source}.` });
                  continue;
                }
                preflightUrl = meta.url;
              }
            }
            // A GitHub one stays a GitHub one, even when the index has it too.
            const staged = await stage(source, cwd, source === name || source.startsWith("market:"), preflightUrl);
            const next = staged.manifest;
            if (next.name !== name || !newer(next.version, installed.version)) {
              await staged.cleanup();
              plans.push({ ...unchanged, note: next.name !== name ? `${source}'s latest release is the plugin ${next.name}, not ${name}; left as it is.` : `${name} ${installed.version} is the newest${source === name ? " that comes with this OhMyGame" : source.startsWith("market:") ? " in the plugin index" : ` release of ${source}`}.` });
              continue;
            }
            const earlier = loaded.get(name)?.manifest ?? (await readManifest(path.join(folder, name)).catch(() => undefined));
            const had = (list: string[] | undefined) => new Set(list ?? []);
            plans.push({
              name,
              from: installed.version,
              fromSource: installed.source,
              fromSha256: installed.sha256,
              to: next.version,
              source: staged.source,
              staged,
              changes: {
                secrets: Object.keys(next.secrets).filter((key) => !earlier?.secrets[key]),
                keyHosts: Object.fromEntries(
                  Object.entries(next.secrets)
                    .filter(([key]) => earlier?.secrets[key])
                    .map(([key, { hosts }]) => [key, hosts.filter((host) => !earlier!.secrets[key]!.hosts.includes(host))] as const)
                    .filter(([, added]) => added.length),
                ),
                ...(next.endpoints && !earlier?.endpoints ? { endpoints: true } : {}),
                programs: Object.keys(next.programs).filter((program) => !had(Object.keys(earlier?.programs ?? {})).has(program)),
                uses: (next.uses ?? []).filter((wanted) => !had(earlier?.uses).has(wanted)),
                agents: (next.agents ?? [])
                  .filter((agent) => {
                    const prev = earlier?.agents?.find((each) => each.id === agent.id);
                    return !prev || prev.command !== agent.command || JSON.stringify(prev.args ?? []) !== JSON.stringify(agent.args ?? []);
                  })
                  .map((agent) => `${agent.title} (${agent.id}, runs ${[agent.command, ...(agent.args ?? [])].join(" ")})`),
              },
              note: "",
            });
          } catch (cause) {
            if (only) throw cause;
            plans.push({ ...unchanged, note: `${name}: ${cause instanceof Error ? cause.message : String(cause)}` });
          }
        }
        if (githubCacheDirty) await writeGitHubCache(githubCache);
      } catch (cause) {
        await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
        throw cause;
      }
      return plans;
    };

    const describeUpdate = (plan: UpdatePlan) => {
      if (!plan.staged) return plan.note;
      const { secrets, keyHosts, endpoints, programs, uses, agents } = plan.changes;
      const keys = plan.staged.manifest.secrets;
      return [
        `Update ${plan.name} ${plan.from} → ${plan.to}${plan.source === plan.name ? ", which comes with OhMyGame" : ` from ${plan.source}`}: ${wordsIn(plan.staged.manifest.description)}`,
        ...(secrets.length ? [`New keys: ${secrets.map((key) => `${key} (${wordsIn(keys[key]!.about)}; sent only to ${keys[key]!.hosts.join(", ")})`).join("; ")}`] : []),
        ...Object.entries(keyHosts).map(([key, hosts]) => `${key} is now also sent to ${hosts.join(", ")}`),
        ...(endpoints && plan.staged.manifest.endpoints ? [`Now accepts user-configured endpoints: ${wordsIn(plan.staged.manifest.endpoints.about)}`] : []),
        ...(programs.length ? [`Now runs: ${programs.join(", ")}`] : []),
        ...(agents.length ? [`Now adds agents: ${agents.join("; ")}`] : []),
        ...(uses.length ? [`Now calls: ${uses.map((wanted) => { const entry = catalog.get(wanted)?.descriptor; return entry ? `omg ${entry.command.join(" ")}` : wanted; }).join(", ")}`] : []),
        "Its keys and settings stay.",
      ].join("\n");
    };

    /** Why a plugin can't be called `name`: the engine has a command of that word. */
    const nameTaken = (name: string) => {
      const taken = catalog.document().entries.find((entry) => entry.command[0] === name && !loaded.get(name)?.entries.includes(entry.name));
      return taken || name === "plugin" ? `"${name}" is already a command of the engine; the plugin needs another name` : undefined;
    };

    /**
     * A plugin linked with `omg plugin dev` loads again a moment after its files change (not hidden ones or
     * node_modules), and its pages are told to show it anew.
     */
    const watchDev = (name: string, root: string) => {
      watchers.get(name)?.();
      watchers.delete(name);
      if (closing) return;
      let timer: NodeJS.Timeout | undefined;
      let stopped = false;
      const dirtyFiles = new Set<string>();
      let unknownDirty = false;
      const stopWatch = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(timer);
        watcher.close();
      };
      const isPurePageFile = (rel: string, manifest: Manifest): boolean => {
        const normalized = rel.split(path.sep).join("/").replace(/^\.\//, "");
        if (normalized === MANIFEST) return false;
        const entriesRel = manifest.entries?.replace(/^\.\//, "");
        if (entriesRel && normalized === entriesRel) return false;
        const iconRel = manifest.icon?.replace(/^\.\//, "");
        if (iconRel && normalized === iconRel) return false;
        const skillsRel = manifest.skills?.replace(/^\.\//, "").replace(/\/+$/, "");
        if (skillsRel && (normalized === skillsRel || normalized.startsWith(`${skillsRel}/`))) return false;
        const templatesRel = manifest.templates?.replace(/^\.\//, "").replace(/\/+$/, "");
        if (templatesRel && (normalized === templatesRel || normalized.startsWith(`${templatesRel}/`))) return false;
        return /\.(?:html?|css|svg|png|jpe?g|webp|gif|woff2?|ttf|wasm)$/i.test(normalized);
      };
      const touchesSkills = (files: readonly string[], manifest: Manifest): boolean => {
        const skillsRel = manifest.skills?.replace(/^\.\//, "").replace(/\/+$/, "");
        if (!skillsRel) return false;
        return files.some((file) => {
          const norm = file.split(path.sep).join("/").replace(/^\.\//, "");
          return norm === skillsRel || norm.startsWith(`${skillsRel}/`);
        });
      };
      const touchesPages = (files: readonly string[], manifest: Manifest): boolean => {
        if (!manifest.pages?.length) return false;
        if (!files.length) return true;
        return files.some((file) => {
          const norm = file.split(path.sep).join("/").replace(/^\.\//, "");
          if (/\.(?:html?|css|js|mjs|svg|png|jpe?g|webp|gif)$/i.test(norm)) {
            const entriesRel = manifest.entries?.replace(/^\.\//, "");
            return norm !== entriesRel;
          }
          return false;
        });
      };
      const reload = () =>
        exclusive(async () => {
          if (stopped || closing || !watchers.has(name)) return;
          const touched = [...dirtyFiles];
          const hadUnknown = unknownDirty;
          dirtyFiles.clear();
          unknownDirty = false;
          const currentBefore = loaded.get(name);
          const stateBefore = await readState();
          const installedBefore = stateBefore.plugins[name];
          const scopeOfInstalled = (rec: Installed | undefined): { scope?: "studio" | "global"; studio?: string } =>
            rec?.studio ? { scope: "studio", studio: rec.studio } : { scope: "global" };
          // Fast path: pure HTML/CSS/asset page edit when already loaded cleanly (with zero prior load errors) —
          // rotate capability token and bump revision without respawning the Node worker or touching catalog/chat agents.
          if (
            currentBefore &&
            !currentBefore.fatalProblem &&
            !currentBefore.incompatible &&
            !currentBefore.problems.length &&
            !hadUnknown &&
            touched.length > 0 &&
            touched.every((file) => isPurePageFile(file, currentBefore.manifest))
          ) {
            const revision = nextRevision(name);
            currentBefore.revision = revision;
            currentBefore.changed = { pages: true, entries: false, skills: false, agents: false, metadata: false };
            pageFiles.rotateToken(name);
            publish("plugin.changed", {
              name,
              version: currentBefore.manifest.version,
              problems: currentBefore.problems,
              revision,
              ...scopeOfInstalled(installedBefore),
              changed: currentBefore.changed,
            } satisfies PluginChangedEvent);
            return;
          }
          const nextManifest = await readManifest(root).catch(() => undefined);
          if (stopped || closing) return;
          if (nextManifest && nextManifest.name !== name) {
            const state = await readState();
            const installed = state.plugins[name];
            if (installed?.dev && !installed.disabled) {
              const taken = nameTaken(nextManifest.name);
              if (taken || Object.hasOwn(state.plugins, nextManifest.name)) {
                const reason = taken ?? `Another plugin named "${nextManifest.name}" is already installed`;
                log(`plugin ${name}: ${reason}`);
                const current = loaded.get(name);
                if (current) current.problems = [reason];
                recordLog(name, "error", reason, { source: "load" });
                publish("plugin.changed", {
                  name,
                  version: nextManifest.version,
                  problems: [reason],
                  revision: revisionOf(name),
                  ...scopeOfInstalled(installed),
                } satisfies PluginChangedEvent);
                return;
              }
              const renameStage = await mkdtemp(path.join(home, ".plugin-rename-stage-"));
              try {
                await stageRetainedPurge(state, nextManifest.name, root, nextManifest, renameStage);
              } finally {
                await rm(renameStage, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
              }
              const oldPrograms = Object.keys(loaded.get(name)?.manifest.programs ?? {});
              await unload(name);
              pluginLogs.delete(name);
              await rm(path.join(folder, name), { recursive: true, force: true, maxRetries: 10 });
              await symlink(root, path.join(folder, nextManifest.name), process.platform === "win32" ? "junction" : "dir");
              delete state.plugins[name];
              state.plugins[nextManifest.name] = { ...installed, version: nextManifest.version };
              if (state.ai?.includes(name)) state.ai = [...new Set(state.ai.map((item) => (item === name ? nextManifest.name : item)))];
              await writeState(state);
              const allKeys = ownKeys();
              if (Object.hasOwn(allKeys, name) && allKeys[name]) {
                allKeys[nextManifest.name] = { ...allKeys[name], ...allKeys[nextManifest.name] };
                delete allKeys[name];
                writeKeys(allKeys);
              }
              const allEndpoints = { ...loadEndpoints().value };
              if (Object.hasOwn(allEndpoints, name) && allEndpoints[name]) {
                allEndpoints[nextManifest.name] = { ...allEndpoints[name], ...allEndpoints[nextManifest.name] };
                delete allEndpoints[name];
                await store.writeEndpoints(allEndpoints);
              }
              if (existsSync(dataOf(name)) && !existsSync(dataOf(nextManifest.name))) {
                await replaceFile(dataOf(name), dataOf(nextManifest.name)).catch(() => {});
              }
              for (const program of oldPrograms) {
                const customPath = pluginProgram(home, name, program);
                if (customPath) {
                  setProgram(home, `${name}/${program}`, undefined);
                  if (program in nextManifest.programs) setProgram(home, `${nextManifest.name}/${program}`, customPath);
                }
              }
              watchDev(nextManifest.name, root);
              const result = await load(nextManifest.name);
              if (!result || closing) return;
              publish("plugin.changed", { name, removed: true, ...scopeOfInstalled(installed) } satisfies PluginChangedEvent);
              publish("plugin.changed", {
                name: nextManifest.name,
                version: result.manifest.version,
                problems: result.problems,
                revision: result.revision,
                ...scopeOfInstalled(installed),
                ...(result.changed ? { changed: result.changed } : {}),
                installed: true,
              } satisfies PluginChangedEvent);
              return;
            }
          }
          const manifestForTouched = nextManifest ?? currentBefore?.manifest;
          const result = await load(name, {
            devReload: true,
            touchedPages: manifestForTouched ? touchesPages(touched, manifestForTouched) : true,
            touchedSkills: manifestForTouched ? touchesSkills(touched, manifestForTouched) : false,
          });
          if (!result || closing) return;
          const state = await readState();
          const installed = state.plugins[name];
          if (installed && installed.version !== result.manifest.version) {
            installed.version = result.manifest.version;
            await writeState(state);
          } else {
            inventory.refresh();
          }
          publish("plugin.changed", {
            name,
            version: result.manifest.version,
            problems: result.problems,
            revision: result.revision,
            ...scopeOfInstalled(installed),
            ...(result.changed ? { changed: result.changed } : {}),
          } satisfies PluginChangedEvent);
        }).catch((cause: unknown) => {
          if (closing) return;
          const problem = cause instanceof Error ? cause.message : String(cause);
          recordLog(name, "error", problem, { source: "load" });
          log(`plugin ${name}: ${problem}`);
          const installed = installedOf(loadState().value, name);
          publish("plugin.changed", {
            name,
            version: loaded.get(name)?.manifest.version ?? "",
            problems: [problem],
            revision: revisionOf(name),
            ...(installed?.studio ? { scope: "studio" as const, studio: installed.studio } : { scope: "global" as const }),
          } satisfies PluginChangedEvent);
        });
      const edited = editedSince(root);
      const watcher = watch(root, { recursive: true }, (event, file) => {
        if (stopped) return;
        if (file) {
          const parts = file.split(/[\\/]/);
          if (parts.some((part) => part.startsWith(".") || part === "node_modules") || !edited(event, file)) return;
          dirtyFiles.add(file);
        } else {
          unknownDirty = true;
        }
        clearTimeout(timer);
        timer = setTimeout(() => void reload(), 200);
        timer.unref();
      });
      watcher.on("error", (cause) => {
        log(`plugin ${name}: watching ${root} stopped: ${cause.message}`);
        stopWatch();
        if (watchers.get(name) === stopWatch) watchers.delete(name);
      });
      watchers.set(name, stopWatch);
    };

    interface ExampleRun {
      entry: string;
      about?: string;
      input: Record<string, unknown>;
      /** Run and answered (true), run and failed (false), or not run (null: it writes or spends, or needs a project). */
      ok: boolean | null;
      text: string;
    }

    /**
     * Everything `omg plugin check` looks at in a plugin's folder: the manifest, the files it names, the entries its
     * module exports, what it uses, its size; then each entry's examples against its schema, and the ones of entries
     * that only read, run (in the caller's project for a project entry). Nothing is installed.
     */
    const checkFolder = async (root: string, context: CallContext) => {
      const examples: ExampleRun[] = [];
      const manifest = await readManifest(root);
      const { problems, files, bytes, templates, skills } = await folderProblems(root, manifest);
      const taken = nameTaken(manifest.name);
      if (taken) problems.unshift(taken);
      for (const agent of manifest.agents ?? []) {
        if (agent.driver !== "acp") problems.push(`Agent "${agent.id}" must use driver "acp" (got "${agent.driver}")`);
        if (BUILT_IN_AGENTS.has(agent.id)) problems.push(`Agent "${agent.id}" belongs to OhMyGame and can't be overridden by a plugin`);
      }
      const missing = (file: string) => !existsSync(path.join(root, file));
      let entries: Entry[] = [];
      if (manifest.entries && !missing(manifest.entries)) {
        const data = await mkdtemp(path.join(os.tmpdir(), "omg-plugin-check-"));
        const resolved = await realpath(root);
        // Stage published files without node_modules/ when present so dev-only types pass while unbundled runtime dependencies fail here before publish.
        const hasNodeModules = existsSync(path.join(resolved, "node_modules"));
        const stageDir = hasNodeModules ? await mkdtemp(path.join(os.tmpdir(), "omg-plugin-stage-")) : undefined;
        if (stageDir) {
          for (const file of files) {
            await mkdir(path.dirname(path.join(stageDir, file)), { recursive: true });
            await cp(path.join(resolved, file), path.join(stageDir, file));
          }
        }
        const runRoot = stageDir ? await realpath(stageDir) : resolved;
        const realData = await realpath(data);
        const runner = new PluginProcesses(manifest.name, runRoot, path.join(runRoot, manifest.entries), realData);
        const checkProcesses = new ManagedProcesses({ redact: (text) => redactLog(text) });
        // Only an already-installed/dev-linked copy at this exact path may use saved secrets or run local programs during check.
        const installed = (await readState()).plugins[manifest.name];
        const installedPath = installed
          ? await realpath(installed.dev ? installed.source : path.join(folder, manifest.name)).catch(() => undefined)
          : undefined;
        const trusted = Boolean(installed && !installed.disabled && installedPath === resolved);
        try {
          let specs: unknown[];
          inFlightRunners.add(runner);
          try {
            if (closing) throw new EngineError("cancelled", "OhMyGame is stopping.");
            specs = await runner.entries().catch((cause: unknown) => {
              if (closing) throw new EngineError("cancelled", "OhMyGame is stopping.");
              const message = cause instanceof Error ? cause.message : String(cause);
              const note = hasNodeModules && /ERR_MODULE_NOT_FOUND|Cannot find package/i.test(message) ? " (node_modules/ is excluded when publishing; bundle runtime dependencies into the plugin folder)" : "";
              problems.push(`Its entries module didn't load: ${message}${note}`);
              return [] as unknown[];
            });
          } finally {
            inFlightRunners.delete(runner);
          }
          const made = toEntries(manifest.name, manifest, runner, specs, {
            data: realData,
            processes: checkProcesses,
            untrusted: !trusted,
          });
          problems.push(...made.problems);
          entries = made.entries;
          const seen = new Set<string>();
          for (const entry of entries) {
            const command = entry.descriptor.command.join(" ");
            if (seen.has(entry.descriptor.name) || seen.has(command)) problems.push(`Two entries are called ${entry.descriptor.name} or omg ${command}`);
            seen.add(entry.descriptor.name);
            seen.add(command);
          }
          problems.push(...wiringProblems(manifest, entries, made.specs));
          const foundProject = context.cwd ? await findProject(context.cwd) : undefined;
          const project = foundProject ? await resolvePluginTarget(foundProject, "project").catch(() => foundProject) : undefined;
          for (const value of specs) {
            const spec = checkEntry(value);
            if (typeof spec === "string") continue;
            const entry = entries.find((each) => each.descriptor.name === `${entryPrefix(manifest.name)}_${spec.name}`);
            if (!entry) continue;
            for (const example of spec.examples ?? []) {
              const run: ExampleRun = { entry: entry.descriptor.name, ...(example.about ? { about: example.about } : {}), input: example.input, ok: null, text: "" };
              examples.push(run);
              try {
                catalog.validate(entry, withDefaults(spec.input, example.input));
              } catch (cause) {
                run.ok = false;
                run.text = cause instanceof Error ? cause.message : String(cause);
                problems.push(`An example of ${spec.name} doesn't fit its input: ${run.text}`);
                continue;
              }
              if (spec.risk !== "read") {
                run.text = `not run: it ${spec.risk === "paid" ? "spends" : "writes"}`;
                continue;
              }
              if (spec.scope === "project" && !project) {
                run.text = "not run: it works in a project; check from inside one to run it";
                continue;
              }
              try {
                const signal = AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]);
                const result = await entry.run(withDefaults(spec.input, example.input) as never, { home, ...(project ? { cwd: project } : {}), signal, progress: () => {} });
                run.ok = true;
                run.text = result.text;
              } catch (cause) {
                run.ok = false;
                run.text = cause instanceof Error ? cause.message : String(cause);
                problems.push(`An example of ${spec.name} failed: ${run.text}`);
              }
            }
          }
        } finally {
          runner.stop();
          await checkProcesses.stopAll();
          await rm(data, { recursive: true, force: true, maxRetries: 10 });
          if (stageDir) await rm(stageDir, { recursive: true, force: true, maxRetries: 10 });
        }
      }
      const own = entries.map((entry) => entry.descriptor.name);
      for (const wanted of manifest.uses ?? []) if (!own.includes(wanted) && !catalog.get(wanted)) problems.push(`"uses" lists ${wanted}, which this engine doesn't have`);
      return { manifest, problems, examples, entries: own, files, bytes, templates, skills };
    };

    /** A plugin's folder, checked: what `checkFolder` found, or an error listing every problem. */
    const checked = async (given: string, context: CallContext) => {
      const root = folderOf(given, context.cwd);
      if (!existsSync(root)) throw new EngineError("not_found", `No folder ${root}`);
      const found = await checkFolder(root, context);
      const { manifest, problems, examples, files, bytes } = found;
      const tried = examples.map((run) => `  ${run.ok === true ? "ok" : run.ok === false ? "failed" : "skipped"}  ${run.entry} ${JSON.stringify(run.input)}${run.text ? `: ${run.text.split("\n")[0]}` : ""}`);
      const size = `${files.length} file${files.length === 1 ? "" : "s"}, ${formatBytes(bytes)}`;
      if (problems.length)
        throw new EngineError("invalid_input", [`${manifest.name} ${manifest.version} has ${problems.length} problem${problems.length === 1 ? "" : "s"}:`, ...problems.map((problem) => `- ${problem}`), ...(tried.length ? ["Examples:", ...tried] : [])].join("\n"), { next: `omg plugin check ${shellPath(given)}` });
      return { ...found, root, tried, size };
    };

    const providesFromEntries = (entries: readonly string[], scopeKey?: string): MediaKind[] => [
      ...new Set(
        entries.flatMap((entryName) => {
          const kind = catalog.getForScope(entryName, scopeKey)?.descriptor.provides;
          return kind && (MEDIA as readonly string[]).includes(kind) ? [kind] : [];
        }),
      ),
    ];

    /** Deterministic fingerprint binding a previewed add/update/dev candidate to the exact bytes, scope, and permissions reviewed. */
    const candidateFingerprint = async (
      staged: { root: string; manifest: Manifest; source: string },
      earlier: Installed | undefined,
      scope: "global" | "studio" = "global",
    ): Promise<string> => {
      const sha256 = await hashFolder(staged.root);
      return createHash("sha256")
        .update(
          JSON.stringify({
            name: staged.manifest.name,
            version: staged.manifest.version,
            source: staged.source,
            scope,
            sha256,
            earlier: earlier ? { source: earlier.source, version: earlier.version, sha256: earlier.sha256 } : null,
            secrets: staged.manifest.secrets,
            programs: staged.manifest.programs,
            uses: staged.manifest.uses ?? [],
            agents: staged.manifest.agents ?? [],
          }),
        )
        .digest("hex");
    };

    const updatePlansFingerprint = async (plans: UpdatePlan[], state: State): Promise<string> => {
      const items = await Promise.all(
        plans
          .filter((plan) => plan.staged)
          .map(async (plan) => ({
            name: plan.name,
            from: plan.from,
            to: plan.to,
            source: plan.staged!.source,
            sha256: await hashFolder(plan.staged!.root),
            prevSha256: state.plugins[plan.name]?.sha256 ?? "",
            changes: plan.changes,
          })),
      );
      return createHash("sha256").update(JSON.stringify(items)).digest("hex");
    };

    const persistProvides = async (name: string, discovered: MediaKind[]) => {
      const latest = await readState();
      const entry = latest.plugins[name];
      if (!entry) return;
      const current = entry.provides ?? [];
      if (current.length === discovered.length && current.every((kind, i) => kind === discovered[i])) return;
      if (discovered.length) entry.provides = discovered;
      else delete entry.provides;
      await writeState(latest);
    };

    /**
     * Unified recoverable installation transaction used by `plugin_add`, `plugin_update`, first-key seed install,
     * and startup `syncBundled`. Preserves backup recovery across swap failures and shutdown, checks active runs
     * synchronously right before unloading, stages cross-owner retention purges reversibly, rolls back on fatal
     * load/wiring/catalog problems when `rollbackOnProblem` is set, and notifies panels on rollback token rotation.
     */
    const install = async (
      staged: { root: string; manifest: Manifest; source: string },
      options: { preserveDisabled?: boolean; rollbackOnProblem?: boolean; skipLoad?: boolean; silent?: boolean } = {},
    ) => {
      const { manifest } = staged;
      await replaceable(manifest.name, staged.source);
      const taken = nameTaken(manifest.name);
      if (taken) throw new EngineError("conflict", taken);
      await mkdir(folder, { recursive: true });
      const target = path.join(folder, manifest.name);
      const sha256 = await hashFolder(staged.root);
      const storedBefore = loadState();
      refuseUnreadable(storedBefore, stateFile);
      const stateBefore = storedBefore.value;
      const prevRecord = installedOf(stateBefore, manifest.name);
      const previous = prevRecord ? { ...prevRecord } : undefined;
      const previousAi = stateBefore.ai ? [...stateBefore.ai] : undefined;
      const previousRetained = stateBefore.retained ? { ...stateBefore.retained } : undefined;
      const existed = Boolean(previous);
      const strictRollback = options.rollbackOnProblem ?? existed;
      const keepDisabled = Boolean(options.preserveDisabled && previous?.disabled);
      const stageParent = await mkdtemp(path.join(home, ".plugin-install-"));
      const next = path.join(stageParent, "next");
      const prev = path.join(stageParent, "prev");
      let unloaded = false;
      let removedDevLink = false;
      let movedPrev = false;
      let swapped = false;
      let committed = false;
      let restoredPrev = false;
      let restoredRetained = true;
      let stagedPurge: StagedRetentionPurge | undefined;
      try {
        await cp(staged.root, next, { recursive: true });
        // Synchronously gate active runs and retire the current runtime with zero awaits before unloading.
        const running = loaded.get(manifest.name)?.process;
        if (existed && (running?.activeRuns() ?? 0) > 0) {
          throw new EngineError("conflict", `${manifest.name} has an active run in progress; wait for it to finish before updating.`);
        }
        running?.retire();
        await unload(manifest.name);
        unloaded = true;
        const hadTarget = Boolean(await lstat(target).catch(() => undefined));
        if (hadTarget) {
          if (previous?.dev) {
            await rm(target, { recursive: true, force: true, maxRetries: 10 });
            removedDevLink = true;
          } else {
            await replaceFile(target, prev);
            movedPrev = true;
          }
        }
        await replaceFile(next, target);
        swapped = true;
        const state = await readState();
        stagedPurge = await stageRetainedPurge(state, manifest.name, staged.source, manifest, stageParent);
        state.plugins[manifest.name] = {
          source: staged.source,
          version: manifest.version,
          sha256,
          installedAt: new Date().toISOString(),
          ...(keepDisabled ? { disabled: true } : {}),
          ...(previous?.provides?.length ? { provides: previous.provides } : {}),
        };
        await writeState(state);
        const result = keepDisabled || options.skipLoad
          ? { entries: [] as string[], problems: [] as string[], fatalProblem: false }
          : await load(manifest.name, { strictCatalog: strictRollback });
        if (!result) throw new EngineError("cancelled", "OhMyGame is stopping.");
        const failedLoad = Boolean(result.fatalProblem || (manifest.entries && !result.entries.length && result.problems.length));
        if (strictRollback && failedLoad) {
          throw new EngineError("failed", `Update to ${manifest.name} ${manifest.version} failed and was rolled back: ${result.problems.join("; ")}`);
        }
        if (!keepDisabled && !options.skipLoad && !failedLoad) {
          await persistProvides(manifest.name, providesFromEntries(result.entries));
        }
        committed = true;
        if (stagedPurge?.previousKeys) {
          for (const key of Object.keys(stagedPurge.previousKeys)) {
            if (!key.startsWith("endpoint:")) publishSecretChanged(manifest.name, key, false);
          }
        }
        if (!options.silent) {
          publish("plugin.changed", { name: manifest.name, version: manifest.version, problems: result.problems, ...(!existed ? { installed: true } : {}) });
        }
        const effectiveKeys = readKeys()[manifest.name] ?? {};
        const secretStatus = pluginSecretsStatus(
          manifest.secrets,
          Object.fromEntries(Object.keys(manifest.secrets).map((key) => [key, Boolean(effectiveKeys[key])])),
          { endpointsDeclared: Boolean(manifest.endpoints), endpointCount: Object.keys(endpointsFor(manifest.name)).length },
        );
        const missing = secretStatus.missingKeys;
        const lines = [
          keepDisabled
            ? `Installed ${manifest.name} ${manifest.version} (remains disabled)`
            : `Installed ${manifest.name} ${manifest.version}: ${installedSummary(manifest, result.entries.length)}`,
        ];
        for (const problem of result.problems) lines.push(`Problem: ${problem}`);
        for (const key of missing) lines.push(`Needs ${key}: omg plugin config ${manifest.name} ${key} <value>`);
        return { text: lines.join("\n"), data: { name: manifest.name, version: manifest.version, entries: result.entries, problems: result.problems, missingKeys: missing } };
      } catch (cause) {
        if (unloaded || removedDevLink || movedPrev || swapped || stagedPurge) {
          await unload(manifest.name).catch(() => {});
          if (swapped) {
            await rm(target, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
          }
          if (movedPrev) {
            try {
              await replaceFile(prev, target);
              restoredPrev = true;
            } catch (restoreError) {
              log(`plugin ${manifest.name}: failed to restore previous copy from ${prev}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
            }
          } else if (removedDevLink && previous?.dev && existsSync(previous.source)) {
            await symlink(previous.source, target, process.platform === "win32" ? "junction" : "dir").catch(() => {});
          }
          restoredRetained = await restoreRetainedPurge(manifest.name, stagedPurge);
          const restored = await readState();
          if (previous) restored.plugins[manifest.name] = previous;
          else delete restored.plugins[manifest.name];
          if (previousAi) restored.ai = previousAi;
          else delete restored.ai;
          if (previousRetained) restored.retained = previousRetained;
          else delete restored.retained;
          await writeState(restored).catch(() => {});
          if (!closing && previous && !previous.disabled && (!movedPrev || restoredPrev)) {
            if (previous.dev && existsSync(previous.source)) watchDev(manifest.name, previous.source);
            const reloaded = await load(manifest.name).catch(() => undefined);
            // Notify panels so they pick up the freshly issued per-plugin capability token after unload/reload.
            publish("plugin.changed", {
              name: manifest.name,
              version: previous.version,
              problems: reloaded?.problems ?? [],
              revision: reloaded?.revision ?? revisionOf(manifest.name),
              ...(previous.studio ? { scope: "studio" as const, studio: previous.studio } : { scope: "global" as const }),
            } satisfies PluginChangedEvent);
          }
        }
        throw cause;
      } finally {
        const retainedBackupLeft = existsSync(path.join(stageParent, "retained-data"));
        if (committed || ((!movedPrev || restoredPrev) && restoredRetained && !retainedBackupLeft)) {
          await rm(stageParent, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
        }
      }
    };

    /**
     * Keeps installed official plugins (both `source === name` seeds and `market:ohmygame/<name>` installs, non-dev)
     * synced with newer compatible seeds shipped in this OhMyGame build on startup via the unified recoverable
     * transaction, validating enabled replacements and rolling back on failure without downgrading newer market copies.
     */
    const syncBundled = async () => {
      if (closing) return;
      const stored = loadState();
      if (stored.unreadable) return;
      const state = stored.value;
      const candidates = Object.entries(state.plugins).filter(
        ([name, installed]) => !installed.dev && isOfficialSource(name, installed.source) && BUNDLED_NAME.test(name),
      );
      if (!candidates.length) return;
      const bundled = new Map(bundledPluginsSync(release).map((plugin) => [plugin.manifest.name, plugin]));
      for (const [name, installed] of candidates) {
        if (closing) break;
        const shipped = bundled.get(name);
        if (!shipped || tooNew(shipped.manifest, release)) continue;
        // Never silently downgrade a newer installed copy when an older app version starts.
        if (newer(installed.version, shipped.manifest.version)) continue;
        try {
          const shippedSha = await hashFolder(shipped.folder);
          const target = path.join(folder, name);
          const missing =
            !existsSync(path.join(target, MANIFEST)) ||
            Boolean(shipped.manifest.entries && !existsSync(path.join(target, shipped.manifest.entries)));
          const isNewer = newer(shipped.manifest.version, installed.version);
          // For market-tracked official plugins, sync only when the shipped seed is strictly newer (or files are missing).
          if (!isNewer && installed.source !== name && !missing) continue;
          if (!isNewer && installed.version === shipped.manifest.version && installed.sha256 === shippedSha && !missing) continue;
          if (closing) break;
          await install(
            { root: shipped.folder, manifest: shipped.manifest, source: isNewer ? name : installed.source },
            { preserveDisabled: true, rollbackOnProblem: !installed.disabled, skipLoad: Boolean(installed.disabled), silent: true },
          );
          log(
            installed.version === shipped.manifest.version
              ? `plugin ${name}: synced bundled ${shipped.manifest.version}`
              : `plugin ${name}: synced bundled ${installed.version} → ${shipped.manifest.version}`,
          );
        } catch (cause) {
          if (!closing) log(`plugin ${name}: failed to sync bundled copy: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      }
    };

    const pageFiles = pluginPages({
      home,
      plugin: (name) => {
        const current = loaded.get(name);
        return current && !current.incompatible
          ? { manifest: current.manifest, folder: path.join(folder, name), studioOnly: Boolean(current.scopeKey) }
          : undefined;
      },
      resolvePlugin: async (name, cwd) => {
        const current = await resolvePluginRuntime(name, cwd, { wake: true });
        return current && !current.incompatible
          ? { manifest: current.manifest, folder: path.join(folder, name), studioOnly: Boolean(current.scopeKey) }
          : undefined;
      },
      dataOf,
      files,
      publish,
    });
    catalog.register(...pageFiles.entries);
    const matchesRoot = (candidate: string, roots: readonly string[]) =>
      roots.some((root) => isWithinPath(root, candidate));
    onRelease(
      async (project, options) => {
        const realProject = await realpath(project).catch(() => project);
        const roots = realProject === project ? [project] : [project, realProject];
        for (const each of loaded.values()) {
          for (const root of roots) each.process?.release(root);
        }
        for (const root of roots) await processes.stopFor(root);
        for (const root of roots) pageFiles.clearProject(root);
        if (options?.moving) {
          for (const [pluginName, installed] of Object.entries(loadState().value.plugins)) {
            if (installed.dev && matchesRoot(installed.source, roots)) {
              watchers.get(pluginName)?.();
              watchers.delete(pluginName);
              loaded.get(pluginName)?.process?.stop();
              await processes.stopPlugin(pluginName);
            }
          }
        } else {
          // Forgetting or closing a Plugin Studio unloads its Studio-only dev plugin cleanly (global dev plugins stay active).
          for (const [pluginName, installed] of Object.entries(loadState().value.plugins)) {
            if (installed.dev && installed.studio && matchesRoot(installed.studio, roots)) {
              await unload(pluginName);
            }
          }
        }
        return undefined;
      },
      {
        moved: (from, to) =>
          exclusive(async () => {
            if (!from || !to || from === to) return;
            const realFromParent = await realpath(path.dirname(from)).catch(() => path.dirname(from));
            const realFrom = path.join(realFromParent, path.basename(from));
            const fromRoots = realFrom === from ? [from] : [from, realFrom];
            const realTo = await realpath(to).catch(() => to);
            const state = await readState();
            const moved: { name: string; wasLoaded: boolean }[] = [];
            for (const [pluginName, installed] of Object.entries(state.plugins)) {
              if (!installed.dev) continue;
              const matched = fromRoots.find((root) => isWithinPath(root, installed.source));
              if (!matched) continue;
              const nextSource = path.join(to, path.relative(matched, installed.source));
              if (!existsSync(nextSource)) continue;
              const wasLoaded = loaded.has(pluginName);
              installed.source = await realpath(nextSource);
              if (installed.studio && fromRoots.some((root) => isWithinPath(root, installed.studio!))) {
                installed.studio = realTo;
              }
              moved.push({ name: pluginName, wasLoaded });
            }
            if (!moved.length) return;
            await writeState(state);
            await mkdir(folder, { recursive: true });
            for (const { name: pluginName, wasLoaded } of moved) {
              if (closing) return;
              const current = state.plugins[pluginName]!;
              watchers.get(pluginName)?.();
              watchers.delete(pluginName);
              loaded.get(pluginName)?.process?.stop();
              const target = path.join(folder, pluginName);
              await rm(target, { recursive: true, force: true, maxRetries: 10 });
              await symlink(current.source, target, process.platform === "win32" ? "junction" : "dir");
              if (current.disabled || closing || (current.studio && !wasLoaded)) continue;
              watchDev(pluginName, current.source);
              const result = await load(pluginName);
              if (!result || closing) return;
              publish("plugin.changed", {
                name: pluginName,
                version: result.manifest.version,
                problems: result.problems,
                revision: result.revision,
                ...(current.studio ? { scope: "studio" as const, studio: current.studio } : { scope: "global" as const }),
              } satisfies PluginChangedEvent);
            }
          }),
      },
    );
    const liveManifest = async (name: string, fallback: Manifest) =>
      (await readState()).plugins[name]?.dev ? await readManifest(path.join(folder, name)).catch(() => fallback) : fallback;
    subscribe(
      pluginEvents({
        catalog,
        publish,
        ownerOf: (entryName) => {
          for (const [pluginName, current] of loaded) {
            if (current.entries.includes(entryName)) return { plugin: pluginName, ...(current.scopeKey ? { scopeKey: current.scopeKey } : {}) };
          }
          return undefined;
        },
      }),
    );
    // A page's calls: what its plugin may call (host.ts), and its chats its own.
    pageCalls(async (page, entry, input, cwd) => {
      const [name = "", pageId] = page.split("/");
      const current = await resolvePluginRuntime(name, cwd, { wake: true });
      const pageSpec = current && !current.incompatible ? current.manifest.pages?.find((each) => each.id === pageId) : undefined;
      if (!current || !pageSpec) {
        throw new EngineError("not_found", `No plugin page ${page}`);
      }
      if (pageSpec.place !== "project" && entry.descriptor.scope === "project") {
        throw new EngineError(
          "invalid_input",
          `The ${name} page (${pageSpec.place}) has no active project and cannot call project-scoped entry ${entry.descriptor.name}.`,
        );
      }
      const { ask: why } = pageCall(name, current.manifest, entry.descriptor.name, input);
      let given =
        (entry.descriptor.name === "chat_start" ||
          entry.descriptor.name === "chats" ||
          entry.descriptor.name === "chat_send" ||
          entry.descriptor.name === "chat_later") &&
        input &&
        typeof input === "object" &&
        !Array.isArray(input)
          ? { ...input, panel: page }
          : input;
      if (entry.descriptor.name === "plugin_refresh_models") {
        const record = given && typeof given === "object" && !Array.isArray(given) ? (given as Record<string, unknown>) : {};
        if (record.plugin !== undefined && record.plugin !== name) {
          throw new EngineError("unauthorized", `The ${name} page may only refresh its own models, not ${String(record.plugin)}`);
        }
        given = { ...record, plugin: name };
      }
      if (!why) return { input: given };
      const title = current.manifest.displayName ? wordsIn(current.manifest.displayName) : name;
      const command = `omg ${entry.descriptor.command.join(" ")}`;
      const text = why === "ai" ? `${title} wants to use your AI (${command}): your agent answers or works for it, with your subscription or credits. You can stop it on its page in Plugins.` : `${title} wants to ${why === "paid" ? "spend credits" : "make something public"}: ${command}`;
      return { input: given, confirm: { text, data: { plugin: name, why, command } }, ...(why === "ai" ? { confirmed: () => exclusive(() => letUseAi(name, true)) } : {}) };
    });

    const noPluginUpdates = async (lines: string[]) => {
      const none = Object.keys((await readState()).plugins).length
        ? "None of the installed plugins comes with OhMyGame; name one to update it from GitHub (omg plugin update <name>)."
        : "No plugins installed.";
      return { text: lines.join("\n") || none, data: { updated: [] as { name: string; from: string; to: string }[] } };
    };

    catalog.register(
      defineEntry({
        name: "plugin_add",
        command: ["plugin", "add"],
        localOnly: true,
        summary: "Install a plugin that comes with OhMyGame (by name), from a folder, from the plugin index (owner/name) or from a GitHub release (owner/repo[@tag])",
        description: "Shows the keys the plugin keeps and where each goes, and installs it with --yes. owner/name comes from the plugin index when it has it (checked and signed; omg plugin market lists it), else from GitHub. Installing one with the same name replaces it, except that one from the index and one from elsewhere don't replace each other: remove the other first. omg plugin list --all lists the ones that come with OhMyGame.",
        risk: "write",
        scope: "global",
        positional: ["source"],
        input: Type.Object({
          source: Type.String({ minLength: 1, description: "A plugin's name (one that comes with OhMyGame), a folder, a plugin in the index (owner/name), or a GitHub owner/repo with an optional @tag" }),
          reviewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Optional review token from the preview step binding approval to the exact reviewed candidate" })),
        }),
        preview: async (input, context) => {
          const staged = await stage(input.source, context.cwd);
          try {
            const { manifest } = staged;
            await replaceable(manifest.name, staged.source);
            const earlier = (await readState()).plugins[manifest.name];
            const templates = (await templatesOf(staged.root, manifest)).map(({ name, title }) => ({ name, title }));
            const skills = skillsOf(staged.root, manifest.skills);
            const reviewId = reviews.issue("add", await candidateFingerprint(staged, earlier));
            return {
              text: [
                describe(manifest, staged.source, earlier),
                ...(templates.length ? [`Templates: ${templates.map((template) => template.name).join(", ")} (omg new <folder> --template <name>)`] : []),
                ...(skills.length ? [`Skills for projects using it: ${skills.join(", ")}`] : []),
              ].join("\n"),
              data: {
                reviewId,
                name: manifest.name,
                ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
                version: manifest.version,
                description: manifest.description,
                source: staged.source,
                ...(earlier ? { replaces: earlier.version } : {}),
                programs: Object.keys(manifest.programs),
                ...previewAgents(manifest),
                secrets: Object.keys(manifest.secrets),
                ...keyFacts(manifest),
                ...(manifest.endpoints ? { endpoints: manifest.endpoints } : {}),
                uses: usesOf(manifest),
                code: Boolean(manifest.entries),
                ...(manifest.pages ? { pages: pagesOf(manifest) } : {}),
                ...(templates.length ? { templates } : {}),
                ...(skills.length ? { skills } : {}),
              },
            };
          } finally {
            await staged.cleanup();
          }
        },
        run: async (input, context) => {
          const staged = await stage(input.source, context.cwd);
          try {
            return await exclusive(async () => {
              // In chat, the human-approved preview token ALWAYS takes precedence over any caller-supplied reviewId.
              const reviewId = context.approvedReviewId ?? input.reviewId;
              if (reviewId) {
                const earlier = (await readState()).plugins[staged.manifest.name];
                const mismatch = reviews.verify(reviewId, "add", await candidateFingerprint(staged, earlier));
                if (mismatch) throw new EngineError("conflict", mismatch);
              }
              return install(staged);
            });
          } finally {
            await staged.cleanup();
          }
        },
      }),
      defineEntry({
        name: "plugin_update",
        command: ["plugin", "update"],
        localOnly: true,
        summary: "Update plugins: the ones that come with OhMyGame to the version this OhMyGame has, a GitHub one to its latest release",
        description:
          "Without a name, updates every plugin that comes with OhMyGame and has a newer version here (after `omg update`, say); with one, also a plugin from GitHub, to its latest release. A plugin installed from a folder is updated by adding the folder again. Shows what changes (version, new keys or hosts a key goes to, programs) and updates with --yes; its keys and settings stay.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.Optional(Type.String({ minLength: 1, description: "The plugin; every one that comes with OhMyGame by default" })),
          reviewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Optional review token from the preview step binding approval to the exact reviewed update set" })),
        }),
        preview: async (input, context) => {
          const plans = await updates(input.name, context.cwd);
          try {
            if (!plans.some((plan) => plan.staged)) return { unchanged: await noPluginUpdates(plans.map((plan) => plan.note)) };
            const state = await readState();
            const reviewId = reviews.issue("update", await updatePlansFingerprint(plans, state));
            return {
              text: plans.map(describeUpdate).join("\n\n"),
              data: {
                reviewId,
                updates: plans
                  .filter((plan) => plan.staged)
                  .map(({ name, from, to, source, changes: { agents, ...rest } }) => ({ name, from, to, source, ...rest, ...(agents.length ? { agents } : {}) })),
              },
            };
          } finally {
            await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
          }
        },
        run: async (input, context) => {
          const plans = await updates(input.name, context.cwd);
          try {
            // In chat, the human-approved preview token ALWAYS takes precedence over any caller-supplied reviewId.
            const reviewId = context.approvedReviewId ?? input.reviewId;
            return await exclusive(async () => {
              if (reviewId) {
                const state = await readState();
                const mismatch = reviews.verify(reviewId, "update", await updatePlansFingerprint(plans, state));
                if (mismatch) throw new EngineError("conflict", mismatch);
              }
              const updated: { name: string; from: string; to: string }[] = [];
              const lines: string[] = [];
              for (const plan of plans) {
                if (!plan.staged) {
                  lines.push(plan.note);
                  continue;
                }
                const currentInstalled = (await readState()).plugins[plan.name];
                if (
                  !currentInstalled ||
                  currentInstalled.version !== plan.from ||
                  currentInstalled.source !== plan.fromSource ||
                  currentInstalled.sha256 !== plan.fromSha256
                ) {
                  throw new EngineError("conflict", `${plan.name} changed while updating; run omg plugin update again.`);
                }
                const result = await install(plan.staged, { preserveDisabled: true, rollbackOnProblem: true });
                updated.push({ name: plan.name, from: plan.from, to: plan.to });
                lines.push(result.text.replace(`Installed ${plan.name} `, `Updated ${plan.name} ${plan.from} → `));
              }
              return updated.length ? { text: lines.join("\n"), data: { updated } } : await noPluginUpdates(lines);
            });
          } finally {
            await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
          }
        },
      }),
      defineEntry({
        name: "plugin_new",
        command: ["plugin", "new"],
        localOnly: true,
        summary: "Make a new plugin to work on: a folder with its manifest and one entry, and a page or a Skill when asked",
        description:
          "The folder must not exist yet, or be empty; its name is the plugin's unless --name says otherwise (lowercase words joined by -). It gets omg-plugin.json, entries.mjs with one entry that only reads and an example, a README.md, and with --page a project panel built from OhMyGame's page components, with --skill a Skill. Then: omg plugin check <folder>, and omg plugin dev <folder> to use it while working on it. Use omg new --kind plugin (or omg plugin studio) for a standalone Plugin Studio with the ohmygame-plugin authoring Skill.",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "The folder to make, relative to here, or ~/..." }),
          name: Type.Optional(Type.String({ minLength: 1, description: "The plugin's name, the first word of its commands; the folder's name by default" })),
          page: Type.Optional(Type.Boolean({ description: "Add a project panel" })),
          skill: Type.Optional(Type.Boolean({ description: "Add a Skill" })),
        }),
        run: async (input, context) => {
          const target = folderOf(input.folder, context.cwd);
          const name = input.name ?? path.basename(target);
          if (!PLUGIN_NAME.test(name) || name.length > 40) throw new EngineError("invalid_input", `"${name}" can't be a plugin's name: lowercase letters and digits, words joined by "-"`, { next: `omg plugin new ${shellPath(input.folder)} --name <name>` });
          const taken = nameTaken(name);
          if (taken) throw new EngineError("conflict", taken, { next: `omg plugin new ${shellPath(input.folder)} --name <name>` });
          if (existsSync(target) && (await readdir(target)).length) throw new EngineError("conflict", `${target} isn't empty`);
          const files = scaffold(name, { page: input.page === true, skill: input.skill === true });
          for (const [file, text] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(target, file)), { recursive: true });
            await writeFile(path.join(target, file), text);
          }
          return {
            text: [`Made the plugin ${name} in ${target}: ${Object.keys(files).join(", ")}`, `Next: omg plugin check ${shellPath(input.folder)}, then omg plugin dev ${shellPath(input.folder)} to use it while working on it.`].join("\n"),
            data: { name, folder: target, files: Object.keys(files) },
            files: Object.keys(files).map((file) => path.join(target, file)),
          };
        },
      }),
      defineEntry({
        name: "plugin_fork",
        command: ["plugin", "fork"],
        localOnly: true,
        summary: "Copy an installed or built-in plugin into a local folder to customize it",
        description:
          "Copies an installed or built-in plugin's files (skipping hidden files, symlinks, and node_modules) into a new or empty folder so you can edit it and link it with `omg plugin dev <folder>`. Pass --name to fork under a new name (recommended when keeping a plugin-index copy installed; pages referencing the old command prefix need their names updated).",
        risk: "write",
        scope: "global",
        positional: ["plugin", "folder"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1, description: "The installed or built-in plugin to copy" }),
          folder: Type.Optional(Type.String({ minLength: 1, description: "Destination folder (relative to here, or ~/...); defaults to ./<name>" })),
          name: Type.Optional(Type.String({ minLength: 1, description: "Optional new plugin name in omg-plugin.json (lowercase words joined by -)" })),
        }),
        run: async (input, context) => {
          const state = await readState();
          const installed = Object.hasOwn(state.plugins, input.plugin) ? state.plugins[input.plugin] : undefined;
          await assertStudioAccess(installed, context.cwd, input.plugin);
          const sourceFolder = installed
            ? installed.dev
              ? installed.source
              : path.join(folder, input.plugin)
            : bundledPluginsSync(release).find((each) => each.manifest.name === input.plugin)?.folder;
          if (!sourceFolder || !existsSync(sourceFolder)) {
            throw new EngineError("not_found", `No installed or built-in plugin ${input.plugin}.`, { next: "omg plugin list --all" });
          }
          const sourceRoot = await realpath(sourceFolder);
          const finalName = input.name ?? input.plugin;
          if (input.name && input.name !== input.plugin) {
            if (!PLUGIN_NAME.test(input.name) || input.name.length > 40) {
              throw new EngineError("invalid_input", `"${input.name}" can't be a plugin's name: lowercase letters and digits, words joined by "-"`);
            }
            const taken = nameTaken(input.name);
            if (taken) throw new EngineError("conflict", taken);
          }
          const targetArg = input.folder ?? finalName;
          const target = folderOf(targetArg, context.cwd);
          const existing = await lstat(target).catch(() => undefined);
          if (existing) {
            if (!existing.isDirectory()) throw new EngineError("conflict", `${target} exists and isn't a folder.`);
            if ((await readdir(target)).length) throw new EngineError("conflict", `${target} isn't empty.`);
          }
          // Walk up to the nearest existing ancestor to catch symlinks and prevent copying a plugin inside itself.
          let ancestor = target;
          while (!existsSync(ancestor)) {
            const parent = path.dirname(ancestor);
            if (parent === ancestor) break;
            ancestor = parent;
          }
          const realAncestor = existsSync(ancestor) ? await realpath(ancestor) : ancestor;
          const resolvedTarget = path.join(realAncestor, path.relative(ancestor, target));
          if (isWithinPath(sourceRoot, resolvedTarget)) {
            throw new EngineError("invalid_input", `Destination ${target} cannot be inside the source plugin folder.`);
          }
          const { files } = await pluginFiles(sourceRoot);
          const parent = path.dirname(target);
          await mkdir(parent, { recursive: true });
          const staged = await mkdtemp(path.join(parent, ".omg-fork-"));
          let stagedManifest: Manifest;
          try {
            for (const file of files) {
              const dest = path.join(staged, file);
              await mkdir(path.dirname(dest), { recursive: true });
              await copyFile(path.join(sourceRoot, file), dest);
            }
            const manifestPath = path.join(staged, "omg-plugin.json");
            if (input.name && input.name !== input.plugin && existsSync(manifestPath)) {
              const raw = parseJson(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
              raw.name = input.name;
              await writeFile(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
            }
            stagedManifest = await readManifest(staged);
            const { problems } = await folderProblems(staged, stagedManifest);
            if (problems.length) {
              throw new EngineError("invalid_input", `Couldn't fork ${input.plugin} cleanly (hidden files and symlinks are skipped): ${problems.join("; ")}`);
            }
            try {
              if (existing) await rmdir(target);
              await replaceFile(staged, target);
            } catch (cause) {
              const code = (cause as NodeJS.ErrnoException).code;
              if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR" || code === "EPERM") {
                throw new EngineError("conflict", `${target} isn't empty.`);
              }
              throw cause;
            }
          } catch (cause) {
            await rm(staged, { recursive: true, force: true }).catch(() => {});
            throw cause;
          }
          const sameMarket = Boolean(installed?.source.startsWith("market:") && finalName === input.plugin);
          const next = sameMarket
            ? `Next: omg plugin check ${shellPath(targetArg)}, then omg plugin remove ${input.plugin} and omg plugin dev ${shellPath(targetArg)} (or fork with --name to keep both).`
            : `Next: omg plugin check ${shellPath(targetArg)}, then omg plugin dev ${shellPath(targetArg)} to use your copy while editing it.`;
          const notes = finalName !== input.plugin && stagedManifest.pages?.length
            ? [`Note: update any ${input.plugin}_* command names in this plugin's pages to ${finalName}_*.`]
            : [];
          return {
            text: [
              `Forked ${input.plugin}${finalName !== input.plugin ? ` as ${finalName}` : ""} into ${target} (${files.length} file${files.length === 1 ? "" : "s"}).`,
              ...notes,
              next,
            ].join("\n"),
            data: { source: input.plugin, name: finalName, folder: target, files },
            files: files.map((file) => path.join(target, file)),
          };
        },
      }),
      defineEntry({
        name: "plugin_studio",
        command: ["plugin", "studio"],
        localOnly: true,
        summary: "Fork an installed/bundled plugin or adopt an external local plugin into a standalone OhMyGame Plugin Studio",
        description:
          "Creates a dedicated plugin project under `<home>/plugin-projects/` with `AGENTS.md`, the `ohmygame-plugin` Skill, and the plugin inside `plugin/`. With `--action fork`, copies an installed or built-in plugin under a collision-free name (or `--name`) to customize with AI; with `--action adopt`, brings an external dev-linked plugin or local plugin folder into `<home>/plugin-projects/` (or returns its existing Plugin Studio if already one).",
        risk: "write",
        scope: "global",
        positional: ["source"],
        input: Type.Object({
          source: Type.String({ minLength: 1, description: "Installed/built-in plugin name, or a local folder containing omg-plugin.json" }),
          action: Type.Optional(Type.Union([Type.Literal("fork"), Type.Literal("adopt")], { description: "fork: copy under a new name to customize; adopt: bring a local/dev plugin into a Plugin Studio" })),
          name: Type.Optional(Type.String({ minLength: 1, description: "Optional new plugin slug in omg-plugin.json" })),
        }),
        run: async (input, context) => {
          const state = await readState();
          const registry = ProjectRegistry.for(home);
          const installed = Object.hasOwn(state.plugins, input.source) ? state.plugins[input.source] : undefined;
          const localCandidate = folderOf(input.source, context.cwd);
          const isLocalDir = !installed && existsSync(path.join(localCandidate, "omg-plugin.json"));
          const action = input.action ?? (installed?.dev || isLocalDir ? "adopt" : "fork");

          if (action === "adopt" && installed?.dev && !input.name) {
            const allProjects = await registry.list({ visuals: false });
            const existing = allProjects.find((each) => !each.missing && each.kind === "plugin" && isWithinPath(each.root, installed.source));
            if (existing) {
              return {
                text: `${input.source} is already in Plugin Studio ${existing.name} (${existing.root}).`,
                data: { root: existing.root, projectName: existing.name, name: input.source, linked: true, existing: true },
              };
            }
          }

          const sourceFolder = isLocalDir
            ? localCandidate
            : installed
              ? installed.dev
                ? installed.source
                : path.join(folder, input.source)
              : bundledPluginsSync(release).find((each) => each.manifest.name === input.source)?.folder;
          if (!sourceFolder || !existsSync(sourceFolder)) {
            throw new EngineError("not_found", `No installed, built-in, or local plugin ${input.source}.`, { next: "omg plugin list --all" });
          }
          const sourceRoot = await realpath(sourceFolder);
          const sourceManifest = await readManifest(sourceRoot);
          const baseName = sourceManifest.name;

          let finalName: string;
          if (input.name?.trim()) {
            finalName = input.name.trim();
            if (!PLUGIN_NAME.test(finalName) || finalName.length > 40) {
              throw new EngineError("invalid_input", `"${finalName}" can't be a plugin's name: lowercase letters and digits, words joined by "-"`);
            }
            const taken = nameTaken(finalName);
            if (taken) throw new EngineError("conflict", taken);
          } else if (action === "adopt") {
            finalName = baseName;
          } else {
            const stem = `${baseName.slice(0, 30)}-custom`;
            let candidate = stem;
            for (let n = 2; nameTaken(candidate) || Object.hasOwn(state.plugins, candidate); n++) {
              candidate = `${baseName.slice(0, 27)}-custom-${n}`;
            }
            finalName = candidate;
          }

          const studioRoot = await claimStudioFolder(path.join(home, "plugin-projects"), finalName);

          try {
            const targetPluginDir = path.join(studioRoot, "plugin");
            const { files } = await pluginFiles(sourceRoot);
            await mkdir(targetPluginDir, { recursive: true });
            for (const file of files) {
              const dest = path.join(targetPluginDir, file);
              await mkdir(path.dirname(dest), { recursive: true });
              await copyFile(path.join(sourceRoot, file), dest);
            }
            const manifestPath = path.join(targetPluginDir, "omg-plugin.json");
            if (finalName !== baseName && existsSync(manifestPath)) {
              const raw = parseJson(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
              raw.name = finalName;
              await writeFile(manifestPath, `${JSON.stringify(raw, null, 2)}\n`);
              // Rewrite self-entry command prefixes (`<old>_` -> `<new>_`) at identifier boundaries in forked page files so panels work immediately.
              const oldPrefix = `${entryPrefix(baseName)}_`;
              const newPrefix = `${entryPrefix(finalName)}_`;
              if (oldPrefix !== newPrefix) {
                const escaped = oldPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const prefixPattern = new RegExp(`(?<![A-Za-z0-9_])${escaped}`, "g");
                for (const file of files) {
                  if (!/\.(?:html?|m?js|tsx?)$/i.test(file)) continue;
                  const dest = path.join(targetPluginDir, file);
                  const text = await readFile(dest, "utf8").catch(() => undefined);
                  if (text && prefixPattern.test(text)) {
                    prefixPattern.lastIndex = 0;
                    await writeFile(dest, text.replace(prefixPattern, newPrefix));
                  }
                }
              }
            }
            const studioManifest = await readManifest(targetPluginDir);
            const { problems } = await folderProblems(targetPluginDir, studioManifest);
            if (problems.length) {
              throw new EngineError("invalid_input", `Couldn't prepare ${baseName} in a Plugin Studio: ${problems.join("; ")}`);
            }
            await writeFile(path.join(studioRoot, PROJECT_FILE), projectFileText({ plugin: "plugin" }));
            await writeFile(path.join(studioRoot, ".gitignore"), `${DEFAULT_GITIGNORE}sandbox/.ohmygame/\n`);
            await writeFile(path.join(studioRoot, "AGENTS.md"), `# This project\n\n${PLUGIN_PROJECT_NOTES}\n`);
            writePluginSkillFiles(studioRoot);
            await ensurePluginSandbox(studioRoot);
            await registry.record(studioRoot, { force: true });

            // Adopting an already globally dev-linked plugin keeps it global so active games keep working;
            // newly forked or unlinked local plugins with zero secrets/programs/external uses link in Studio-only mode.
            let linked = false;
            const keepGlobal = action === "adopt" && Boolean(installed?.dev && !installed.studio) && finalName === baseName;
            const autoSafe =
              keepGlobal ||
              (!Object.keys(studioManifest.secrets).length && !Object.keys(studioManifest.programs).length && !(studioManifest.uses?.length));
            if (autoSafe) {
              const dev = catalog.get("plugin_dev");
              if (dev) {
                await dev.run({ folder: targetPluginDir, ...(keepGlobal ? {} : { studio: true }) }, { ...context, cwd: studioRoot }).then(
                  () => {
                    linked = true;
                  },
                  () => {},
                );
              }
            }
            const projectName = path.basename(studioRoot);
            return {
              text: `${action === "adopt" ? "Adopted" : "Forked"} ${baseName} into Plugin Studio ${projectName} (${studioRoot}).`,
              data: { root: studioRoot, projectName, name: finalName, from: baseName, action, linked, ...(linked ? { scope: keepGlobal ? "global" : "studio" } : {}) },
            };
          } catch (cause) {
            await rm(studioRoot, { recursive: true, force: true }).catch(() => {});
            throw cause;
          }
        },
      }),
      defineEntry({
        name: "plugin_check",
        command: ["plugin", "check"],
        localOnly: true,
        summary: "Check a plugin's folder as installing would, and run its entries' examples",
        description:
          "Checks omg-plugin.json, the files it names (entries module, pages, icon, templates, Skills), the entries the module exports, that what it \"uses\" is in this engine, and its size (at most 50 MB, hidden files and node_modules aside). Then each entry's \"examples\" are checked against its input, and those of entries that only read are run: in the project you're in for a project entry. Its code runs as an installed plugin's does, with the plugin's own keys if it is installed. Fails, listing every problem, when there are any. Installs nothing.",
        risk: "read",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({ folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }) }),
        run: async (input, context) => {
          const { root, manifest, examples, entries, files, bytes, tried, size, templates, skills } = await checked(input.folder, context);
          const pages = manifest.pages?.length ?? 0;
          const notes: string[] = [...(await categoryNotes(root)), ...(await pluginUiNotes(root, manifest, files))];
          const agents = manifest.agents?.length ?? 0;
          const parts = [
            `${entries.length} entr${entries.length === 1 ? "y" : "ies"}`,
            `${pages} page${pages === 1 ? "" : "s"}`,
            ...(agents ? [`${agents} agent${agents === 1 ? "" : "s"}`] : []),
            ...(templates ? [`${templates} template${templates === 1 ? "" : "s"}`] : []),
            ...(skills ? [`${skills} Skill${skills === 1 ? "" : "s"}`] : []),
            size,
          ];
          const exampleLines = tried.length
            ? ["Examples:", ...tried]
            : entries.length
              ? ["No entry has examples; add some for check to run."]
              : [];
          return {
            text: [
              `${manifest.name} ${manifest.version} is ready: ${parts.join(", ")}.`,
              ...exampleLines,
              ...notes.map((note) => `Note: ${note}`),
              `Next: omg plugin dev ${shellPath(input.folder)} to use it as you work on it.`,
            ].join("\n"),
            data: { name: manifest.name, version: manifest.version, entries, examples, pages, ...(agents ? { agents: manifest.agents!.map((agent) => agent.id) } : {}), templates, skills, files: files.length, bytes, ...(notes.length ? { notes } : {}) },
          };
        },
      }),
      defineEntry({
        name: "plugin_publish",
        command: ["plugin", "publish"],
        localOnly: true,
        summary: "Publish a plugin's folder to GitHub from your account, as a release OhMyGame's plugin index can list",
        description:
          "Checks the folder as omg plugin check does (and stops at any problem), then puts its files (hidden ones and node_modules aside) in the public repository <your GitHub login>/<name> (--repository for another name), adds the ohmygame-plugin topic, and makes the release v<version> with the plugin packed as <name>-<version>.tar.gz. omg plugin add <login>/<repository> installs it from there; OhMyGame's plugin index lists it as <login>/<name>. A version is published once: raise \"version\" to publish again. A repository of that name that isn't this plugin is left alone. Needs omg github login.",
        risk: "public",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }),
          repository: Type.Optional(Type.String({ minLength: 1, maxLength: 100, pattern: REPOSITORY_NAME_PATTERN, description: "The repository's name; the plugin's by default" })),
          categories: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              minItems: 1,
              maxItems: MAX_PLUGIN_CATEGORIES,
              description: "1–3 Discover categories (primary first), written into the published omg-plugin.json without editing local files",
            }),
          ),
        }),
        preview: async (input, context) => {
          const login = GitHubAccount.for(home).view().login;
          if (!login) throw new EngineError("auth_required", "Sign in to GitHub first", { next: "omg github login" });
          const override = input.categories ? validatePluginCategories(input.categories) : undefined;
          const { root, manifest, files, size } = await checked(input.folder, context);
          const effectiveCategories = override ?? manifest.categories ?? [];
          const repository = `github.com/${login}/${input.repository ?? manifest.name}`;
          const warnings = override ? [] : await categoryNotes(root);
          return {
            text: [
              `Publish ${manifest.name} ${manifest.version} to the public repository ${repository} (${size}) with the release v${manifest.version}; omg plugin add ${login}/${input.repository ?? manifest.name} installs it, and OhMyGame's plugin index lists it as ${login.toLowerCase()}/${manifest.name}.`,
              ...(effectiveCategories.length ? [`Categories: ${effectiveCategories.join(", ")}`] : []),
              ...warnings.map((warning) => `Warning: ${warning}`),
            ].join("\n"),
            data: {
              login,
              repository: `https://${repository}`,
              id: `${login.toLowerCase()}/${manifest.name}`,
              name: manifest.name,
              version: manifest.version,
              files: files.length,
              ...(effectiveCategories.length ? { categories: effectiveCategories } : {}),
              ...(warnings.length ? { warnings } : {}),
            },
          };
        },
        run: async (input, context) => {
          const override = input.categories ? validatePluginCategories(input.categories) : undefined;
          const { root, manifest, files } = await checked(input.folder, context);
          const published = await GitHubAccount.for(home).session((github) => publishPlugin(github, root, manifest, files, input.repository, undefined, override));
          return { text: `Published ${manifest.name} ${manifest.version}: ${published.release} (${published.asset}).`, data: published };
        },
      }),
      defineEntry({
        name: "project_plugin",
        command: ["project", "plugin"],
        summary: "The plugin a plugin project makes: its manifest, whether omg plugin dev has it linked, its commands and pages",
        description: "A plugin project (omg new --kind plugin) keeps its plugin in the folder ohmygame.json names (\"plugin\": \"plugin\"). Says what the manifest says, and whether the plugin is linked from that folder (omg plugin dev plugin), with the entries and problems it loaded with; another plugin of its name installed from elsewhere is named.",
        risk: "read",
        scope: "project",
        input: Type.Object({}),
        run: async (_input, context) => {
          await busy;
          const root = await projectRoot(context.cwd!);
          const found = await chosenPlugin(root);
          if (!found) return { text: 'This project doesn\'t make a plugin: its ohmygame.json names no "plugin" folder.', data: { plugin: null } };
          syncPluginSkill(root);
          const target = await ensurePluginSandbox(root);
          const relative = relativePath(root, found);
          let manifest: Manifest;
          try {
            manifest = await readManifest(found);
          } catch (cause) {
            const problem = cause instanceof Error ? cause.message : String(cause);
            return { text: `${relative}/ isn't a plugin yet: ${problem}`, data: { plugin: { folder: found, relative, problem }, target } };
          }
          const realFound = await realpath(found);
          const storedState = await readState();
          const installed = storedState.plugins[manifest.name];
          const linked = Boolean(installed?.dev && samePath(installed.source, realFound));
          const scope = linked ? (installed?.studio ? ("studio" as const) : ("global" as const)) : undefined;
          const previousName = !linked ? Object.entries(storedState.plugins).find(([, each]) => each.dev && samePath(each.source, realFound))?.[0] : undefined;
          const current = linked
            ? (loaded.get(manifest.name) ?? (installed?.studio ? await ensureStudioLoaded(manifest.name) : undefined))
            : previousName
              ? loaded.get(previousName)
              : undefined;
          const icon = await iconOf(found, manifest);
          const warnings = await categoryNotes(found);
          const allKeys = readKeys();
          const setKeys = allKeys[manifest.name] ?? {};
          const allEndpoints = loadEndpoints().value;
          const endpoints = manifest.endpoints ? endpointRowsFor(manifest.name, allKeys, allEndpoints) : undefined;
          const descriptors: EntryDescriptor[] = (current?.entries ?? [])
            .map((entryName) => catalog.getForScope(entryName, current?.scopeKey)?.descriptor)
            .filter((descriptor): descriptor is EntryDescriptor => Boolean(descriptor));
          const plugin = {
            folder: found,
            relative,
            name: manifest.name,
            ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
            version: manifest.version,
            description: manifest.description,
            categories: manifest.categories ?? [],
            ...(warnings.length ? { warnings } : {}),
            ...(icon ? { icon } : {}),
            keys: Object.fromEntries(Object.keys(manifest.secrets).map((key) => [key, Boolean(setKeys[key])])),
            ...keyFacts(manifest),
            ...(manifest.endpoints ? { endpointsSpec: manifest.endpoints, endpoints } : {}),
            uses: usesOf(manifest),
            programs: Object.keys(manifest.programs),
            pages: pagesOf(manifest),
            linked,
            ...(scope ? { scope } : {}),
            ...(linked && allowsAi(manifest.name) ? { ai: true } : {}),
            ...(installed && !linked ? { installedFrom: installed.source } : {}),
            revision: current?.revision ?? revisionOf(manifest.name),
            entries: current?.entries ?? [],
            descriptors,
            problems: current?.problems ?? [],
            errorCount: errorCountOf(manifest.name),
            historicalErrorCount: historicalErrorCountOf(manifest.name),
          };
          const state = linked
            ? `linked${scope === "studio" ? " (Studio only)" : ""} (omg plugin dev ${relative}): ${plugin.entries.length} entr${plugin.entries.length === 1 ? "y" : "ies"}${plugin.problems.length ? `, problems: ${plugin.problems.join("; ")}` : ""}`
            : installed
              ? `not linked; a ${manifest.name} from ${installed.source} is installed`
              : `not linked: omg plugin dev ${relative}`;
          return { text: `${manifest.name} ${manifest.version} in ${relative}/, ${state}`, data: { plugin, target } };
        },
      }),
      defineEntry({
        name: "plugin_lab",
        command: ["plugin", "lab"],
        localOnly: true,
        summary: "Inspect or reset a Plugin Studio's isolated sandbox/ test project, or copy a real game into it",
        description:
          "Manages `<studio>/sandbox/`, the disposable test game project where project-scoped plugin panels, commands, `omg plugin check` examples, and `omg plugin shot` run inside Plugin Studio. `--action status` reports the current sandbox target; `--action reset --fixture sample|empty` wipes and rebuilds `sandbox/`; `--action copy --project <folder>` copies a game's non-sensitive files into `sandbox/` (skipping `.git`, `node_modules`, `.ohmygame`, and `.env*`).",
        risk: "write",
        scope: "project",
        input: Type.Object({
          action: Type.Union([Type.Literal("status"), Type.Literal("reset"), Type.Literal("copy")], {
            default: "status",
            description: "status: inspect sandbox/; reset: rebuild from sample or empty fixture; copy: copy a game project into sandbox/",
          }),
          fixture: Type.Optional(Type.Union([Type.Literal("sample"), Type.Literal("empty")], { default: "sample", description: "Fixture for --action reset (default sample)" })),
          project: Type.Optional(Type.String({ minLength: 1, description: "Source game project folder for --action copy" })),
        }),
        preview: async (input, context) => {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (!(await chosenPlugin(root))) {
            throw new EngineError("invalid_input", "omg plugin lab only works inside a Plugin Studio project.");
          }
          if (input.action === "status") {
            const target = await ensurePluginSandbox(root);
            return {
              unchanged: {
                text: `Plugin Studio sandbox (${target.mode}, rev ${target.revision}): ${target.files} file${target.files === 1 ? "" : "s"} at ${target.root}${target.source ? ` (copied from ${target.source})` : ""}.`,
                data: { target },
              },
            };
          }
          if (input.action === "reset") {
            const fixture = input.fixture ?? "sample";
            return {
              text: `Reset ${path.join(root, "sandbox")} to the ${fixture === "sample" ? "built-in sample game" : "empty sandbox"} fixture. Any changes inside sandbox/ will be replaced.`,
              data: { action: "reset", fixture, root: path.join(root, "sandbox") },
            };
          }
          if (!input.project) throw new EngineError("invalid_input", "--action copy requires --project <folder>.");
          const { root: source } = await validateSandboxCopySource(root, folderOf(input.project, context.cwd));
          return {
            text: `Copy ${source} into ${path.join(root, "sandbox")} (skipping .git, node_modules, .ohmygame, and .env*). Any changes inside sandbox/ will be replaced.`,
            data: { action: "copy", project: source, root: path.join(root, "sandbox") },
          };
        },
        run: async (input, context) => {
          const root = await projectRoot(context.cwd ?? process.cwd());
          if (!(await chosenPlugin(root))) {
            throw new EngineError("invalid_input", "omg plugin lab only works inside a Plugin Studio project.");
          }
          if (input.action === "status") {
            const target = await ensurePluginSandbox(root);
            return {
              text: `Plugin Studio sandbox (${target.mode}, rev ${target.revision}): ${target.files} file${target.files === 1 ? "" : "s"} at ${target.root}${target.source ? ` (copied from ${target.source})` : ""}.`,
              data: { target },
            };
          }
          let target;
          if (input.action === "reset") {
            target = await resetPluginSandbox(root, input.fixture ?? "sample");
          } else {
            if (!input.project) throw new EngineError("invalid_input", "--action copy requires --project <folder>.");
            target = await copyProjectToSandbox(root, folderOf(input.project, context.cwd));
          }
          publish("project.changed", { project: root, files: ["sandbox"] });
          return {
            text:
              input.action === "reset"
                ? `Reset sandbox/ to ${target.mode === "empty" ? "empty sandbox" : "sample game"} (${target.files} file${target.files === 1 ? "" : "s"}, rev ${target.revision}).`
                : `Copied ${target.source} into sandbox/ (${target.files} file${target.files === 1 ? "" : "s"}, rev ${target.revision}).`,
            data: { target },
          };
        },
      }),
      defineEntry({
        name: "plugin_dev",
        command: ["plugin", "dev"],
        localOnly: true,
        summary: "Install a plugin's folder as it is, to work on it: saving a file loads it again",
        description:
          "Links the folder into the installed plugins instead of copying it, and loads the plugin again a moment after any of its files change (hidden ones and node_modules aside): its entries, pages and Skills follow the folder. Shows the keys it keeps and where each goes first, as omg plugin add does, and links with --yes. Replaces an installed plugin of the same name. omg plugin remove <name> unlinks it, keeping the folder.",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }),
          studio: Type.Optional(Type.Boolean({ description: "Link only inside this Plugin Studio (hidden from global Installed, sidebar, and game projects)" })),
          reviewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Optional review token from the preview step binding approval to the exact reviewed folder" })),
        }),
        preview: async (input, context) => {
          const root = await existingFolder(input.folder, context.cwd);
          if (input.studio) {
            const candidate = await findProject(root);
            const studioPlugin = candidate ? await chosenPlugin(candidate) : undefined;
            const realStudioPlugin = studioPlugin ? await realpath(studioPlugin).catch(() => studioPlugin) : undefined;
            if (!candidate || !realStudioPlugin || !samePath(realStudioPlugin, root)) {
              throw new EngineError("invalid_input", "--studio requires the folder to match the Plugin Studio project's configured plugin folder.");
            }
          }
          const manifest = await readManifest(root);
          runnable(manifest);
          await replaceable(manifest.name, root);
          const earlier = installedOf(await readState(), manifest.name);
          const templates = (await templatesOf(root, manifest)).map(({ name, title }) => ({ name, title }));
          const skills = skillsOf(root, manifest.skills);
          const scope = input.studio ? "studio" : "global";
          const reviewId = reviews.issue("dev", await candidateFingerprint({ root, manifest, source: root }, earlier, scope));
          return {
            text: [
              describe(manifest, root, earlier),
              input.studio
                ? "Linked in Studio-only mode (hidden from global Installed, sidebar, and game projects): saving a file loads it again."
                : "Linked, not copied: saving a file in the folder loads the plugin again.",
            ].join("\n"),
            data: {
              reviewId,
              name: manifest.name,
              ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
              version: manifest.version,
              description: manifest.description,
              source: root,
              scope,
              ...(earlier ? { replaces: earlier.version } : {}),
              programs: Object.keys(manifest.programs),
              ...previewAgents(manifest),
              secrets: Object.keys(manifest.secrets),
              ...keyFacts(manifest),
              ...(manifest.endpoints ? { endpoints: manifest.endpoints } : {}),
              uses: usesOf(manifest),
              code: Boolean(manifest.entries),
              ...(manifest.pages ? { pages: pagesOf(manifest) } : {}),
              ...(templates.length ? { templates } : {}),
              ...(skills.length ? { skills } : {}),
            },
          };
        },
        run: async (input, context) => {
          const root = await existingFolder(input.folder, context.cwd);
          let studioRoot: string | undefined;
          if (input.studio) {
            const candidate = await findProject(root);
            const studioPlugin = candidate ? await chosenPlugin(candidate) : undefined;
            const realStudioPlugin = studioPlugin ? await realpath(studioPlugin).catch(() => studioPlugin) : undefined;
            if (!candidate || !realStudioPlugin || !samePath(realStudioPlugin, root)) {
              throw new EngineError("invalid_input", "--studio requires the folder to match the Plugin Studio project's configured plugin folder.");
            }
            studioRoot = await realpath(candidate);
          }
          return exclusive(async () => {
            const manifest = await readManifest(root);
            runnable(manifest);
            await replaceable(manifest.name, root);
            const taken = nameTaken(manifest.name);
            if (taken) throw new EngineError("conflict", taken);
            const storedBefore = loadState();
            refuseUnreadable(storedBefore, stateFile);
            const stateBefore = storedBefore.value;
            const prevRecord = installedOf(stateBefore, manifest.name);
            const previous = prevRecord ? { ...prevRecord } : undefined;
            const previousAi = stateBefore.ai ? [...stateBefore.ai] : undefined;
            const previousRetained = stateBefore.retained ? { ...stateBefore.retained } : undefined;
            const reviewId = context.approvedReviewId ?? input.reviewId;
            if (reviewId) {
              const mismatch = reviews.verify(reviewId, "dev", await candidateFingerprint({ root, manifest, source: root }, previous, studioRoot ? "studio" : "global"));
              if (mismatch) throw new EngineError("conflict", mismatch);
            }
            await mkdir(folder, { recursive: true });
            const target = path.join(folder, manifest.name);
            const devStage = await mkdtemp(path.join(home, ".plugin-dev-stage-"));
            const prevBackup = path.join(devStage, "prev");
            let unloaded = false;
            let removedPrevLink = false;
            let movedPrev = false;
            let linkedNew = false;
            let restoredPrev = false;
            let restoredRetained = true;
            let devPurge: StagedRetentionPurge | undefined;
            let devCommitted = false;
            try {
              // Synchronously gate active runs and retire the current runtime with zero awaits before unloading.
              const running = loaded.get(manifest.name)?.process;
              if (previous && (running?.activeRuns() ?? 0) > 0) {
                throw new EngineError("conflict", `${manifest.name} has an active run in progress; wait for it to finish before linking.`);
              }
              running?.retire();
              await unload(manifest.name);
              unloaded = true;
              const hadTarget = Boolean(await lstat(target).catch(() => undefined));
              if (hadTarget) {
                if (previous?.dev) {
                  await rm(target, { recursive: true, force: true, maxRetries: 10 });
                  removedPrevLink = true;
                } else {
                  await replaceFile(target, prevBackup);
                  movedPrev = true;
                }
              }
              await symlink(root, target, process.platform === "win32" ? "junction" : "dir");
              linkedNew = true;
              const state = await readState();
              devPurge = await stageRetainedPurge(state, manifest.name, root, manifest, devStage);
              state.plugins[manifest.name] = {
                source: root,
                version: manifest.version,
                sha256: "",
                installedAt: new Date().toISOString(),
                dev: true,
                ...(studioRoot ? { studio: studioRoot } : {}),
              };
              await writeState(state);
              devCommitted = true;
            } catch (cause) {
              if (unloaded || removedPrevLink || movedPrev || linkedNew || devPurge) {
                if (linkedNew) await rm(target, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
                if (movedPrev) {
                  try {
                    await replaceFile(prevBackup, target);
                    restoredPrev = true;
                  } catch (restoreError) {
                    log(`plugin ${manifest.name}: failed to restore previous copy from ${prevBackup}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
                  }
                } else if (removedPrevLink && previous?.dev && existsSync(previous.source)) {
                  await symlink(previous.source, target, process.platform === "win32" ? "junction" : "dir").catch(() => {});
                }
                restoredRetained = await restoreRetainedPurge(manifest.name, devPurge);
                const restored = await readState();
                if (previous) restored.plugins[manifest.name] = previous;
                else delete restored.plugins[manifest.name];
                if (previousAi) restored.ai = previousAi;
                else delete restored.ai;
                if (previousRetained) restored.retained = previousRetained;
                else delete restored.retained;
                await writeState(restored).catch(() => {});
                if (!closing && previous && !previous.disabled && (!movedPrev || restoredPrev)) {
                  if (previous.dev && existsSync(previous.source)) watchDev(manifest.name, previous.source);
                  const reloaded = await load(manifest.name).catch(() => undefined);
                  publish("plugin.changed", {
                    name: manifest.name,
                    version: previous.version,
                    problems: reloaded?.problems ?? [],
                    revision: reloaded?.revision ?? revisionOf(manifest.name),
                    ...(previous.studio ? { scope: "studio" as const, studio: previous.studio } : { scope: "global" as const }),
                  } satisfies PluginChangedEvent);
                }
              }
              throw cause;
            } finally {
              const retainedBackupLeft = existsSync(path.join(devStage, "retained-data"));
              if (devCommitted || ((!movedPrev || restoredPrev) && restoredRetained && !retainedBackupLeft)) {
                await rm(devStage, { recursive: true, force: true, maxRetries: 10 }).catch(() => {});
              }
            }
            watchDev(manifest.name, root);
            const result = await load(manifest.name);
            if (!result) throw new EngineError("cancelled", "OhMyGame is stopping.");
            publish("plugin.changed", {
              name: manifest.name,
              version: manifest.version,
              problems: result.problems,
              revision: result.revision,
              scope: studioRoot ? "studio" : "global",
              ...(studioRoot ? { studio: studioRoot } : {}),
              ...(result.changed ? { changed: result.changed } : {}),
              ...(!previous ? { installed: true } : {}),
            } satisfies PluginChangedEvent);
            const scopeNote = studioRoot ? " in Studio-only mode (hidden from global Installed, sidebar, and game projects)" : "";
            const lines = [`Linked ${manifest.name} ${manifest.version} from ${root}${scopeNote}: ${installedSummary(manifest, result.entries.length)}. Saving a file loads it again; omg plugin remove ${manifest.name} unlinks it and keeps the folder.`];
            for (const problem of result.problems) lines.push(`Problem: ${problem}`);
            return {
              text: lines.join("\n"),
              data: { name: manifest.name, version: manifest.version, folder: root, scope: studioRoot ? "studio" : "global", entries: result.entries, problems: result.problems },
            };
          });
        },
      }),
      defineEntry({
        name: "plugin_list",
        command: ["plugin", "list"],
        summary: "List installed plugins, their entries and which keys are set; --all adds the ones that come with OhMyGame (its agents and model services as installed)",
        risk: "read",
        scope: "global",
        input: Type.Object({ all: Type.Optional(Type.Boolean({ description: "Also list the plugins that come with OhMyGame: the agents and model services, part of it, as installed (builtIn), the others as available" })) }),
        run: async (input, context) => {
          await busy;
          await userPathRead();
          const project = context.cwd ? await findProject(context.cwd) : undefined;
          const starred = project ? projectPlugins(project) : [];
          const starredSet = new Set(starred);
          const state = await readState();
          const setKeys = readKeys();
          const templates = await pluginTemplates(home, inventory.snapshot());
          // A newer version that comes with this version of OhMyGame (after `omg update`); GitHub releases aren't asked here.
          const bundled = bundledPluginsSync(release);
          const marketVersions = cachedMarketVersions();
          const githubCache = readGitHubCache();
          // A plugin from before names and categories takes the ones the copy that comes with OhMyGame has.
          const shippedManifests = new Map(bundled.map((plugin) => [plugin.manifest.name, plugin.manifest]));
          const globalEntries = Object.entries(state.plugins).filter(([, installed]) => !installed.studio);
          // Icons as data: URLs; one installed before it had an icon takes the one its copy that comes with OhMyGame has.
          const manifests = new Map(
            await Promise.all(
              globalEntries.map(async ([name, installed]) => {
                const current = loaded.get(name)?.manifest;
                if (current) return [name, current] as const;
                if (installed.disabled) return [name, await readManifest(path.join(folder, name)).catch(() => undefined)] as const;
                return [name, undefined] as const;
              }),
            ),
          );
          const icons = new Map(
            await Promise.all(
              globalEntries.map(async ([name, installed]) => {
                const manifest = manifests.get(name);
                const shippedOne = isOfficialSource(name, installed.source) ? bundled.find((plugin) => plugin.manifest.name === name) : undefined;
                const icon = (manifest && (await iconOf(path.join(folder, name), manifest))) ?? (shippedOne && (await iconOf(shippedOne.folder, shippedOne.manifest)));
                return [name, icon] as const;
              }),
            ),
          );
          // What it makes for `omg gen`, from the entries it loaded.
          const madeBy = (entries: string[]) => [...new Set(entries.flatMap((entry) => { const made = catalog.get(entry)?.descriptor.provides; return made ? [made] : []; }))];
          const agentsOf = (manifest: Manifest | undefined) => (manifest?.agents?.length ? { agents: manifest.agents.map((agent) => agent.id) } : {});
          const providerSet = shared.read();
          const allEndpoints = loadEndpoints().value;
          const aiAllowed = new Set(state.ai ?? []);
          const updateFromShippedSet = new Set<string>();
          const installedRows = globalEntries.map(([name, installed]) => {
            const current = loaded.get(name);
            const manifest = manifests.get(name);
            const liveProvides = madeBy(current?.entries ?? []);
            const providerKinds = isOfficialSource(name, installed.source) ? (providerMediaKinds(name) ?? []) : [];
            const provides = liveProvides.length ? liveProvides : installed.disabled ? (installed.provides?.length ? installed.provides : providerKinds) : providerKinds;
            const hasCommands = (current?.entries ?? []).some((entryName) => {
              const descriptor = catalog.get(entryName)?.descriptor;
              return Boolean(descriptor && !descriptor.provides && descriptor.agents !== false && descriptor.risk !== "secret");
            });
            const dynamicModels = (current?.entries ?? []).some((entryName) => Boolean(catalog.get(entryName)?.descriptor.dynamicModels));
            const icon = icons.get(name);
            const official = isOfficialSource(name, installed.source);
            const seeded = official && shippedManifests.has(name);
            // A newer version that comes with this version of OhMyGame, in the plugin index as last read, or in cached GitHub release checks.
            const officialUpdate = official ? bestOfficialUpdate(name, installed.version, shippedManifests, undefined, marketVersions) : undefined;
            const offered = officialUpdate
              ? officialUpdate.version
              : installed.source.startsWith("market:")
                ? indexedVersion(installed.source, marketVersions)
                : githubOfferedVersion(name, installed, githubCache);
            const update = offered && newer(offered, installed.version) ? offered : undefined;
            if (update && officialUpdate?.source === name) updateFromShippedSet.add(name);
            const secrets = manifest ? Object.keys(manifest.secrets) : [];
            const errorCount = errorCountOf(name);
            const runningProcesses = processes.runningCount(name);
            const shippedOne = official ? shippedManifests.get(name) : undefined;
            const effectiveManifest = manifest ?? shippedOne;
            const incompatible = current?.incompatible ?? (manifest ? tooNew(manifest, release) : undefined);
            const keysMap = Object.fromEntries(
              secrets.map((key) => [
                key,
                Boolean(
                  setKeys[name]?.[key] ||
                    (installed.disabled && providerSet[officialSharedProvider(name, key, installed.source, manifest?.secrets[key]?.hosts, approvedSharedHosts(name, key))?.id ?? ""]),
                ),
              ]),
            );
            const endpoints = manifest?.endpoints ? endpointRowsFor(name, setKeys, allEndpoints) : [];
            const status = pluginSecretsStatus(manifest?.secrets ?? {}, keysMap, {
              endpointsDeclared: Boolean(manifest?.endpoints),
              endpointCount: endpoints.length,
            });
            return {
              name,
              version: installed.version,
              source: installed.source,
              seeded,
              materialized: true as const,
              official,
              enabled: !installed.disabled,
              compatible: !incompatible,
              ...(incompatible ? { incompatibilityReason: incompatible } : {}),
              code: Boolean(effectiveManifest?.entries),
              ...(installed.dev ? { dev: true } : {}),
              ...(installed.disabled ? { disabled: true } : {}),
              ...(starredSet.has(name) ? { starred: true } : {}),
              ...(isProjectTool(effectiveManifest, provides) ? { projectTool: true } : {}),
              hasCommands,
              ...(update ? { update } : {}),
              ...(manifest ? { description: manifest.description, programs: Object.keys(manifest.programs), ...(!installed.disabled && !incompatible && manifest.pages ? { pages: pagesOf(manifest) } : {}) } : {}),
              ...((own, shipped) => ({
                ...((own?.displayName ?? shipped?.displayName) ? { displayName: own?.displayName ?? shipped?.displayName } : {}),
                ...((own?.about ?? shipped?.about) ? { about: own?.about ?? shipped?.about } : {}),
                ...((own?.homepage ?? shipped?.homepage) ? { homepage: own?.homepage ?? shipped?.homepage } : {}),
                ...((own?.categories ?? shipped?.categories) ? { categories: own?.categories ?? shipped?.categories } : {}),
                ...((own?.try ?? shipped?.try) ? { try: own?.try ?? shipped?.try } : {}),
              }))(manifest, shippedOne),
              ...(icon ? { icon } : {}),
              entries: current?.entries ?? [],
              ...(provides.length ? { provides } : {}),
              ...(dynamicModels ? { dynamicModels: true } : {}),
              ...agentsOf(manifest),
              templates: templates.filter((template) => template.plugin === name).map(({ name, title }) => ({ name, title })),
              skills: installed.disabled || incompatible ? [] : skillsOf(path.join(folder, name), manifest?.skills),
              keys: keysMap,
              missingKeys: status.missingKeys,
              configured: status.ready,
              ...keyFacts(manifest, shippedOne),
              ...(manifest?.endpoints ? { endpointsSpec: manifest.endpoints, endpoints } : {}),
              uses: usesOf(manifest),
              ...(aiAllowed.has(name) ? { ai: true } : {}),
              ...(errorCount ? { errorCount } : {}),
              ...(runningProcesses ? { runningProcesses } : {}),
              problems: installed.disabled ? [] : (current?.problems ?? ["Not loaded"]),
            };
          });
          // The agents and model services that come with OhMyGame, as installed: an agent works without adding it, and
          // a model service's plugin is installed with its key (Settings › Providers), so it loads nothing before.
          const builtIns = await Promise.all(
            (input.all ? bundled : [])
              .filter(({ manifest, provides }) => !state.plugins[manifest.name] && comesInstalled(manifest, provides))
              .map(async ({ folder: shippedFolder, manifest, provides: seedProvides }) => {
              const made = seedProvides?.length ? seedProvides : (providerMediaKinds(manifest.name) ?? []);
              const icon = await iconOf(shippedFolder, manifest);
              const incompatible = tooNew(manifest, release);
              const keysMap = Object.fromEntries(
                Object.keys(manifest.secrets).map((key) => [key, Boolean(setKeys[manifest.name]?.[key] || providerSet[sharedProvider(manifest.name, key)?.id ?? ""])]),
              );
              const endpoints = manifest.endpoints ? endpointRowsFor(manifest.name, setKeys, allEndpoints) : [];
              const status = pluginSecretsStatus(manifest.secrets, keysMap, {
                endpointsDeclared: Boolean(manifest.endpoints),
                endpointCount: endpoints.length,
              });
              return {
                name: manifest.name,
                version: manifest.version,
                source: manifest.name,
                builtIn: true as const,
                seeded: true as const,
                materialized: false as const,
                official: true as const,
                enabled: true as const,
                compatible: !incompatible,
                ...(incompatible ? { incompatibilityReason: incompatible } : {}),
                code: Boolean(manifest.entries),
                description: manifest.description,
                ...(manifest.about ? { about: manifest.about } : {}),
                ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
                programs: Object.keys(manifest.programs),
                ...(!incompatible && manifest.pages ? { pages: pagesOf(manifest) } : {}),
                ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
                ...(manifest.categories ? { categories: manifest.categories } : {}),
                ...(manifest.try ? { try: manifest.try } : {}),
                ...(icon ? { icon } : {}),
                entries: [],
                hasCommands: false,
                ...(made.length ? { provides: made } : {}),
                ...agentsOf(manifest),
                templates: incompatible ? [] : (await templatesOf(shippedFolder, manifest)).map(({ name, title }) => ({ name, title })),
                skills: incompatible ? [] : skillsOf(shippedFolder, manifest.skills),
                keys: keysMap,
                missingKeys: status.missingKeys,
                configured: status.ready,
                ...keyFacts(manifest),
                ...(manifest.endpoints ? { endpointsSpec: manifest.endpoints, endpoints } : {}),
                uses: usesOf(manifest),
                problems: [] as string[],
              };
            }),
          );
          const plugins = [...installedRows, ...builtIns];
          // What comes with OhMyGame and isn't installed: what each does and what it needs before it's any use.
          const available = input.all
            ? await Promise.all(
              bundled
                .filter(({ manifest, provides }) => !state.plugins[manifest.name] && !comesInstalled(manifest, provides))
                .map(async ({ folder, manifest }) => ({
                  name: manifest.name,
                  ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
                  version: manifest.version,
                  description: manifest.description,
                  ...(manifest.about ? { about: manifest.about } : {}),
                  ...(manifest.homepage ? { homepage: manifest.homepage } : {}),
                  ...keyFacts(manifest),
                  uses: usesOf(manifest),
                  programs: Object.entries(manifest.programs).map(([program, about]) => ({ name: program, about: about.about, found: Boolean(programAt(manifest.name, program, about)) })),
                  templates: (await templatesOf(folder, manifest)).map(({ name, title }) => ({ name, title })),
                  skills: skillsOf(folder, manifest.skills),
                  ...agentsOf(manifest),
                  ...(manifest.pages ? { pages: pagesOf(manifest) } : {}),
                  ...(manifest.categories ? { categories: manifest.categories } : {}),
                  ...(manifest.endpoints ? { endpointsSpec: manifest.endpoints } : {}),
                  ...(manifest.try ? { try: manifest.try } : {}),
                  ...(starredSet.has(manifest.name) ? { starred: true } : {}),
                  ...(isProjectTool(manifest) ? { projectTool: true } : {}),
                  ...(await iconOf(folder, manifest).then((icon) => (icon ? { icon } : {}))),
                })),
            )
            : undefined;
          const extra = { ...(available ? { available } : {}), ...(project ? { project, starred } : {}) };
          const missingStarred = project ? starred.filter((name) => !state.plugins[name] || Boolean(state.plugins[name]?.studio)) : [];
          const disabledStarred = project ? starred.filter((name) => Boolean(state.plugins[name]?.disabled && !state.plugins[name]?.studio)) : [];
          const starredNotes = [
            ...(missingStarred.length ? [`Starred in ${path.basename(project!)} (not installed): ${missingStarred.join(", ")} (omg plugin add <name>)`] : []),
            ...(disabledStarred.length ? [`Starred in ${path.basename(project!)} (disabled): ${disabledStarred.join(", ")} (omg plugin enable <name>)`] : []),
          ];
          const offered = (available ?? []).map((plugin) => {
            const needs = [
              ...Object.keys(plugin.keyNotes),
              ...(plugin.endpointsSpec ? ["endpoint"] : []),
              ...plugin.programs.map((program) => `${program.name}${program.found ? "" : " (not found)"}`),
            ];
            return `  ${plugin.name}  ${wordsIn(plugin.description)}${needs.length ? `  needs ${needs.join(", ")}` : ""}`;
          });
          const offer = offered.length ? ["", "Come with OhMyGame (omg plugin add <name>):", ...offered] : [];
          if (!plugins.length)
            return {
              text: [input.all ? "No plugins installed." : "No plugins installed. omg plugin list --all lists the ones that come with OhMyGame; omg plugin add <name | folder | owner/repo> installs one.", ...(starredNotes.length ? ["", ...starredNotes] : []), ...offer].join("\n"),
              data: { plugins, ...extra },
            };
          const unsetOf = (plugin: { missingKeys: string[] }) => plugin.missingKeys;
          const lines = installedRows.map((plugin) => {
            const unset = unsetOf(plugin);
            const allOptionalKeys = Boolean(plugin.optionalKeys?.length && plugin.optionalKeys.length === Object.keys(plugin.keys).length);
            const needsNote = unset.length
              ? `  needs ${unset.join(", ")}${plugin.endpointsSpec && allOptionalKeys ? " or endpoint" : ""}`
              : !plugin.configured && plugin.endpointsSpec
                ? `  needs endpoint (omg plugin endpoint set ${plugin.name} <id> --url ...)`
                : "";
            return [
              `${plugin.name} ${plugin.version}${plugin.disabled ? "  (disabled)" : ""}${plugin.starred ? "  ★" : ""}  ${plugin.entries.length} entr${plugin.entries.length === 1 ? "y" : "ies"}${plugin.templates.length ? `, ${plugin.templates.length} template${plugin.templates.length === 1 ? "" : "s"}` : ""}${plugin.skills.length ? `, ${plugin.skills.length} Skill${plugin.skills.length === 1 ? "" : "s"}` : ""}${plugin.pages?.length ? `, ${plugin.pages.length} page${plugin.pages.length === 1 ? "" : "s"}` : ""}${needsNote}`,
              ...(plugin.description ? [`  ${wordsIn(plugin.description)}`] : []),
              ...(plugin.dev ? [`  linked from ${plugin.source} (omg plugin dev)`] : []),
              ...(plugin.update ? [`  ${plugin.update} ${updateFromShippedSet.has(plugin.name) ? "comes with this OhMyGame" : plugin.source.startsWith("market:") || isOfficialSource(plugin.name, plugin.source) ? "is in the plugin index" : `is on GitHub (${plugin.source})`}: omg plugin update ${plugin.name}`] : []),
              ...plugin.problems.map((problem) => `  problem: ${problem}`),
            ].join("\n");
          });
          const ready = builtIns.map((plugin) => {
            const unset = unsetOf(plugin);
            if (!unset.length) {
              if (!plugin.configured && plugin.endpointsSpec) {
                return `  ${plugin.name} ${plugin.version}  needs endpoint (omg plugin endpoint set ${plugin.name} <id> --url ...)`;
              }
              return `  ${plugin.name} ${plugin.version}`;
            }
            const viaProvider = unset.every((key) => Boolean(sharedProvider(plugin.name, key)));
            const someProvider = viaProvider || unset.some((key) => Boolean(sharedProvider(plugin.name, key)));
            const hint = viaProvider ? "omg provider key" : someProvider ? `omg provider key / omg plugin config ${plugin.name}` : `omg plugin config ${plugin.name}`;
            return `  ${plugin.name} ${plugin.version}  needs ${unset.join(", ")} (${hint})`;
          });
          return { text: [...lines, ...(starredNotes.length ? ["", ...starredNotes] : []), ...(ready.length ? [...(lines.length ? [""] : []), "Part of OhMyGame:", ...ready] : []), ...offer].join("\n"), data: { plugins, ...extra } };
        },
      }),
      defineEntry({
        name: "plugin_market",
        command: ["plugin", "market"],
        summary: "List the plugins in the plugin index (plugins.url): checked, signed releases from GitHub, newest version of each",
        description:
          "Off until OhMyGame's plugin index runs (plugins.url). The last index read is cached for plugins.refresh minutes (default 5), and when it can't be reached, saying so; --refresh reads it again. Install one with omg plugin add <owner/name>; it downloads from the index's mirror or GitHub (plugins.download) and installs only if it is the archive the index signed.",
        risk: "read",
        scope: "global",
        input: Type.Object({ refresh: Type.Optional(Type.Boolean({ description: "Read the index again now" })) }),
        run: async (input) => {
          const state = await readState();
          const url = indexUrl(config.get("plugins.url").value);
          if (!url) {
            await refreshGitHubUpdates(state, input.refresh === true);
            return { text: "The plugin index is off: OhMyGame's index doesn't run yet (plugins.url). The plugins that come with OhMyGame: omg plugin list --all.", data: { off: true, plugins: [], featured: [] } };
          }
          const [{ index, saved, problem }] = await Promise.all([
            readIndex(home, url, release, input.refresh === true, refreshIntervalMs(config.get("plugins.refresh").value)),
            refreshGitHubUpdates(state, input.refresh === true),
          ]);
          const installed = new Map(
            Object.entries(state.plugins).flatMap(([name, each]) => {
              if (each.source.startsWith("market:")) return [[each.source.slice("market:".length).toLowerCase(), { name, version: each.version }] as const];
              if (each.source === name) return [[`ohmygame/${name}`.toLowerCase(), { name, version: each.version }] as const];
              return [];
            }),
          );
          const hydrated = await hydrateIndexIcons(home, index);
          const plugins = hydrated.plugins.map(({ release: _release, github: _github, iconFrom: _iconFrom, iconCache: _iconCache, secrets, uses, ...plugin }) => {
            const mine = installed.get(plugin.id.toLowerCase());
            return {
              ...plugin,
              uses: usesOf({ uses }),
              keyNotes: Object.fromEntries(Object.entries(secrets ?? {}).map(([key, { about }]) => [key, about])),
              keyTitles: Object.fromEntries(Object.entries(secrets ?? {}).flatMap(([key, { title }]) => (title ? [[key, title]] : []))),
              keyHosts: Object.fromEntries(Object.entries(secrets ?? {}).map(([key, { hosts }]) => [key, hosts])),
              ...(mine ? { installed: mine.version } : {}),
            };
          });
          const lines = plugins.map((plugin) => `${plugin.id} ${plugin.version}${plugin.installed ? ` (installed ${plugin.installed})` : ""}  ${wordsIn(plugin.description)}`);
          const note = saved ? [`The plugin index can't be reached (${problem}); this is the one read before.`] : [];
          return {
            text: [...note, ...(lines.length ? lines : ["The plugin index lists no plugins yet."]), ...(lines.length ? ["", "omg plugin add <owner/name> installs one."] : [])].join("\n"),
            data: { plugins, featured: index.featured, ...(saved ? { saved: true } : {}) },
          };
        },
      }),
      defineEntry({
        name: "plugin_ui",
        command: ["plugin", "ui"],
        agents: false,
        summary: "The HTML of one of a plugin's pages, for the web UI to show",
        description: "Its first page when --page is left out. The web UI shows a page in a sandboxed frame that can call the plugin's own entries and those its manifest uses, as host.call can.",
        risk: "read",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({ plugin: Type.String({ minLength: 1 }), page: Type.Optional(Type.String({ minLength: 1, description: "The page's id" })) }),
        run: async (input, context) => {
          await busy;
          const current = await resolvePluginRuntime(input.plugin, context.cwd, { wake: true });
          const installedRecord = installedOf(loadState().value, input.plugin);
          if (!current && installedRecord?.studio) {
            throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
          }
          if (!current && installedRecord?.disabled) {
            throw new EngineError("not_found", `${input.plugin} is disabled`, { next: `omg plugin enable ${input.plugin}` });
          }
          if (current?.incompatible) {
            throw new EngineError("conflict", `${current.incompatible}, so ${input.plugin}'s pages are off.`, { next: "omg update" });
          }
          const pages = current?.manifest.pages ?? [];
          const page = input.page === undefined ? pages[0] : pages.find((each) => each.id === input.page);
          if (!page) throw new EngineError("not_found", input.page === undefined || !pages.length ? `${input.plugin} has no pages` : `${input.plugin} has no page ${input.page}; it has ${pages.map((each) => each.id).join(", ")}`, { next: "omg plugin list" });
          const pluginRoot = await realpath(path.join(folder, input.plugin));
          const pagePath = await realpath(path.join(pluginRoot, page.file)).catch(() => undefined);
          if (!pagePath || !isWithinPath(pluginRoot, pagePath)) {
            throw new EngineError("not_found", `${input.plugin}'s ${page.id} page points outside the plugin folder`);
          }
          const html = await readFile(pagePath, "utf8");
          return {
            text: `${input.plugin}'s ${page.id} page (${page.place}), ${html.length} characters of HTML`,
            data: { html, base: pageFiles.base(input.plugin, page.file), page: page.id, place: page.place, revision: current!.revision },
          };
        },
      }),
      defineEntry({
        name: "plugin_remove",
        command: ["plugin", "remove"],
        localOnly: true,
        summary: "Uninstall a plugin with its downloads and keys (or keep them with --keep-data)",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          keepData: Type.Boolean({ default: false, description: "Keep saved keys and downloaded data for a future reinstall" }),
        }),
        run: (input) => exclusive(async () => {
          const stored = loadState();
          refuseUnreadable(stored, stateFile);
          const state = stored.value;
          const previous = installedOf(state, input.name);
          if (!previous) throw new EngineError("not_found", `No plugin ${input.name}`, { next: "omg plugin list" });
          // Verify key & endpoint stores are readable before mutating state or disk so a locked keychain cannot orphan secrets.
          let loadedOwnKeys: Stored<Record<string, Record<string, string>>> | undefined;
          let loadedEndpoints: Stored<Record<string, Record<string, StoredPluginEndpoint>>> | undefined;
          if (!input.keepData) {
            loadedOwnKeys = loadKeys(true);
            refuseUnreadable(loadedOwnKeys, `The plugin keys (in ${keys.keptIn})`);
            loadedEndpoints = loadEndpoints();
            refuseUnreadable(loadedEndpoints, store.endpointsFile);
          }
          const removing = loaded.get(input.name)?.manifest ?? (await readManifest(previous.dev ? previous.source : path.join(folder, input.name)).catch(() => undefined));
          delete state.plugins[input.name];
          if (input.keepData) {
            (state.retained ??= {})[input.name] = previous.source;
          } else {
            if (state.retained && Object.hasOwn(state.retained, input.name)) {
              delete state.retained[input.name];
              if (!Object.keys(state.retained).length) delete state.retained;
            }
            if (state.ai?.includes(input.name)) state.ai = state.ai.filter((name) => name !== input.name);
          }
          await writeState(state);
          if (!input.keepData) {
            for (const [program] of pluginPrograms(home, input.name)) setProgram(home, `${input.name}/${program}`, undefined);
            if (removing?.agents?.length) {
              invalidatePluginAgents(home);
              const remainingAgents = pluginAgents(home, inventory.snapshot());
              const savedAgents = agentPrograms(home);
              for (const agent of removing.agents) {
                if (savedAgents[agent.id] && !BUILT_IN_AGENTS.has(agent.id) && !(agent.id in remainingAgents)) setProgram(home, agent.id, undefined);
              }
            }
          }
          loaded.get(input.name)?.process?.retire();
          await unload(input.name);
          await deleteModelsCache(input.name);
          pluginLogs.delete(input.name);
          // Retried: on Windows a stopped plugin's process lets go of its files a moment later.
          await rm(path.join(folder, input.name), { recursive: true, force: true, maxRetries: 10 });
          if (!input.keepData) {
            await rm(dataOf(input.name), { recursive: true, force: true, maxRetries: 10 });
            const allEndpoints = { ...loadedEndpoints!.value };
            if (Object.hasOwn(allEndpoints, input.name)) {
              delete allEndpoints[input.name];
              await store.writeEndpoints(allEndpoints);
            }
            const all = loadedOwnKeys!.value;
            if (Object.hasOwn(all, input.name) && all[input.name]) {
              const clearedKeys = Object.keys(all[input.name]!).filter((key) => !key.startsWith("endpoint:"));
              delete all[input.name];
              writeKeys(all);
              for (const key of clearedKeys) publishSecretChanged(input.name, key, false);
            }
            if (isOfficialSource(input.name, previous.source)) {
              for (const provider of PROVIDERS) {
                if (provider.plugin?.name === input.name && !provider.pi && shared.read()[provider.id]) {
                  shared.set(provider.id, "");
                  publish("providers.changed", { provider: provider.id });
                }
              }
            }
          }
          const removedAgents = removing?.agents?.map((agent) => agent.id) ?? [];
          publish("plugin.changed", {
            name: input.name,
            removed: true,
            ...(previous.studio ? { scope: "studio" as const, studio: previous.studio } : { scope: "global" as const }),
            ...(removedAgents.length ? { agents: removedAgents } : {}),
          } satisfies PluginChangedEvent);
          return { text: input.keepData ? `Removed ${input.name} (kept its keys and data)` : `Removed ${input.name} with its downloads and keys` };
        }),
      }),
      defineEntry({
        name: "plugin_enable",
        command: ["plugin", "enable"],
        agents: false,
        localOnly: true,
        summary: "Enable or disable an installed plugin while keeping its files, data, and keys",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          enabled: Type.Boolean({ default: true, description: "Use --no-enabled to disable" }),
        }),
        run: (input, context) => exclusive(async () => {
          const stored = loadState();
          refuseUnreadable(stored, stateFile);
          const state = stored.value;
          const installed = installedOf(state, input.name);
          if (!installed) throw new EngineError("not_found", `No installed plugin ${input.name}`, { next: "omg plugin list" });
          await assertStudioAccess(installed, context.cwd, input.name);
          if (input.enabled) {
            const wasDisabled = installed.disabled;
            delete installed.disabled;
            await writeState(state);
            let result: Loaded | undefined;
            try {
              result = await load(input.name);
            } catch (cause) {
              if (wasDisabled) {
                installed.disabled = true;
                await writeState(state).catch(() => {});
              }
              throw cause;
            }
            if (!result) throw new EngineError("cancelled", "OhMyGame is stopping.");
            if (!result.fatalProblem) {
              await persistProvides(input.name, providesFromEntries(result.entries, result.scopeKey));
            }
            if (installed.dev && existsSync(installed.source)) watchDev(input.name, installed.source);
            publish("plugin.changed", {
              name: input.name,
              enabled: true,
              problems: result.problems,
              revision: result.revision,
              ...(installed.studio ? { scope: "studio" as const, studio: installed.studio } : { scope: "global" as const }),
            } satisfies PluginChangedEvent);
            return { text: `Enabled ${input.name} (${result.entries.length === 0 && result.manifest.agents?.length ? installedSummary(result.manifest, 0) : `${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"}`}).`, data: { name: input.name, enabled: true, entries: result.entries, problems: result.problems } };
          }
          const disabledAgents = loaded.get(input.name)?.manifest.agents?.map((agent) => agent.id) ?? [];
          installed.disabled = true;
          await writeState(state);
          loaded.get(input.name)?.process?.retire();
          await unload(input.name);
          publish("plugin.changed", {
            name: input.name,
            enabled: false,
            ...(installed.studio ? { scope: "studio" as const, studio: installed.studio } : { scope: "global" as const }),
            ...(disabledAgents.length ? { agents: disabledAgents } : {}),
          } satisfies PluginChangedEvent);
          return { text: `Disabled ${input.name}. Its files, data, and keys were kept.`, data: { name: input.name, enabled: false } };
        }),
      }),
      defineEntry({
        name: "plugin_star",
        command: ["plugin", "star"],
        agents: false,
        summary: "Star or unstar a plugin for this project in ohmygame.json",
        description: "Starred plugins show at the top of this project's + panel menu and @ mentions, activate their bundled Skills and agent context here, and prompt to install when the project opens on another computer.",
        risk: "write",
        scope: "project",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          starred: Type.Boolean({ default: true, description: "Use --no-starred to remove the star from this project" }),
        }),
        run: async (input, context) => {
          const root = context.cwd ? await findProject(context.cwd) : undefined;
          if (!root) throw new EngineError("not_found", "Not inside a project.", { next: "cd into a project folder" });
          if (!PLUGIN_NAME.test(input.name) || input.name.length > 40) throw new EngineError("invalid_input", `Invalid plugin name: ${input.name}`);
          if (input.starred) {
            const installed = installedOf(await readState(), input.name);
            const current = installed?.studio ? undefined : loaded.get(input.name);
            const seed = bundledPluginsSync(release).find((each) => each.manifest.name === input.name);
            const manifest = current?.manifest ?? (installed && !installed.studio ? await readManifest(path.join(folder, input.name)).catch(() => undefined) : undefined) ?? seed?.manifest;
            const provides = (current?.entries ?? []).flatMap((entry) => {
              const made = catalog.get(entry)?.descriptor.provides;
              return made ? [made] : [];
            });
            const effectiveProvides = provides.length ? provides : (seed?.provides ?? []);
            if (manifest && (!isProjectTool(manifest, effectiveProvides) || comesInstalled(manifest, seed?.provides))) {
              const isAgent = Boolean(manifest.agents?.length || manifest.categories?.includes("agent"));
              throw new EngineError(
                "invalid_input",
                isAgent
                  ? `${input.name} is a coding agent plugin available across all projects; pick it in chat or with omg chat start --agent.`
                  : `${input.name} is an AI model plugin available across all projects; choose project models with omg project models instead.`,
              );
            }
          }
          let next: string[] = [];
          await changeSettings(root, (settings) => {
            if (settings.plugins !== undefined && !Array.isArray(settings.plugins)) {
              throw new EngineError("conflict", `"plugins" in ${PROJECT_FILE} isn't one this version reads, so it was left as it is.`);
            }
            const existing = projectPluginsFrom(settings);
            next = input.starred ? (existing.includes(input.name) ? existing : [...existing, input.name]) : existing.filter((name) => name !== input.name);
            if (next.length) settings.plugins = next;
            else delete settings.plugins;
          });
          publish("project.plugins", { project: root, plugins: next });
          return {
            text: input.starred ? `Starred ${input.name} in ${path.basename(root)}.` : `Unstarred ${input.name} in ${path.basename(root)}.`,
            data: { name: input.name, starred: input.starred, plugins: next, root },
          };
        },
      }),
      defineEntry({
        name: "plugin_logs",
        command: ["plugin", "logs"],
        localOnly: true,
        summary: "Show a plugin's runtime logs (with saved keys redacted); humans and pages may also record or clear them",
        risk: "read",
        scope: "global",
        positional: ["name"],
        input: Type.Object({
          name: Type.String({ minLength: 1 }),
          clear: Type.Boolean({ default: false, description: "Clear the plugin's kept log entries (human CLI/UI only)" }),
          message: Type.Optional(Type.String({ minLength: 1, maxLength: 4000, description: "Record a runtime log entry (e.g. a page script error) into the plugin's ring buffer" })),
          level: Type.Optional(Type.Union([Type.Literal("info"), Type.Literal("error")], { description: "Severity for the recorded log entry (default error)" })),
          page: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Plugin page id that emitted the log entry" })),
          instance: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Plugin page frame instance id" })),
          entry: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "Entry name associated with the diagnostic" })),
          source: Type.Optional(Type.Union([Type.Literal("process"), Type.Literal("page"), Type.Literal("call"), Type.Literal("file"), Type.Literal("store"), Type.Literal("load")], { description: "Diagnostic origin" })),
          revision: Type.Optional(Type.Integer({ minimum: 0, description: "Plugin runtime revision that produced the diagnostic" })),
        }),
        run: async (input, context) => {
          const state = await readState();
          const installed = installedOf(state, input.name);
          if (!installed) throw new EngineError("not_found", `No installed plugin ${input.name}`, { next: "omg plugin list" });
          await assertStudioAccess(installed, context.cwd, input.name);
          if ((context.chat || context.mcpClient) && (input.clear || input.message !== undefined)) {
            throw new EngineError("unauthorized", "Only the person or a plugin page can clear or write plugin logs; agents can only read them.");
          }
          const revision = revisionOf(input.name);
          if (input.clear) {
            pluginLogs.delete(input.name);
            publish("plugin.logs", {
              plugin: input.name,
              revision,
              errorCount: 0,
              historicalErrorCount: 0,
              cleared: true,
            } satisfies PluginLogsEvent);
            return { text: `Cleared ${input.name}'s logs.`, data: { name: input.name, revision, logs: [], errorCount: 0, historicalErrorCount: 0 } };
          }
          if (input.message !== undefined) {
            const prefix = input.page ? `[page:${input.page}] ` : "";
            recordLog(input.name, input.level ?? "error", `${prefix}${input.message}`, {
              ...(input.page ? { page: input.page } : {}),
              ...(input.instance ? { instance: input.instance } : {}),
              ...(input.entry ? { entry: input.entry } : {}),
              source: input.source ?? (input.page ? "page" : "process"),
              ...(input.revision !== undefined ? { revision: input.revision } : {}),
            });
            const errorCount = errorCountOf(input.name);
            const historicalErrorCount = historicalErrorCountOf(input.name);
            return { text: `Recorded log entry for ${input.name}.`, data: { name: input.name, revision, errorCount, historicalErrorCount } };
          }
          // Refresh secrets once on read and re-redact defensively in case a shared provider key changed since capture.
          cachedSecrets = collectSecrets();
          const logs = (pluginLogs.get(input.name) ?? []).map((entry) => ({ ...entry, text: redactLog(entry.text, cachedSecrets) }));
          const errorCount = errorCountOf(input.name);
          const historicalErrorCount = historicalErrorCountOf(input.name);
          const text = logs.length
            ? logs
                .map((entry) => `[${entry.at}]${entry.revision !== undefined ? ` [r${entry.revision}]` : ""} ${entry.level}: ${entry.text}${entry.occurrences && entry.occurrences > 1 ? ` (×${entry.occurrences})` : ""}`)
                .join("\n")
            : `No logs recorded for ${input.name} since OhMyGame started.`;
          return { text, data: { name: input.name, revision, logs, errorCount, historicalErrorCount } };
        },
      }),
      defineEntry({
        name: "plugin_processes",
        command: ["plugin", "processes"],
        agents: false,
        localOnly: true,
        summary: "List running and recent background processes started by plugins",
        risk: "read",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({
          plugin: Type.Optional(Type.String({ minLength: 1, description: "Filter to one installed plugin" })),
        }),
        run: async (input, context) => {
          const state = await readState();
          if (input.plugin) {
            const installed = installedOf(state, input.plugin);
            if (!installed) throw new EngineError("not_found", `No installed plugin ${input.plugin}`, { next: "omg plugin list" });
            await assertStudioAccess(installed, context.cwd, input.plugin);
          }
          cachedSecrets = collectSecrets();
          let list = processes.listAll(input.plugin);
          if (!input.plugin) {
            const allowed: typeof list = [];
            for (const row of list) {
              const rec = installedOf(state, row.plugin);
              if (rec?.studio && !(await isStudioOwner(rec.studio, context.cwd))) continue;
              allowed.push(row);
            }
            list = allowed;
          }
          const text = list.length
            ? list
                .map((each) => {
                  const detail = each.status === "running" ? `running  pid ${each.pid ?? "?"}` : each.stopped ? "stopped" : `exited (${each.signal ?? each.exitCode ?? 0})`;
                  return `${each.plugin}  ${each.id}  ${each.program}  ${detail}${each.project ? `  ${each.project}` : ""}`;
                })
                .join("\n")
            : input.plugin
              ? `No background processes for ${input.plugin}.`
              : "No plugin background processes.";
          return { text, data: { processes: list } };
        },
      }),
      defineEntry({
        name: "plugin_process_stop",
        command: ["plugin", "process", "stop"],
        agents: false,
        localOnly: true,
        summary: "Stop a running background process started by a plugin",
        risk: "write",
        scope: "global",
        positional: ["plugin", "id"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1 }),
          id: Type.String({ minLength: 1 }),
          project: Type.Optional(Type.String({ minLength: 1, description: "Project folder, when the same id runs in multiple projects" })),
          global: Type.Optional(Type.Boolean({ description: "Stop the global-scoped process when a project process shares the same id" })),
        }),
        run: async (input, context) => {
          const state = await readState();
          const installed = installedOf(state, input.plugin);
          if (!installed) throw new EngineError("not_found", `No installed plugin ${input.plugin}`, { next: "omg plugin list" });
          await assertStudioAccess(installed, context.cwd, input.plugin);
          if (input.project && input.global) throw new EngineError("invalid_input", "Pass either --project or --global, not both.");
          const scope = input.project ? await realpath(input.project).catch(() => input.project) : undefined;
          const result = await processes.stopById(input.plugin, input.id, input.global ? { global: true } : scope ? { project: scope } : {});
          return {
            text: result.stopped ? `Stopped ${input.plugin}/${result.id}.` : `${input.plugin}/${result.id} is not running.`,
            data: { plugin: input.plugin, id: result.id, stopped: result.stopped, ...(result.project ? { project: result.project } : {}) },
          };
        },
      }),
      defineEntry({
        name: "plugin_open",
        command: ["plugin", "open"],
        agents: false,
        localOnly: true,
        summary: "Open an installed plugin's folder in the file manager",
        risk: "read",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }) }),
        run: async (input, context) => {
          const state = await readState();
          const installed = installedOf(state, input.name);
          if (!installed) throw new EngineError("not_found", `No installed plugin ${input.name}`, { next: "omg plugin list" });
          await assertStudioAccess(installed, context.cwd, input.name);
          const target = installed.dev ? installed.source : path.join(folder, input.name);
          if (!existsSync(target)) throw new EngineError("not_found", `Folder ${target} does not exist.`);
          await openFolder(target);
          return { text: `Opened ${target}.`, data: { name: input.name, folder: target } };
        },
      }),
      defineEntry({
        name: "plugin_ai",
        command: ["plugin", "ai"],
        agents: false,
        summary: "Let a plugin use your AI, or stop it; without --allow, say whether it may",
        description: "A plugin that may has your agent answer (ai_answer) and work in its panel's chats (chat_send) without asking each time; it uses your subscription or credits as a chat does. Otherwise it asks in a chat, or on its page, first.",
        risk: "write",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({ plugin: Type.String({ minLength: 1 }), allow: Type.Optional(Type.Boolean({ description: "true lets it, false stops it" })) }),
        run: async (input, context) => {
          if (input.allow !== undefined) requireLocal(context);
          const resolved = await resolvePluginRuntime(input.plugin, context.cwd, { wake: true });
          if (!resolved) throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
          return exclusive(async () => {
            const current = loaded.get(input.plugin);
            if (!current) throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
            const title = current.manifest.displayName ? wordsIn(current.manifest.displayName) : input.plugin;
            if (input.allow === undefined) {
              const allowed = allowsAi(input.plugin);
              return { text: allowed ? `${title} may use your AI.` : `${title} asks before it uses your AI.`, data: { plugin: input.plugin, allowed } };
            }
            await letUseAi(input.plugin, input.allow);
            return { text: input.allow ? `${title} may use your AI now.` : `${title} asks again before it uses your AI.`, data: { plugin: input.plugin, allowed: input.allow } };
          });
        },
      }),
      defineEntry({
        name: "plugin_program",
        command: ["plugin", "program"],
        agents: false,
        summary: "Say where a plugin's program is, when OhMyGame doesn't find it; without a program, list where each is",
        description: "Without a path, the program is looked for again where the plugin says. As `omg chat program` for agents.",
        risk: "write",
        scope: "global",
        positional: ["plugin", "program", "path"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1 }),
          program: Type.Optional(Type.String({ minLength: 1 })),
          path: Type.Optional(Type.String({ minLength: 1, description: "The program's absolute path (~ for home)" })),
        }),
        run: async (input, context) => {
          if (input.program !== undefined) requireLocal(context);
          await busy;
          const current = await resolvePluginRuntime(input.plugin, context.cwd, { wake: true });
          if (!current) throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
          await userPathRead();
          const manifest = await liveManifest(input.plugin, current.manifest);
          const where = (name: string) => programAt(input.plugin, name, manifest.programs[name]!);
          const set = (name: string) => pluginProgram(home, input.plugin, name);
          if (input.program === undefined) {
            const programs = Object.entries(manifest.programs).map(([name, spec]) => ({ name, about: spec.about, found: where(name) ?? null, set: set(name) ?? null }));
            const text = programs.map((each) => `${each.name}  ${each.found ?? "not found"}${each.set ? " (set by you)" : ""}`).join("\n");
            return { text: text || `${input.plugin} starts no programs.`, data: { programs } };
          }
          if (!Object.hasOwn(manifest.programs, input.program)) throw new EngineError("invalid_input", `${input.plugin} starts no program ${input.program}; it has ${Object.keys(manifest.programs).join(", ") || "none"}`);
          const typed = setProgram(home, `${input.plugin}/${input.program}`, input.path);
          const found = where(input.program);
          return { text: typed ? `${input.plugin} runs ${input.program} at ${typed}.` : `${input.program} is looked for again: ${found ?? "not found"}.`, data: { program: input.program, found: found ?? null, set: typed ?? null } };
        },
      }),
      defineEntry({
        name: "plugin_config",
        command: ["plugin", "config"],
        summary: "Set or clear a plugin's key, or list which are set",
        description: "Keys are kept like the sign-in (the system keychain, else a file only you can read) and never printed. Only the engine uses them, in requests to the plugin's own hosts.",
        risk: "secret",
        scope: "global",
        positional: ["plugin", "key", "value"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1 }),
          key: Type.Optional(Type.String({ minLength: 1 })),
          value: Type.Optional(Type.String({ description: "The key's value; an empty one clears it" })),
        }),
        run: async (input, context) => {
          if (input.value !== undefined) requireLocal(context);
          await busy;
          const runConfig = async () => {
            let current = loaded.get(input.plugin);
            const state = await readState();
            const installedState = installedOf(state, input.plugin);
            if (installedState?.studio) {
              await assertStudioAccess(installedState, context.cwd, input.plugin);
              if (!current && !installedState.disabled) current = await ensureStudioLoaded(input.plugin);
            }
            if (context.officialSeedOnly && installedState && !isOfficialSource(input.plugin, installedState.source)) {
              return { text: "", data: { set: false, skipped: true } };
            }
            const shipped = !current && !installedState
              ? bundledPluginsSync(release).find((each) => each.manifest.name === input.plugin && comesInstalled(each.manifest, each.provides))
              : undefined;
            if (!current && !installedState && !shipped) throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
            const manifest = current
              ? await liveManifest(input.plugin, current.manifest)
              : installedState
                ? await readManifest(installedState.dev ? installedState.source : path.join(folder, input.plugin))
                : shipped!.manifest;
            const effectiveSource = installedState?.source ?? (shipped ? input.plugin : undefined);
            const mine = effectivePluginKeys(input.plugin, manifest, effectiveSource);
            const listed = () => Object.entries(manifest.secrets).map(([key, { about }]) => `${key}  ${mine[key] ? "set" : "not set"}  ${wordsIn(about)}`);
            if (input.key === undefined)
              return { text: listed().join("\n") || `${input.plugin} keeps no keys`, data: { keys: Object.fromEntries(Object.keys(manifest.secrets).map((key) => [key, Boolean(mine[key])])) } };
            if (!Object.hasOwn(manifest.secrets, input.key))
              throw new EngineError("invalid_input", `${input.plugin} has no key ${input.key}; it has ${Object.keys(manifest.secrets).join(", ") || "none"}`);
            if (input.value === undefined) return { text: `${input.key} is ${Object.hasOwn(mine, input.key) && mine[input.key] ? "set" : "not set"}`, data: { set: Boolean(Object.hasOwn(mine, input.key) && mine[input.key]) } };
            const value = input.value;
            // Auto-install a bundled model-service plugin directly from the shipped seed on its first saved key (never cwd).
            let installedBundled = false;
            if (value && !current && !installedState && shipped) {
              runnable(shipped.manifest);
              const outcome = await install(
                { root: shipped.folder, manifest: shipped.manifest, source: shipped.manifest.name },
                { rollbackOnProblem: true },
              );
              if (shipped.manifest.entries && !outcome.data.entries.length && outcome.data.problems.length) {
                throw new EngineError("failed", `Couldn't start ${input.plugin}: ${outcome.data.problems.join("; ")}`);
              }
              installedBundled = true;
              current = loaded.get(input.plugin);
            }
            const finalSource = installedOf(await readState(), input.plugin)?.source ?? effectiveSource;
            const secretHosts = manifest.secrets[input.key]?.hosts;
            // A provider's key is shared only with its official plugin and engine-approved hosts.
            const provider = officialSharedProvider(input.plugin, input.key, finalSource, secretHosts, approvedSharedHosts(input.plugin, input.key));
            if (provider) {
              shared.set(provider.id, value);
              publish("providers.changed", { provider: provider.id });
              return { text: `${value ? "Set" : "Cleared"} ${input.plugin} ${input.key}, ${provider.title}'s key for every use (kept in ${shared.keptIn})`, data: { set: Boolean(value), keptIn: shared.keptIn, provider: provider.id, ...(installedBundled ? { installed: input.plugin } : {}) } };
            }
            if (context.officialSeedOnly) {
              return { text: "", data: { set: false, skipped: true } };
            }
            const all = ownKeys();
            const own = all[input.plugin] ?? {};
            const prevValue = own[input.key] ?? "";
            if (value) own[input.key] = value;
            else delete own[input.key];
            all[input.plugin] = own;
            writeKeys(all);
            if (value !== prevValue) {
              publishSecretChanged(input.plugin, input.key, Boolean(value));
              await onConfigMutation(input.plugin, { resetModels: Boolean(prevValue), notifyProviders: true });
            } else if (installedBundled) {
              publish("providers.changed", { provider: input.plugin });
            }
            return { text: `${value ? "Set" : "Cleared"} ${input.plugin} ${input.key} (kept in ${keys.keptIn})`, data: { set: Boolean(value), keptIn: keys.keptIn, ...(installedBundled ? { installed: input.plugin } : {}) } };
          };
          return input.value !== undefined ? exclusive(runConfig) : runConfig();
        },
      }),
      defineEntry({
        name: "plugin_endpoint_list",
        command: ["plugin", "endpoint", "list"],
        summary: "List user-configured endpoints for a plugin",
        description: "Shows the saved server URLs and whether each has an engine-held secret (never prints secret values).",
        risk: "read",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1, description: "Plugin name declaring endpoints" }),
        }),
        run: async (input, context) => {
          await busy;
          await requireEndpointsManifest(input.plugin, context.cwd);
          const endpoints = endpointRowsFor(input.plugin);
          const lines = endpoints.map((ep) => `${ep.id}${ep.label ? ` (${ep.label})` : ""}  ${ep.url}  ${ep.hasSecret ? "secret set" : "no secret"}`);
          return {
            text: lines.join("\n") || `${input.plugin} has no configured endpoints`,
            data: { plugin: input.plugin, endpoints },
          };
        },
      }),
      defineEntry({
        name: "plugin_endpoint_set",
        command: ["plugin", "endpoint", "set"],
        agents: false,
        localOnly: true,
        summary: "Add or update a user-configured endpoint for a plugin",
        description:
          "Binds an endpoint id to an http:// or https:// base URL. Optional secrets are kept in the engine's secret store (never readable by the plugin), require https:// or localhost, and are automatically cleared when changing to a different origin.",
        risk: "write",
        scope: "global",
        positional: ["plugin", "id"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1, description: "Plugin name declaring endpoints" }),
          id: Type.String({ minLength: 1, description: "Endpoint slug (lowercase letters, digits, hyphens)" }),
          url: Type.String({ minLength: 1, description: "Endpoint base URL (https://... or http://...)" }),
          label: Type.Optional(Type.String({ maxLength: 60, description: "Optional display label" })),
          secret: Type.Optional(Type.String({ description: "Optional credential injected only into headers for this exact https:// or localhost origin" })),
          clearSecret: Type.Optional(Type.Boolean({ description: "Clear any saved secret on this endpoint" })),
          create: Type.Optional(Type.Boolean({ description: "Fail with conflict if this endpoint id already exists" })),
        }),
        run: async (input, context) => {
          if (!ENDPOINT_ID.test(input.id)) {
            throw new EngineError("invalid_input", `Endpoint id "${input.id}" must be lowercase letters, digits, and hyphens (up to 40 characters).`);
          }
          const { shipped } = await requireEndpointsManifest(input.plugin, context.cwd);
          return exclusive(async () => {
            const cleanedUrl = cleanBaseUrl(input.url);
            const parsedUrl = new URL(cleanedUrl);
            const secureTransport = parsedUrl.protocol === "https:" || isLoopbackHostname(parsedUrl.hostname);
            const nextSecret = input.secret?.trim();
            if (nextSecret && !secureTransport) {
              throw new EngineError("invalid_input", `Endpoint secrets require https:// or localhost (use HTTPS or an SSH tunnel instead of ${parsedUrl.origin}).`);
            }
            const loadedEndpoints = loadEndpoints();
            refuseUnreadable(loadedEndpoints, store.endpointsFile);
            const loadedKeys = loadKeys(true);
            refuseUnreadable(loadedKeys, `The plugin keys (in ${keys.keptIn})`);
            const allEndpoints = { ...loadedEndpoints.value };
            const pluginEndpoints = { ...allEndpoints[input.plugin] };
            const prev = pluginEndpoints[input.id];
            if (input.create && prev) {
              throw new EngineError("conflict", `${input.plugin} already has an endpoint "${input.id}".`, {
                next: `omg plugin endpoint list ${input.plugin}`,
              });
            }
            if (!prev && Object.keys(pluginEndpoints).length >= MAX_PLUGIN_ENDPOINTS) {
              throw new EngineError("invalid_input", `${input.plugin} already has ${MAX_PLUGIN_ENDPOINTS} endpoints; remove one first.`);
            }
            let installedBundled = false;
            if (shipped) {
              runnable(shipped.manifest);
              const outcome = await install(
                { root: shipped.folder, manifest: shipped.manifest, source: shipped.manifest.name },
                { rollbackOnProblem: true },
              );
              if (shipped.manifest.entries && !outcome.data.entries.length && outcome.data.problems.length) {
                throw new EngineError("failed", `Couldn't start ${input.plugin}: ${outcome.data.problems.join("; ")}`);
              }
              installedBundled = true;
            }
            const label = input.label?.trim();
            const prevOrigin = prev ? endpointOriginOf(prev.url) : undefined;
            const nextOrigin = parsedUrl.origin;
            const originChanged = Boolean(prev && !sameOrigin(prev.url, cleanedUrl));
            const prefix = endpointSecretPrefix(input.id);
            const prevSecretKey = prevOrigin ? endpointSecretKey(input.id, prevOrigin) : undefined;
            const nextSecretKey = endpointSecretKey(input.id, nextOrigin);
            const prevKeysSnapshot = structuredClone(loadedKeys.value);
            const prevOwn = { ...loadedKeys.value[input.plugin] };
            const matchingSecretKeys = Object.keys(prevOwn).filter((key) => key.startsWith(prefix));
            const hadSecret = Boolean(prevSecretKey && prevOwn[prevSecretKey]);
            const shouldClearSecret = Boolean(input.clearSecret) || (originChanged && !nextSecret) || (!secureTransport && hadSecret);
            const nextHasSecret = Boolean(nextSecret || (!shouldClearSecret && hadSecret));

            pluginEndpoints[input.id] = { url: cleanedUrl, ...(label ? { label } : {}) };
            allEndpoints[input.plugin] = pluginEndpoints;

            // Credentials are origin-bound (`endpoint:<id>:<origin>`), so an old origin's key can never match a new
            // origin. Still mutate keys before writing `endpoints.json` so concurrent requests never see a missing
            // new secret or an un-cleared old secret, and prune stale prior-origin keys once the URL switch commits.
            const stagedKeys = structuredClone(loadedKeys.value);
            const stagedOwn = { ...stagedKeys[input.plugin] };
            let wroteStagedKeys = false;
            if (nextSecret) {
              stagedOwn[nextSecretKey] = nextSecret;
              stagedKeys[input.plugin] = stagedOwn;
              writeKeys(stagedKeys);
              wroteStagedKeys = true;
            } else if (shouldClearSecret && matchingSecretKeys.length) {
              for (const key of matchingSecretKeys) delete stagedOwn[key];
              if (Object.keys(stagedOwn).length) stagedKeys[input.plugin] = stagedOwn;
              else delete stagedKeys[input.plugin];
              writeKeys(stagedKeys);
              wroteStagedKeys = true;
            }
            try {
              await store.writeEndpoints(allEndpoints);
            } catch (cause) {
              if (wroteStagedKeys) {
                try {
                  writeKeys(prevKeysSnapshot);
                } catch {}
              }
              throw cause;
            }
            if (nextSecret) {
              const staleKeys = matchingSecretKeys.filter((key) => key !== nextSecretKey);
              if (staleKeys.length) {
                const cleanupKeys = structuredClone(stagedKeys);
                const cleanupOwn = { ...cleanupKeys[input.plugin] };
                for (const key of staleKeys) delete cleanupOwn[key];
                cleanupKeys[input.plugin] = cleanupOwn;
                try {
                  writeKeys(cleanupKeys);
                } catch {}
              }
            }
            await onConfigMutation(input.plugin, { resetModels: true, notifyProviders: true });
            return {
              text: `${prev ? "Updated" : "Added"} ${input.plugin} endpoint ${input.id} (${cleanedUrl}${nextHasSecret ? ", secret set" : ""}${shouldClearSecret && hadSecret && !nextSecret ? ", cleared prior secret" : ""})`,
              data: {
                plugin: input.plugin,
                endpoint: { id: input.id, ...(label ? { label } : {}), url: cleanedUrl, hasSecret: nextHasSecret },
                clearedSecret: Boolean(shouldClearSecret && hadSecret && !nextSecret),
                ...(installedBundled ? { installed: input.plugin } : {}),
              },
            };
          });
        },
      }),
      defineEntry({
        name: "plugin_endpoint_remove",
        command: ["plugin", "endpoint", "remove"],
        agents: false,
        localOnly: true,
        summary: "Remove a user-configured endpoint and its saved secret from a plugin",
        risk: "write",
        scope: "global",
        positional: ["plugin", "id"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1, description: "Plugin name" }),
          id: Type.String({ minLength: 1, description: "Endpoint slug to remove" }),
        }),
        run: async (input, context) => {
          const installed = installedOf(await readState(), input.plugin);
          if (installed?.studio) await assertStudioAccess(installed, context.cwd, input.plugin);
          return exclusive(async () => {
            const loadedEndpoints = loadEndpoints();
            refuseUnreadable(loadedEndpoints, store.endpointsFile);
            const loadedKeys = loadKeys(true);
            refuseUnreadable(loadedKeys, `The plugin keys (in ${keys.keptIn})`);
            const allEndpoints = { ...loadedEndpoints.value };
            const pluginEndpoints = { ...allEndpoints[input.plugin] };
            if (!Object.hasOwn(pluginEndpoints, input.id)) {
              throw new EngineError("not_found", `${input.plugin} has no endpoint ${input.id}`, { next: `omg plugin endpoint list ${input.plugin}` });
            }
            const prevSnapshot = structuredClone(loadedEndpoints.value);
            delete pluginEndpoints[input.id];
            if (Object.keys(pluginEndpoints).length) allEndpoints[input.plugin] = pluginEndpoints;
            else delete allEndpoints[input.plugin];
            await store.writeEndpoints(allEndpoints);
            const prefix = endpointSecretPrefix(input.id);
            const matchingSecretKeys = Object.keys(loadedKeys.value[input.plugin] ?? {}).filter((key) => key.startsWith(prefix));
            try {
              if (matchingSecretKeys.length) {
                const nextAllKeys = { ...loadedKeys.value };
                const nextOwn = { ...nextAllKeys[input.plugin] };
                for (const key of matchingSecretKeys) delete nextOwn[key];
                if (Object.keys(nextOwn).length) nextAllKeys[input.plugin] = nextOwn;
                else delete nextAllKeys[input.plugin];
                writeKeys(nextAllKeys);
              }
            } catch (cause) {
              await store.writeEndpoints(prevSnapshot).catch(() => {});
              throw cause;
            }
            await onConfigMutation(input.plugin, { resetModels: true, notifyProviders: true });
            return {
              text: `Removed ${input.plugin} endpoint ${input.id}`,
              data: { plugin: input.plugin, id: input.id, removed: true },
            };
          });
        },
      }),
      defineEntry({
        name: "plugin_refresh_models",
        command: ["plugin", "refresh-models"],
        summary: "Refresh the dynamic models offered by a media-provider plugin",
        description: "Runs each generator entry's declared modelSource read-only entry, validates and compiles the discovered model schemas into the catalog, and caches them for zero-spawn startup.",
        risk: "write",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({
          plugin: Type.String({ minLength: 1, description: "Installed plugin name declaring dynamic modelSource generators" }),
        }),
        run: async (input, context) => {
          await busy;
          const name = input.plugin;
          const current = await resolvePluginRuntime(name, context.cwd, { wake: true });
          if (!current) {
            const installed = installedOf(await readState(), name);
            if (installed?.studio) throw new EngineError("not_found", `No loaded plugin ${name}`, { next: "omg plugin list" });
            if (installed?.disabled) throw new EngineError("invalid_input", `${name} is disabled; enable it first (omg plugin enable ${name}).`, { next: `omg plugin enable ${name}` });
            throw new EngineError("not_found", `No loaded plugin ${name}`, { next: "omg plugin list" });
          }
          if (current.incompatible) throw new EngineError("conflict", current.incompatible, { next: "omg update" });
          const baseSpecs = current.baseSpecs ?? [];
          const dynamicSpecs = baseSpecs.filter((spec) => spec.provides && spec.modelSource);
          if (!dynamicSpecs.length) {
            throw new EngineError("invalid_input", `${name} does not declare dynamic model sources.`);
          }

          const existingFlight = refreshingModels.get(name);
          if (existingFlight) return awaitRefreshFlight(existingFlight, context.signal);
          if (context.signal.aborted) throw new EngineError("cancelled", "Cancelled");

          const controller = new AbortController();
          const expected = current;
          const expectedVersion = expected.manifest.version;
          const expectedEpoch = modelEpoch.get(name) ?? 0;
          const expectedCacheKey = computeModelCacheKey(name, expected.manifest, expected.modelCacheSource, expected.modelCacheBaseKey, baseSpecs);

          const promise = (async (): Promise<RefreshModelsResult> => {
            const byName = new Map(baseSpecs.map((spec) => [spec.name, spec]));
            const beforeEntries = expected.entries
              .map((entryName) => catalog.getForScope(entryName, expected.scopeKey))
              .filter((entry): entry is Entry => Boolean(entry));
            const beforeModels = new Set(descriptorModelIds(beforeEntries));
            const overlays: Record<string, DynamicModelOverlay> = {};
            const compiledSpecs = new Map<string, EntrySpec>();
            const fetchedByCall = new Map<string, { models: unknown }>();
            let truncated = false;
            const refreshedAt = new Date().toISOString();

            activeModelSources.add(name);
            try {
              for (const spec of dynamicSpecs) {
                const sourceName = spec.modelSource!;
                const sourceEntryName = `${entryPrefix(name)}_${sourceName}`;
                const sourceSpec = byName.get(sourceName);
                const sourceEntry = expected.entries.includes(sourceEntryName) ? catalog.getForScope(sourceEntryName, expected.scopeKey) : undefined;
                if (
                  !sourceSpec ||
                  !sourceEntry ||
                  sourceEntry.descriptor.risk !== "read" ||
                  sourceEntry.descriptor.scope !== "global" ||
                  sourceEntry.descriptor.provides
                ) {
                  throw new EngineError("failed", `${name}: modelSource entry ${sourceName} is not a loaded global read-only entry of this plugin.`);
                }
                const sourceInput = Default(sourceEntry.schema, modelSourceInput(sourceSpec, spec.provides!));
                catalog.validate(sourceEntry, sourceInput);
                const callKey = `${sourceName}:${JSON.stringify(sourceInput)}`;
                let rawModels: unknown;
                if (fetchedByCall.has(callKey)) {
                  rawModels = fetchedByCall.get(callKey)!.models;
                } else {
                  context.progress(`Refreshing ${name} ${spec.provides} models`);
                  const result = await sourceEntry.run(sourceInput, {
                    home,
                    signal: controller.signal,
                    progress: context.progress,
                  });
                  const data = result.data as { models?: unknown } | undefined;
                  rawModels = data?.models;
                  fetchedByCall.set(callKey, { models: rawModels });
                }
                const parsed = parseDynamicModels(rawModels, spec.input);
                if ("error" in parsed) {
                  throw new EngineError("failed", `${name} ${spec.name}: ${parsed.error}`);
                }
                if (parsed.truncated) truncated = true;
                const overlay: DynamicModelOverlay = { refreshedAt, models: parsed.models };
                const compiled = applyDynamicModels(spec, overlay);
                if ("error" in compiled) {
                  throw new EngineError("failed", `${name}: ${compiled.error}`);
                }
                overlays[spec.name] = overlay;
                compiledSpecs.set(spec.name, compiled.spec);
              }
            } finally {
              activeModelSources.delete(name);
            }

            return exclusive(async () => {
              if (closing) throw new EngineError("cancelled", "OhMyGame is stopping.");
              const live = loaded.get(name);
              const liveCacheKey = live ? computeModelCacheKey(name, live.manifest, live.modelCacheSource, live.modelCacheBaseKey, baseSpecs) : undefined;
              if (
                !live ||
                live !== expected ||
                !live.process ||
                live.manifest.version !== expectedVersion ||
                (modelEpoch.get(name) ?? 0) !== expectedEpoch ||
                liveCacheKey !== expectedCacheKey
              ) {
                throw new EngineError("conflict", `${name} changed while refreshing models; try again.`);
              }
              const nextSpecs = baseSpecs.map((spec) => compiledSpecs.get(spec.name) ?? spec);
              const made = buildLoadedEntries(name, live.manifest, live.process, nextSpecs, Boolean(live.usedSpecCache));
              if (made.problems.length) {
                throw new EngineError("failed", `${name} dynamic model update failed validation: ${made.problems.join("; ")}`);
              }
              const group = `plugin:${name}`;
              const prepared = live.scopeKey
                ? catalog.prepareScopedGroupReplacement(live.scopeKey, group, made.entries)
                : catalog.prepareGroupReplacement(group, made.entries);
              if (prepared.problems.length) {
                throw new EngineError("failed", `${name} dynamic model update failed catalog check: ${prepared.problems.join("; ")}`);
              }
              if (live.scopeKey) catalog.commitScopedGroupReplacement(live.scopeKey, prepared);
              else catalog.commitGroupReplacement(prepared);
              live.entries = prepared.entries.map((entry) => entry.descriptor.name);
              if (liveCacheKey) {
                await setModelsCache(name, { version: expectedVersion, sha256: liveCacheKey, entries: overlays });
              }
              await persistProvides(name, providesFromEntries(live.entries, live.scopeKey));
              if (!live.scopeKey) publish("providers.changed", { provider: name });

              const afterModels = descriptorModelIds(prepared.entries);
              const afterSet = new Set(afterModels);
              const added = afterModels.filter((id) => !beforeModels.has(id));
              const removed = [...beforeModels].filter((id) => !afterSet.has(id));
              const title = live.manifest.displayName ? wordsIn(live.manifest.displayName) : name;
              const summary =
                added.length && removed.length
                  ? `Updated ${title}: added ${added.length}, removed ${removed.length} model${removed.length === 1 ? "" : "s"}.`
                  : added.length
                    ? `Found ${added.length} new model${added.length === 1 ? "" : "s"} for ${title}.`
                    : removed.length
                      ? `Removed ${removed.length} unavailable model${removed.length === 1 ? "" : "s"} from ${title}.`
                      : `${title} models are up to date (${afterModels.length}).`;
              return {
                text: summary,
                data: { plugin: name, added, removed, total: afterModels.length, models: afterModels, truncated },
              };
            });
          })();

          const flight: RefreshFlight = { promise, controller, waiters: 0 };
          refreshingModels.set(name, flight);
          void promise
            .finally(() => {
              if (refreshingModels.get(name) === flight) refreshingModels.delete(name);
            })
            .catch(() => {});
          return awaitRefreshFlight(flight, context.signal);
        },
      }),
    );

    // omg doctor: each plugin's programs, found or not, and plugins that didn't load.
    check(async () => {
      await busy;
      const state = await readState();
      const names = Object.keys(state.plugins).filter((name) => !state.plugins[name]?.studio).sort();
      if (!names.length) return [{ name: "Plugins", status: "ok", detail: "none installed", code: "plugins.none" }];
      await refreshUserPath();
      return names.map((name): Check => {
        const installed = state.plugins[name]!;
        const version = installed.version;
        if (installed.disabled) return { name: `Plugin ${name}`, status: "ok", detail: `${version} (disabled)`, code: "plugin.ok", values: { version } };
        const current = loaded.get(name);
        if (!current || current.problems.length) {
          const problems = (current?.problems ?? ["not loaded"]).join("; ");
          return { name: `Plugin ${name}`, status: "fail", detail: `${version} didn't load: ${problems}`, fix: "Remove it and add it again.", commands: [{ command: `omg plugin remove ${name}` }], code: "plugin.broken", values: { version, problems } };
        }
        // A program the plugin downloads into its own folder is its business until then.
        const programs = Object.entries(current.manifest.programs)
          .filter(([, spec]) => !spec.find.every((place) => place.startsWith(DATA)))
          .map(([program, spec]) => ({ program, spec, found: programAt(name, program, spec) }));
        const missing = programs.filter((each) => !each.found);
        // The fix is the plugin's own words for each program, so a page shows it as written.
        if (missing.length)
          return { name: `Plugin ${name}`, status: "warn", detail: `${version}; ${missing.map((each) => `${each.program} isn't on this computer`).join(", ")}, so the entries that start it fail`, fix: missing.map((each) => `${each.program}: ${wordsIn(each.spec.about)}`).join("; "), code: "plugin.missing", values: { version, programs: missing.map((each) => each.program).join(", ") } };
        if (!programs.length) return { name: `Plugin ${name}`, status: "ok", detail: version, code: "plugin.ok", values: { version } };
        return { name: `Plugin ${name}`, status: "ok", detail: `${version}; ${programs.map((each) => `${each.program} at ${each.found}`).join(", ")}`, code: "plugin.programs", values: { version, programs: programs.map((each) => `${each.program} ${each.found}`).join(", ") } };
      });
    });

    loading(
      exclusive(async () => {
        if (closing) return;
        await syncBundled();
        if (closing) return;
        const state = await readState();
        if (closing) return;
        // Studio-only dev plugins stay dormant until their Plugin Studio or preview is opened.
        const enabled = Object.entries(state.plugins).filter(([, installed]) => !installed.disabled && !installed.studio);
        const activeNonDev = new Set(enabled.filter(([, installed]) => !installed.dev).map(([name]) => name));
        await store.mutateSpecCache(
          (plugins) => {
            let changed = false;
            for (const key of Object.keys(plugins)) {
              if (!activeNonDev.has(key)) {
                delete plugins[key];
                changed = true;
              }
            }
            return changed;
          },
          () => closing,
        );
        const activeAll = new Set(Object.keys(state.plugins));
        await store.mutateModelsCache(
          (plugins) => {
            let changed = false;
            for (const key of Object.keys(plugins)) {
              if (!activeAll.has(key)) {
                delete plugins[key];
                changed = true;
              }
            }
            return changed;
          },
          () => closing,
        );
        for (const [name, installed] of enabled)
          if (installed.dev && existsSync(installed.source)) watchDev(name, installed.source);
        const toLoad = enabled.filter(([name]) => !loaded.has(name));
        const specSnapshot = store.readSpecCache().value;
        const modelsSnapshot = store.readModelsCache().value;
        const specBatch = new Map<string, CachedPluginSpecs | null>();
        // Preserve deterministic plugin registration order regardless of async discovery completion timing.
        const catalogSlots: ({ group: string; entries: Entry[]; strict?: boolean } | undefined)[] = Array(toLoad.length);
        let nextIndex = 0;
        const worker = async () => {
          while (!closing) {
            const currentIndex = nextIndex++;
            const pair = toLoad[currentIndex];
            if (!pair) break;
            const [name] = pair;
            const slotBatch: { group: string; entries: Entry[]; strict?: boolean }[] = [];
            await load(name, {
              useCache: true,
              oneShotDiscovery: true,
              specSnapshot,
              modelsSnapshot,
              specBatch,
              pendingCatalog: slotBatch,
            }).catch((cause: unknown) => {
              if (!closing) log(`plugin ${name}: ${cause instanceof Error ? cause.message : String(cause)}`);
            });
            if (slotBatch.length) catalogSlots[currentIndex] = slotBatch[slotBatch.length - 1];
          }
        };
        await Promise.all(Array.from({ length: Math.min(STARTUP_CONCURRENCY, toLoad.length) }, () => worker()));
        const pendingCatalog = catalogSlots.filter((slot): slot is { group: string; entries: Entry[]; strict?: boolean } => slot !== undefined);
        if (!closing && pendingCatalog.length) {
          const catalogProblems = catalog.replaceGroups(pendingCatalog);
          for (const batch of pendingCatalog) {
            const name = batch.group.slice("plugin:".length);
            const current = loaded.get(name);
            if (!current) continue;
            const groupProblems = catalogProblems.get(batch.group) ?? [];
            const registered = batch.entries.filter((entry) => catalog.get(entry.descriptor.name) === entry);
            const extraProblems = [...groupProblems, ...wiringProblems(current.manifest, registered, current.baseSpecs)];
            const deduped = [...new Set([...current.problems, ...extraProblems])];
            for (const problem of groupProblems) {
              recordLog(name, "error", problem);
              log(`plugin ${name}: ${problem}`);
            }
            current.entries = registered.map((entry) => entry.descriptor.name);
            current.problems = deduped;
            if (!current.fatalProblem && !groupProblems.length) {
              await persistProvides(name, providesFromEntries(current.entries));
            }
          }
        }
        if (specBatch.size && !closing) await store.setSpecCacheBatch(specBatch, () => closing);
        if (!closing) inventory.refresh();
        if (enabled.length && !closing) publish("plugin.changed", { startup: true });
      }),
    );

    return {
      activeProcesses: () => processes.runningCount(),
      closing: beginClosing,
      async stop() {
        beginClosing();
        stopInventorySub();
        stopSharedSub();
        invalidatePluginAgents(home);
        await busy.catch(() => {});
        for (const close of watchers.values()) close();
        watchers.clear();
        for (const runner of inFlightRunners) runner.stop();
        inFlightRunners.clear();
        for (const runner of drainingRunners) runner.stop();
        drainingRunners.clear();
        for (const current of loaded.values()) current.process?.stop();
        loaded.clear();
        await store.drainSpecCache();
        await store.drainModelsCache();
        await processes.stopAll();
        pageFiles.stop();
      },
    };
  };
}
