// Plugins: folders with an omg-plugin.json whose entries join the catalog under the plugin's name
// (`omg elevenlabs speak`). `omg plugin add` installs from a folder or a GitHub release into <home>/plugins/;
// <home>/plugins.json lists what is installed. Keys live with the sign-in (keychain or a private file) and only
// the engine uses them. See docs/plugins.zh-CN.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CallResult, Risk } from "@omg/protocol";
import { Type } from "typebox";
import { Default } from "typebox/value";
import { type CallContext, defineEntry, type Entry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { Check, EngineModule } from "../module.ts";
import { chosenPlugin, findProject, projectRoot } from "../project/paths.ts";
import { pluginTemplates, templatesOf } from "../project/templates.ts";
import { skillsOf } from "../skills/library.ts";
import { providerKeys, sharedProvider } from "../providers.ts";
import { Secret } from "../secrets.ts";
import { parseStored, readText, refuseUnreadable, stringMapsOf, type Stored, writeStored } from "../stored.ts";
import { BUNDLED_NAME, bundledPlugins } from "./bundled.ts";
import { allowedHost, checkEntry, entryPrefix, iconOf, type Manifest, MANIFEST, MAX_ICON_BYTES, PLUGIN_NAME, readManifest } from "./manifest.ts";
import { DATA, environment, findProgram, findPrograms, runProgram } from "./programs.ts";
import { type FetchAnswer, type FetchRequest, PluginProcesses, toResult } from "./runner.ts";
import { netFetch } from "../network.ts";
import { newer } from "../update.ts";
import { downloadPlugin, indexUrl, keptIndex, MAX_ARCHIVE_BYTES, type MarketPlugin, readIndex } from "./market.ts";
import { pluginFiles, scaffold } from "./scaffold.ts";
import { publishPlugin } from "./publish.ts";
import { sourceEntries } from "./sources.ts";
import { GitHubAccount } from "../github/account.ts";
import { relativePath } from "../relative.ts";

const GITHUB = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:@(.+))?$/;
const MAX_DOWNLOAD = 50 * 1024 * 1024;
const MAX_RESPONSE = 100 * 1024 * 1024;
const PLACEHOLDER = /\{\{secret:([a-zA-Z][a-zA-Z0-9]*)\}\}/g;
/** What a plugin's keys are and where each goes, for lists and previews. */
const keyFacts = (manifest: Manifest | undefined) => ({
  keyNotes: Object.fromEntries(Object.entries(manifest?.secrets ?? {}).map(([key, { about }]) => [key, about])),
  keyHosts: Object.fromEntries(Object.entries(manifest?.secrets ?? {}).map(([key, { hosts }]) => [key, hosts])),
});

interface Installed {
  source: string;
  version: string;
  sha256: string;
  installedAt: string;
  /** Linked from `source` by `omg plugin dev`: its files are used where they are and load again when they change. */
  dev?: boolean;
}

interface State {
  version: 1;
  plugins: Record<string, Installed>;
}

interface Loaded {
  manifest: Manifest;
  process?: PluginProcesses;
  entries: string[];
  problems: string[];
}

/** A plugin's pages as the web UI places them, without their files. */
const pagesOf = (manifest: Manifest) => (manifest.pages ?? []).map(({ file: _file, ...page }) => page);

export function pluginsModule(): EngineModule {
  return ({ home, catalog, config, log, loading, check, ask, publish }) => {
    const folder = path.join(home, "plugins");
    const stateFile = path.join(home, "plugins.json");
    const keys = new Secret(home, "plugin-keys.json", "plugin keys");
    const loaded = new Map<string, Loaded>();
    /** Plugins linked with `omg plugin dev`: what watches their folders. */
    const watchers = new Map<string, FSWatcher>();
    // Loading, installing and removing take turns, so a load at start can't land after an install replaced it.
    let busy: Promise<unknown> = Promise.resolve();
    const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
      const turn = busy.then(work);
      busy = turn.catch(() => {});
      return turn;
    };

    const loadState = (): Stored<State> =>
      parseStored(readText(stateFile), { version: 1, plugins: {} } as State, (value) =>
        value.version === 1 && value.plugins && typeof value.plugins === "object" ? (value as unknown as State) : undefined);
    const readState = async (): Promise<State> => loadState().value;
    const writeState = async (state: State) => {
      refuseUnreadable(loadState(), stateFile);
      writeStored(stateFile, state);
    };
    const shared = providerKeys(home);
    /** Each plugin's own keys, as stored: what writes start from. */
    const loadKeys = (): Stored<Record<string, Record<string, string>>> => parseStored(keys.read(), {}, stringMapsOf);
    const ownKeys = () => loadKeys().value;
    /** Keeps each plugin's own keys; refuses over ones it can't read. */
    const writeKeys = (all: Record<string, Record<string, string>>) => {
      refuseUnreadable(loadKeys(), `The plugin keys (in ${keys.keptIn})`);
      for (const name of Object.keys(all)) if (!Object.keys(all[name]!).length) delete all[name];
      if (Object.keys(all).length) keys.write(JSON.stringify(all));
      else keys.delete();
    };
    /** The keys plugins use: their own, with a provider's shared key in place of the secret it is (OpenAI's apiKey). */
    const readKeys = (): Record<string, Record<string, string>> => {
      const all = ownKeys();
      const providers = shared.read();
      for (const [name, manifest] of [...loaded].map(([name, current]) => [name, current.manifest] as const))
        for (const secret of Object.keys(manifest.secrets)) {
          const provider = sharedProvider(name, secret);
          if (provider && providers[provider.id]) (all[name] ??= {})[secret] = providers[provider.id]!;
        }
      return all;
    };
    // compat: until the first release. A key given to a plugin before providers shared them (M25 task 8) becomes its
    // provider's, so Pi uses it too.
    const shareOldKeys = () => {
      const all = ownKeys();
      let moved = false;
      for (const [name, secrets] of Object.entries(all))
        for (const [secret, value] of Object.entries(secrets)) {
          const provider = sharedProvider(name, secret);
          if (!provider) continue;
          if (!shared.get(provider.id)) shared.set(provider.id, value);
          delete secrets[secret];
          moved = true;
        }
      if (moved) writeKeys(all);
    };

    /**
     * Any https site, or this computer over http; a secret only to the hosts the manifest names for it. The plugin
     * only ever wrote placeholders, which are filled in here.
     */
    const pluginFetch = async (name: string, manifest: Manifest, request: FetchRequest, signal: AbortSignal): Promise<FetchAnswer> => {
      let url: URL;
      try {
        url = new URL(request.url);
      } catch {
        throw new Error(`host.fetch: ${request.url} is not a URL`);
      }
      const reachable = (target: URL) => target.protocol === "https:" || (target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname));
      if (!reachable(url)) throw new Error(`host.fetch only uses https (${url.origin})`);
      const used = new Set([url.href, ...Object.values(request.headers).map(String)].flatMap((text) => [...text.matchAll(PLACEHOLDER)].map((match) => match[1]!)));
      for (const key of used) {
        const secret = manifest.secrets[key];
        if (!secret) throw new Error(`host.fetch: ${key} isn't one of the plugin's "secrets"`);
        if (!allowedHost(secret.hosts, url.hostname)) throw new Error(`host.fetch: ${key} goes only to ${secret.hosts.join(", ")}, not ${url.hostname}`);
      }
      const secrets = readKeys()[name] ?? {};
      const fill = (text: string) =>
        text.replace(PLACEHOLDER, (_, key: string) => {
          const value = secrets[key];
          if (!value) throw new EngineError("auth_required", `Plugin ${name} needs its ${key}: ${manifest.secrets[key]!.about}`, { next: `omg plugin config ${name} ${key} <value>` });
          return value;
        });
      const withSecrets = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, fill(String(value))]));
      const plain = Object.fromEntries(Object.entries(request.headers).filter(([, value]) => !String(value).match(PLACEHOLDER)));
      // Redirects are followed here, so every hop is checked and a secret goes on only to its own hosts.
      const keepsSecrets = (target: URL) => [...used].every((key) => allowedHost(manifest.secrets[key]!.hosts, target.hostname));
      let target = new URL(fill(url.href));
      let method = request.method.toUpperCase();
      let body: Uint8Array | undefined = request.body;
      for (let hop = 0; ; hop++) {
        const response = await netFetch(target, {
          method,
          headers: keepsSecrets(target) ? withSecrets : plain,
          ...(body && method !== "GET" && method !== "HEAD" ? { body: Buffer.from(body) } : {}),
          redirect: "manual",
          signal,
        });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location && hop < 5) {
          const next = new URL(location, target);
          if (!reachable(next)) throw new Error(`host.fetch: redirected to ${next.origin}, which isn't https`);
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
            method = "GET";
            body = undefined;
          }
          target = next;
          continue;
        }
        const length = Number(response.headers.get("content-length") ?? 0);
        // A HEAD answer carries the size of what a GET would send, and no body.
        if (method !== "HEAD" && length > MAX_RESPONSE) throw new Error("host.fetch: the response is larger than 100 MB");
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > MAX_RESPONSE) throw new Error("host.fetch: the response is larger than 100 MB");
        // The public part of the address only: a key in the query stays here.
        const shown = new URL(target);
        shown.search = "";
        return { url: shown.href, status: response.status, headers: Object.fromEntries(response.headers), body: bytes };
      }
    };

    /**
     * `host.call` from a plugin's entry: its own entries and those its manifest "uses" lists, nothing else. What only
     * reads runs; what writes only in the project the plugin's entry runs in. Anything that does more than the
     * plugin's own entry said it would (spends from an entry that said it reads or writes, publishes, or asks first
     * as installing does) waits for the person in the chat the call came from, and outside a chat is refused.
     */
    const hostCall = async (name: string, manifest: Manifest, caller: Risk, wanted: string, given: unknown, context: CallContext, project: string | undefined): Promise<CallResult> => {
      const own = wanted.startsWith(`${entryPrefix(name)}_`);
      if (!own && !manifest.uses?.includes(wanted)) throw new Error(`host.call: ${wanted} isn't in the plugin's "uses" (${manifest.uses?.join(", ") || "empty"})`);
      const entry = catalog.get(wanted);
      if (!entry) throw new Error(`host.call: there is no entry ${wanted}${own ? "" : " in this engine"}`);
      const { risk, scope, command } = entry.descriptor;
      if (risk === "write" && scope !== "project") throw new Error(`host.call: ${wanted} changes things outside a project; a plugin may only change the project it runs in`);
      if (scope === "project" && !project) throw new Error(`host.call: ${wanted} works on a project, and this call isn't in one`);
      const input = Default(entry.schema, given ?? {});
      catalog.validate(entry, input);
      const inner: CallContext = { home, ...(project ? { cwd: project } : context.cwd ? { cwd: context.cwd } : {}), ...(context.chat ? { chat: context.chat } : {}), signal: context.signal, progress: context.progress };
      const preview = entry.preview ? await entry.preview(input, inner) : undefined;
      const beyond = risk === "public" || (risk === "paid" && caller !== "paid");
      if (preview || beyond) {
        const shown = `omg ${command.join(" ")}`;
        if (!context.chat) throw new EngineError("invalid_input", `${name} wanted to run ${shown}, which needs someone to say yes first; plugins ask only in a chat. Run it yourself, or ask for it in a chat.`);
        const cost = entry.cost ? await entry.cost(input, inner).catch(() => undefined) : undefined;
        const verb = risk === "public" ? "Make public" : risk !== "paid" ? "Allow" : cost?.free ? "Generate" : "Spend credits";
        const detail = preview?.text ?? (cost ? `${cost.model}. ${cost.note}` : undefined);
        context.progress("Waiting for the person to answer in the chat");
        const yes = await ask({ chat: context.chat, cwd: inner.cwd, entry: entry.descriptor, title: `${verb}: ${shown} (for ${manifest.displayName ?? name})`, ...(detail ? { detail } : {}), signal: context.signal });
        if (!yes) throw new EngineError("failed", `The person said no to ${shown} in the chat.`);
      }
      return entry.run(input, inner);
    };

    /** A plugin's own folder for downloads and caches (`host.data`). */
    const dataOf = (name: string) => path.join(home, "plugin-data", name);

    /** The entries a plugin calls, with their commands where this engine has them. */
    const usesOf = (manifest: { uses?: string[] } | undefined) =>
      (manifest?.uses ?? []).map((wanted) => {
        const entry = catalog.get(wanted)?.descriptor;
        return { name: wanted, ...(entry ? { command: entry.command.join(" "), risk: entry.risk } : {}) };
      });

    const toEntries = (name: string, manifest: Manifest, runner: PluginProcesses, specs: unknown[]): { entries: Entry[]; problems: string[] } => {
      const entries: Entry[] = [];
      const problems: string[] = [];
      for (const value of specs) {
        const spec = checkEntry(value);
        if (typeof spec === "string") {
          problems.push(spec);
          continue;
        }
        if ((value as { run?: unknown }).run === "missing") {
          problems.push(`Entry ${spec.name} has no run function`);
          continue;
        }
        entries.push(
          defineEntry({
            name: `${entryPrefix(name)}_${spec.name}`,
            command: [name, ...spec.command],
            summary: spec.summary,
            ...(spec.description ? { description: spec.description } : {}),
            risk: spec.risk as "read",
            scope: spec.scope,
            input: spec.input as never,
            ...(spec.positional ? { positional: spec.positional as never[] } : {}),
            ...(spec.provides ? { provides: spec.provides } : {}),
            // What the person says yes to before a public entry runs: what it does, and with what.
            ...(spec.risk === "public"
              ? { preview: async (input: Record<string, unknown>) => ({ text: `${manifest.displayName ?? name}: ${spec.summary}${Object.keys(input).length ? ` (${JSON.stringify(input)})` : ""}.`, data: { plugin: name, entry: spec.name, input } }) as never }
              : {}),
            run: async (input, context) => {
              const project = context.cwd ? (spec.scope === "project" ? await projectRoot(context.cwd) : await findProject(context.cwd)) : undefined;
              const saved: string[] = [];
              const data = dataOf(name);
              /** Where one of its programs is, for `how` (host.run, host.mcp). */
              const programPlaces = (how: string, wanted: string) => {
                const program = manifest.programs[wanted];
                if (!program) throw new Error(`${how}: ${wanted} isn't one of the plugin's "programs" (${Object.keys(manifest.programs).join(", ") || "none"})`);
                const found = findPrograms(program, data);
                if (!found.length) throw new EngineError("unavailable", `${name} needs ${wanted} (${program.about}), and it isn't on this computer. Looked for: ${program.find.join(", ")}.`);
                return found;
              };
              // Its process may read and write the project's folder, by its real path as Node checks it.
              const value = await runner.for(project ? await realpath(project) : undefined).run(spec.name, withDefaults(spec.input, input), {
                signal: context.signal,
                ...(project ? { project } : {}),
                progress: context.progress,
                fetch: (request, signal) => pluginFetch(name, manifest, request, signal),
                save: async (file, body) => {
                  const target = await writeInside(inProject(project, "host.save", file), path.join(".ohmygame", "media", "plugins", name, path.normalize(file)), body);
                  saved.push(target);
                  return target;
                },
                write: async (file, body) => {
                  const target = await writeInside(inProject(project, "host.write", file), path.normalize(file), body);
                  saved.push(target);
                  return target;
                },
                exec: async (request, signal) => {
                  const found = programPlaces("host.run", request.program);
                  // `at` picks one of the places found (a version of an editor), never anything else.
                  const at = request.options.at;
                  if (at !== undefined && !found.includes(at)) throw new Error(`host.run: ${at} isn't one of the places ${request.program} was found (${found.join(", ")})`);
                  const executable = at ?? found[0]!;
                  // In the project, or (outside one: `godot --version`) the temp folder.
                  return runProgram(executable, request, project ?? os.tmpdir(), signal, (line) => context.progress(line));
                },
                mcp: async (request, signal) => runner.servers.ask(name, programPlaces("host.mcp", request.program)[0]!, request, project ?? os.tmpdir(), environment(request.env), signal),
                call: async (wanted, given) => {
                  const result = await hostCall(name, manifest, spec.risk, wanted, given, context, project);
                  saved.push(...(result.files ?? []));
                  return result;
                },
                which: async (program, all) => {
                  const known = manifest.programs[program];
                  if (!known) throw new Error(`host.which: ${program} isn't one of the plugin's "programs"`);
                  return all ? findPrograms(known, data) : (findProgram(known, data) ?? null);
                },
                read: async (file) => {
                  const root = inProject(project, "host.read", file);
                  const target = path.join(root, path.normalize(file));
                  // The real path too: a link in the project mustn't lead out of it.
                  const real = await realpath(target).catch(() => {
                    throw new Error(`host.read: no file ${file} in the project`);
                  });
                  if (!real.startsWith(`${await realpath(root)}${path.sep}`)) throw new Error(`host.read: ${file} is outside the project`);
                  return new Uint8Array(await readFile(real));
                },
                list: async (folder) => {
                  // "." is the project itself; folders end with "/".
                  const root = inProject(project, "host.list", folder || ".");
                  const real = await realpath(path.join(root, path.normalize(folder || "."))).catch(() => {
                    throw new Error(`host.list: no folder ${folder} in the project`);
                  });
                  const top = await realpath(root);
                  if (real !== top && !real.startsWith(`${top}${path.sep}`)) throw new Error(`host.list: ${folder} is outside the project`);
                  const names = await readdir(real, { withFileTypes: true }).catch(() => {
                    throw new Error(`host.list: ${folder} isn't a folder`);
                  });
                  return names.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort();
                },
              });
              return toResult(value, saved);
            },
          }),
        );
      }
      return { entries, problems };
    };

    const load = async (name: string): Promise<Loaded> => {
      loaded.get(name)?.process?.stop();
      const pluginFolder = await realpath(path.join(folder, name));
      const manifest = await readManifest(pluginFolder);
      let state: Loaded = { manifest, entries: [], problems: [] };
      if (manifest.entries) {
        const data = dataOf(name);
        await mkdir(data, { recursive: true });
        const runner = new PluginProcesses(name, pluginFolder, path.join(pluginFolder, manifest.entries), await realpath(data));
        state = { ...state, process: runner };
        try {
          const { entries, problems } = toEntries(name, manifest, runner, await runner.entries());
          // Loaded before the catalog says it changed, so what reads the plugin then finds it.
          loaded.set(name, { ...state, entries: entries.map((entry) => entry.descriptor.name), problems: [...problems] });
          problems.push(...catalog.replaceGroup(`plugin:${name}`, entries));
          state = { ...state, entries: entries.map((entry) => entry.descriptor.name).filter((entry) => catalog.get(entry)), problems };
          for (const source of manifest.sources ?? [])
            for (const entry of [source.search, source.fetch])
              if (!state.entries.includes(`${entryPrefix(name)}_${entry}`)) problems.push(`Source ${source.id} uses ${entry}, which isn't one of its entries`);
        } catch (cause) {
          catalog.replaceGroup(`plugin:${name}`, []);
          state = { ...state, problems: [cause instanceof Error ? cause.message : String(cause)] };
        }
      }
      for (const problem of state.problems) log(`plugin ${name}: ${problem}`);
      loaded.set(name, state);
      return state;
    };

    const unload = (name: string) => {
      watchers.get(name)?.close();
      watchers.delete(name);
      loaded.get(name)?.process?.stop();
      loaded.delete(name);
      catalog.replaceGroup(`plugin:${name}`, []);
    };

    /** Fetches or copies a source into a new folder and reads its manifest; nothing in it runs. */
    const stage = async (source: string, cwd: string | undefined, index = true): Promise<{ dir: string; root: string; manifest: Manifest; source: string; cleanup(): Promise<void> }> => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "omg-plugin-"));
      const cleanup = () => rm(dir, { recursive: true, force: true });
      try {
        const local = path.resolve(cwd ?? process.cwd(), source.replace(/^~(?=$|\/)/, os.homedir()));
        let root: string;
        let recorded: string;
        // A bundled plugin's name wins over a folder of that name here; `./fal` is the folder.
        const bundled = BUNDLED_NAME.test(source) ? (await bundledPlugins()).find((plugin) => plugin.manifest.name === source) : undefined;
        if (bundled) {
          root = path.join(dir, "plugin");
          await cp(bundled.folder, root, { recursive: true });
          recorded = source;
        } else if (existsSync(local) || source.startsWith(".") || source.startsWith("/")) {
          if (!existsSync(local)) throw new EngineError("not_found", `No folder ${local}`);
          root = path.join(dir, "plugin");
          await cp(local, root, { recursive: true, filter: (from) => !from.split(path.sep).includes(".git") });
          recorded = local;
        } else {
          const match = GITHUB.exec(source.replace(/^market:/, ""));
          if (!match)
            throw new EngineError("invalid_input", `${source} is neither a plugin that comes with Next, a folder, a plugin in the index nor a GitHub owner/repo[@tag]`, { next: "omg plugin list --all" });
          // owner/name from the index when it has it: signed, from its mirror or GitHub; else a GitHub release.
          const listed = match[3] || !index ? undefined : await fromIndex(`${match[1]}/${match[2]}`, source.startsWith("market:"));
          if (listed) {
            root = await unpack(await downloadPlugin(listed, config.get("plugins.download").value), dir, listed.id);
            recorded = `market:${listed.id}`;
          } else {
            root = await download(match[1]!, match[2]!, match[3], dir);
            recorded = source;
          }
        }
        const manifest = await readManifest(root);
        if (recorded.startsWith("market:") && manifest.name !== recorded.split("/")[1])
          throw new EngineError("invalid_input", `${recorded.slice("market:".length)} downloaded as the plugin ${manifest.name}`);
        return { dir, root, manifest, source: recorded, cleanup };
      } catch (cause) {
        await cleanup();
        throw cause;
      }
    };

    /** A plugin in the index, its newest version; `required` when only the index will do. */
    const fromIndex = async (id: string, required: boolean): Promise<MarketPlugin | undefined> => {
      const url = indexUrl(config.get("plugins.url").value);
      if (!url) {
        if (required) throw new EngineError("unavailable", "The plugin index is off (plugins.url)", { next: "omg config set plugins.url <address>" });
        return undefined;
      }
      const found = (await readIndex(home, url, true).catch((cause: unknown) => (required ? Promise.reject(cause) : undefined)))?.index.plugins.find((plugin) => plugin.id.toLowerCase() === id.toLowerCase());
      if (!found && required) throw new EngineError("not_found", `The plugin index has no ${id}`, { next: "omg plugin market" });
      return found;
    };

    /**
     * A plugin's keys and settings belong to where it came from: one from the index doesn't take the place of one of
     * the same name from elsewhere, nor the other way round, until that one is removed.
     */
    const replaceable = async (name: string, source: string) => {
      const earlier = (await readState()).plugins[name];
      if (earlier && earlier.source !== source && (earlier.source.startsWith("market:") || source.startsWith("market:")))
        throw new EngineError("conflict", `${name} is installed from ${earlier.source}; remove it first, with its keys (omg plugin remove ${name}), to install ${name} from ${source}`, { next: `omg plugin remove ${name}` });
    };

    const describe = (manifest: Manifest, source: string, earlier: Installed | undefined) =>
      [
        // A bundled plugin's source is its name; a folder's is a path, a release's owner/repo.
        `${earlier ? `Replace ${manifest.name} ${earlier.version} with` : "Install"} ${manifest.name} ${manifest.version}${source === manifest.name ? ", which comes with Next" : source.startsWith("market:") ? ` from the plugin index (${source.slice("market:".length)}, checked and signed)` : ` from ${source}`}: ${manifest.description}`,
        `Keys: ${Object.entries(manifest.secrets).map(([key, { about, hosts }]) => `${key} (${about}; sent only to ${hosts.join(", ")})`).join("; ") || "none"}`,
        ...(manifest.uses?.length ? [`Calls: ${usesOf(manifest).map((each) => (each.command ? `omg ${each.command}` : `${each.name} (not in this engine)`)).join(", ")}`] : []),
        ...(Object.keys(manifest.programs).length ? [`Runs: ${Object.entries(manifest.programs).map(([program, { about }]) => `${program} (${about})`).join("; ")}, in the project's folder`] : []),
        manifest.entries ? "Its code runs on this computer, uses the internet and can read only its own folder and the project it runs in. Install plugins you trust." : "It has no code.",
      ].join("\n");

    type Staged = Awaited<ReturnType<typeof stage>>;
    interface UpdatePlan {
      name: string;
      from: string;
      to: string;
      source: string;
      /** Set when there's a newer version to put in place. */
      staged?: Staged;
      /** New keys, keys sent to more hosts than before (key → the new hosts), and new programs. */
      changes: { secrets: string[]; keyHosts: Record<string, string[]>; programs: string[]; uses: string[] };
      /** Why there's nothing to do, when there isn't. */
      note: string;
    }

    /** The newest version of `market:<id>` in the index as last read, without the network. */
    const indexedVersion = (source: string): string | undefined => {
      const url = indexUrl(config.get("plugins.url").value);
      const id = source.slice("market:".length).toLowerCase();
      return url ? keptIndex(home, url)?.index.plugins.find((plugin) => plugin.id.toLowerCase() === id)?.version : undefined;
    };

    /** Where a plugin's newer version comes from: what comes with Next, its GitHub repository; a folder can't say. */
    const updateSource = (name: string, installed: Installed): string | undefined => {
      if (installed.source === name || installed.source.startsWith("market:")) return installed.source;
      const github = path.isAbsolute(installed.source) ? undefined : GITHUB.exec(installed.source);
      return github ? `${github[1]}/${github[2]}` : undefined;
    };

    const updates = async (only: string | undefined, cwd: string | undefined): Promise<UpdatePlan[]> => {
      const state = await readState();
      if (only && !state.plugins[only]) throw new EngineError("not_found", `${only} isn't installed`, { next: "omg plugin list" });
      const bundled = new Map((await bundledPlugins()).map((plugin) => [plugin.manifest.name, plugin.manifest]));
      const plans: UpdatePlan[] = [];
      try {
        for (const [name, installed] of Object.entries(state.plugins)) {
          if (only ? name !== only : installed.source !== name && !installed.source.startsWith("market:")) continue;
          const source = updateSource(name, installed);
          const unchanged = { name, from: installed.version, to: installed.version, source: installed.source, changes: { secrets: [], keyHosts: {}, programs: [], uses: [] } };
          if (installed.dev) {
            plans.push({ ...unchanged, note: `${name} is linked from ${installed.source} (omg plugin dev): it loads again as its files change.` });
            continue;
          }
          if (!source) {
            plans.push({ ...unchanged, note: `${name} came from ${installed.source}: add that folder again to update it (omg plugin add ${JSON.stringify(installed.source)}).` });
            continue;
          }
          // What comes with Next is known without fetching anything.
          if (source === name && !newer(bundled.get(name)?.version ?? "0", installed.version)) {
            plans.push({ ...unchanged, note: `${name} ${installed.version} is the newest that comes with this Next.` });
            continue;
          }
          // Without a name, one from the index updates when the index as last read has a newer version.
          if (!only && source.startsWith("market:") && !newer(indexedVersion(source) ?? "0", installed.version)) {
            plans.push({ ...unchanged, note: `${name} ${installed.version} is the newest in the plugin index as last read (omg plugin market --refresh reads it again).` });
            continue;
          }
          // A GitHub one stays a GitHub one, even when the index has it too.
          const staged = await stage(source, cwd, source === name || source.startsWith("market:"));
          const next = staged.manifest;
          if (next.name !== name || !newer(next.version, installed.version)) {
            await staged.cleanup();
            plans.push({ ...unchanged, note: next.name !== name ? `${source}'s latest release is the plugin ${next.name}, not ${name}; left as it is.` : `${name} ${installed.version} is the newest${source === name ? " that comes with this Next" : source.startsWith("market:") ? " in the plugin index" : ` release of ${source}`}.` });
            continue;
          }
          const earlier = loaded.get(name)?.manifest ?? (await readManifest(path.join(folder, name)).catch(() => undefined));
          const had = (list: string[] | undefined) => new Set(list ?? []);
          plans.push({
            name,
            from: installed.version,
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
              programs: Object.keys(next.programs).filter((program) => !had(Object.keys(earlier?.programs ?? {})).has(program)),
              uses: (next.uses ?? []).filter((wanted) => !had(earlier?.uses).has(wanted)),
            },
            note: "",
          });
        }
      } catch (cause) {
        await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
        throw cause;
      }
      return plans;
    };

    const describeUpdate = (plan: UpdatePlan) => {
      if (!plan.staged) return plan.note;
      const { secrets, keyHosts, programs, uses } = plan.changes;
      const keys = plan.staged.manifest.secrets;
      return [
        `Update ${plan.name} ${plan.from} → ${plan.to}${plan.source === plan.name ? ", which comes with Next" : ` from ${plan.source}`}: ${plan.staged.manifest.description}`,
        ...(secrets.length ? [`New keys: ${secrets.map((key) => `${key} (${keys[key]!.about}; sent only to ${keys[key]!.hosts.join(", ")})`).join("; ")}`] : []),
        ...Object.entries(keyHosts).map(([key, hosts]) => `${key} is now also sent to ${hosts.join(", ")}`),
        ...(programs.length ? [`Now runs: ${programs.join(", ")}`] : []),
        ...(uses.length ? [`Now calls: ${uses.map((wanted) => { const entry = catalog.get(wanted)?.descriptor; return entry ? `omg ${entry.command.join(" ")}` : wanted; }).join(", ")}`] : []),
        "Its keys and settings stay.",
      ].join("\n");
    };

    /** Why a plugin can't be called `name`: the engine has a command of that word. */
    const nameTaken = (name: string) => {
      const taken = catalog.document().entries.find((entry) => entry.command[0] === name && !entry.name.startsWith(`${entryPrefix(name)}_`));
      return taken || name === "plugin" ? `"${name}" is already a command of the engine; the plugin needs another name` : undefined;
    };

    /**
     * A plugin linked with `omg plugin dev` loads again a moment after its files change (not hidden ones or
     * node_modules), and its pages are told to show it anew.
     */
    const watchDev = (name: string, root: string) => {
      watchers.get(name)?.close();
      let timer: NodeJS.Timeout | undefined;
      const reload = () =>
        exclusive(async () => {
          if (!watchers.has(name)) return;
          const result = await load(name);
          const state = await readState();
          const installed = state.plugins[name];
          if (installed && installed.version !== result.manifest.version) {
            installed.version = result.manifest.version;
            await writeState(state);
          }
          publish("plugin.changed", { name, version: result.manifest.version, problems: result.problems });
        }).catch((cause: unknown) => {
          const problem = cause instanceof Error ? cause.message : String(cause);
          log(`plugin ${name}: ${problem}`);
          publish("plugin.changed", { name, version: loaded.get(name)?.manifest.version ?? "", problems: [problem] });
        });
      const watcher = watch(root, { recursive: true }, (_event, file) => {
        const parts = String(file ?? "").split(/[\\/]/);
        if (parts.some((part) => part.startsWith(".") || part === "node_modules")) return;
        clearTimeout(timer);
        timer = setTimeout(() => void reload(), 200);
      });
      watcher.on("error", (cause) => log(`plugin ${name}: watching ${root} stopped: ${cause.message}`));
      watchers.set(name, watcher);
    };

    /** A folder named on the command line, from the caller's folder. */
    const folderOf = (given: string, cwd: string | undefined) => path.resolve(cwd ?? process.cwd(), given.replace(/^~(?=$|\/)/, os.homedir()));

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
      const problems: string[] = [];
      const examples: ExampleRun[] = [];
      const manifest = await readManifest(root);
      const taken = nameTaken(manifest.name);
      if (taken) problems.push(taken);
      const missing = (file: string) => !existsSync(path.join(root, file));
      if (manifest.entries && missing(manifest.entries)) problems.push(`"entries" names ${manifest.entries}, which isn't there`);
      for (const page of manifest.pages ?? []) if (missing(page.file)) problems.push(`Page ${page.id}'s file ${page.file} isn't there`);
      if (manifest.icon) {
        const size = await stat(path.join(root, manifest.icon)).then((info) => info.size, () => undefined);
        if (size === undefined) problems.push(`"icon" names ${manifest.icon}, which isn't there`);
        else if (size > MAX_ICON_BYTES) problems.push(`The icon ${manifest.icon} is larger than ${MAX_ICON_BYTES / 1024} KB`);
      }
      for (const [field, marker] of [["templates", "template.json"], ["skills", "SKILL.md"]] as const) {
        const named = manifest[field];
        if (!named) continue;
        const items = await readdir(path.join(root, named), { withFileTypes: true }).catch(() => undefined);
        if (!items) problems.push(`"${field}" names ${named}, which isn't a folder`);
        else for (const item of items) if (item.isDirectory() && !item.name.startsWith(".") && missing(path.join(named, item.name, marker))) problems.push(`${named}/${item.name} has no ${marker}`);
      }
      const own = (wanted: string) => wanted.startsWith(`${entryPrefix(manifest.name)}_`);
      for (const wanted of manifest.uses ?? []) if (!own(wanted) && !catalog.get(wanted)) problems.push(`"uses" lists ${wanted}, which this engine doesn't have`);
      const { files, bytes } = await pluginFiles(root);
      if (bytes > MAX_ARCHIVE_BYTES) problems.push(`Its files come to ${Math.round(bytes / 1024 / 1024)} MB; a plugin can be at most ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB`);
      let entries: Entry[] = [];
      if (manifest.entries && !missing(manifest.entries)) {
        const data = await mkdtemp(path.join(os.tmpdir(), "omg-plugin-check-"));
        const runner = new PluginProcesses(manifest.name, await realpath(root), path.join(root, manifest.entries), await realpath(data));
        try {
          const specs = await runner.entries().catch((cause: unknown) => {
            problems.push(`Its entries module didn't load: ${cause instanceof Error ? cause.message : String(cause)}`);
            return [] as unknown[];
          });
          const made = toEntries(manifest.name, manifest, runner, specs);
          problems.push(...made.problems);
          entries = made.entries;
          const seen = new Set<string>();
          for (const entry of entries) {
            const command = entry.descriptor.command.join(" ");
            if (seen.has(entry.descriptor.name) || seen.has(command)) problems.push(`Two entries are called ${entry.descriptor.name} or omg ${command}`);
            seen.add(entry.descriptor.name);
            seen.add(command);
          }
          if (manifest.web && !entries.some((entry) => entry.descriptor.name === `${entryPrefix(manifest.name)}_${manifest.web!.build}`)) problems.push(`"web" builds with ${manifest.web.build}, which isn't one of its entries`);
          for (const source of manifest.sources ?? [])
            for (const wanted of [source.search, source.fetch])
              if (!entries.some((entry) => entry.descriptor.name === `${entryPrefix(manifest.name)}_${wanted}`)) problems.push(`Source ${source.id} uses ${wanted}, which isn't one of its entries`);
          const project = context.cwd ? await findProject(context.cwd) : undefined;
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
          await rm(data, { recursive: true, force: true, maxRetries: 10 });
        }
      }
      return { manifest, problems, examples, entries: entries.map((entry) => entry.descriptor.name), files, bytes };
    };

    /** A plugin's folder, checked: what `checkFolder` found, or an error listing every problem. */
    const checked = async (given: string, context: CallContext) => {
      const root = folderOf(given, context.cwd);
      if (!existsSync(root)) throw new EngineError("not_found", `No folder ${root}`);
      const found = await checkFolder(root, context);
      const { manifest, problems, examples, files, bytes } = found;
      const tried = examples.map((run) => `  ${run.ok === true ? "ok" : run.ok === false ? "failed" : "skipped"}  ${run.entry} ${JSON.stringify(run.input)}${run.text ? `: ${run.text.split("\n")[0]}` : ""}`);
      const size = `${files.length} file${files.length === 1 ? "" : "s"}, ${bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`}`;
      if (problems.length)
        throw new EngineError("invalid_input", [`${manifest.name} ${manifest.version} has ${problems.length} problem${problems.length === 1 ? "" : "s"}:`, ...problems.map((problem) => `- ${problem}`), ...(tried.length ? ["Examples:", ...tried] : [])].join("\n"), { next: `omg plugin check ${given}` });
      return { ...found, root, tried, size };
    };

    /** Puts a staged plugin in place of any with its name and loads it. */
    const install = async (staged: { root: string; manifest: Manifest; source: string }) => {
      const { manifest } = staged;
      const taken = nameTaken(manifest.name);
      if (taken) throw new EngineError("conflict", taken);
      await mkdir(folder, { recursive: true });
      const target = path.join(folder, manifest.name);
      const sha256 = await hashFolder(staged.root);
      unload(manifest.name);
      await rm(target, { recursive: true, force: true, maxRetries: 10 });
      await cp(staged.root, target, { recursive: true });
      const state = await readState();
      state.plugins[manifest.name] = { source: staged.source, version: manifest.version, sha256, installedAt: new Date().toISOString() };
      await writeState(state);
      const result = await load(manifest.name);
      const missing = Object.keys(manifest.secrets).filter((key) => !readKeys()[manifest.name]?.[key]);
      const lines = [`Installed ${manifest.name} ${manifest.version}: ${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"} (omg ${manifest.name} --help)`];
      for (const problem of result.problems) lines.push(`Problem: ${problem}`);
      for (const key of missing) lines.push(`Needs ${key}: omg plugin config ${manifest.name} ${key} <value>`);
      return { text: lines.join("\n"), data: { name: manifest.name, version: manifest.version, entries: result.entries, problems: result.problems, missingKeys: missing } };
    };

    catalog.register(...sourceEntries({ catalog, loaded: () => [...loaded].map(([plugin, { manifest }]) => ({ plugin, manifest })), dataOf }));

    catalog.register(
      defineEntry({
        name: "plugin_add",
        command: ["plugin", "add"],
        summary: "Install a plugin that comes with Next (by name), from a folder, from the plugin index (owner/name) or from a GitHub release (owner/repo[@tag])",
        description: "Shows the keys the plugin keeps and where each goes, and installs it with --yes. owner/name comes from the plugin index when it has it (checked and signed; omg plugin market lists it), else from GitHub. Installing one with the same name replaces it, except that one from the index and one from elsewhere don't replace each other: remove the other first. omg plugin list --all lists the ones that come with Next.",
        risk: "write",
        scope: "global",
        positional: ["source"],
        input: Type.Object({ source: Type.String({ minLength: 1, description: "A plugin's name (one that comes with Next), a folder, a plugin in the index (owner/name), or a GitHub owner/repo with an optional @tag" }) }),
        preview: async (input, context) => {
          const staged = await stage(input.source, context.cwd);
          try {
            const { manifest } = staged;
            await replaceable(manifest.name, staged.source);
            const earlier = (await readState()).plugins[manifest.name];
            const templates = (await templatesOf(staged.root, manifest)).map(({ name, title }) => ({ name, title }));
            const skills = skillsOf(staged.root, manifest.skills);
            return {
              text: [
                describe(manifest, staged.source, earlier),
                ...(templates.length ? [`Templates: ${templates.map((template) => template.name).join(", ")} (omg new <folder> --template <name>)`] : []),
                ...(skills.length ? [`Skills every chat's agent gets: ${skills.join(", ")}`] : []),
              ].join("\n"),
              data: {
                name: manifest.name,
                ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
                version: manifest.version,
                description: manifest.description,
                source: staged.source,
                ...(earlier ? { replaces: earlier.version } : {}),
                programs: Object.keys(manifest.programs),
                secrets: Object.keys(manifest.secrets),
                ...keyFacts(manifest),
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
            await replaceable(staged.manifest.name, staged.source);
            return await exclusive(() => install(staged));
          } finally {
            await staged.cleanup();
          }
        },
      }),
      defineEntry({
        name: "plugin_update",
        command: ["plugin", "update"],
        summary: "Update plugins: the ones that come with Next to the version this Next has, a GitHub one to its latest release",
        description:
          "Without a name, updates every plugin that comes with Next and has a newer version here (after `omg update`, say); with one, also a plugin from GitHub, to its latest release. A plugin installed from a folder is updated by adding the folder again. Shows what changes (version, new keys or hosts a key goes to, programs) and updates with --yes; its keys and settings stay.",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.Optional(Type.String({ minLength: 1, description: "The plugin; every one that comes with Next by default" })) }),
        preview: async (input, context) => {
          const plans = await updates(input.name, context.cwd);
          try {
            if (!plans.some((plan) => plan.staged)) return undefined;
            return {
              text: plans.map(describeUpdate).join("\n\n"),
              data: { updates: plans.filter((plan) => plan.staged).map(({ name, from, to, source, changes }) => ({ name, from, to, source, ...changes })) },
            };
          } finally {
            await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
          }
        },
        run: async (input, context) => {
          const plans = await updates(input.name, context.cwd);
          try {
            const updated: { name: string; from: string; to: string }[] = [];
            const lines: string[] = [];
            for (const plan of plans) {
              if (!plan.staged) {
                lines.push(plan.note);
                continue;
              }
              const result = await exclusive(() => install(plan.staged!));
              updated.push({ name: plan.name, from: plan.from, to: plan.to });
              lines.push(result.text.replace(`Installed ${plan.name} `, `Updated ${plan.name} ${plan.from} → `));
            }
            const none = Object.keys((await readState()).plugins).length ? "None of the installed plugins comes with Next; name one to update it from GitHub (omg plugin update <name>)." : "No plugins installed.";
            return { text: lines.join("\n") || none, data: { updated } };
          } finally {
            await Promise.all(plans.map((plan) => plan.staged?.cleanup()));
          }
        },
      }),
      defineEntry({
        name: "plugin_new",
        command: ["plugin", "new"],
        summary: "Make a new plugin to work on: a folder with its manifest and one entry, and a page or a Skill when asked",
        description:
          "The folder must not exist yet, or be empty; its name is the plugin's unless --name says otherwise (lowercase words joined by -). It gets omg-plugin.json, entries.mjs with one entry that only reads and an example, a README.md, and with --page a project panel built from OhMyGame's page components, with --skill a Skill. Then: omg plugin check <folder>, and omg plugin dev <folder> to use it while working on it. docs/plugins.zh-CN.md has the rest.",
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
          if (!PLUGIN_NAME.test(name) || name.length > 40) throw new EngineError("invalid_input", `"${name}" can't be a plugin's name: lowercase letters and digits, words joined by "-"`, { next: `omg plugin new ${input.folder} --name <name>` });
          const taken = nameTaken(name);
          if (taken) throw new EngineError("conflict", taken, { next: `omg plugin new ${input.folder} --name <name>` });
          if (existsSync(target) && (await readdir(target)).length) throw new EngineError("conflict", `${target} isn't empty`);
          const files = scaffold(name, { page: input.page === true, skill: input.skill === true });
          for (const [file, text] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(target, file)), { recursive: true });
            await writeFile(path.join(target, file), text);
          }
          return {
            text: [`Made the plugin ${name} in ${target}: ${Object.keys(files).join(", ")}`, `Next: omg plugin check ${input.folder}, then omg plugin dev ${input.folder} to use it while working on it.`].join("\n"),
            data: { name, folder: target, files: Object.keys(files) },
            files: Object.keys(files).map((file) => path.join(target, file)),
          };
        },
      }),
      defineEntry({
        name: "plugin_check",
        command: ["plugin", "check"],
        summary: "Check a plugin's folder as installing would, and run its entries' examples",
        description:
          "Checks omg-plugin.json, the files it names (entries module, pages, icon, templates, Skills), the entries the module exports, that what it \"uses\" is in this engine, and its size (at most 50 MB, hidden files and node_modules aside). Then each entry's \"examples\" are checked against its input, and those of entries that only read are run: in the project you're in for a project entry. Its code runs as an installed plugin's does, with the plugin's own keys if it is installed. Fails, listing every problem, when there are any. Installs nothing.",
        risk: "read",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({ folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }) }),
        run: async (input, context) => {
          const { manifest, examples, entries, files, bytes, tried, size } = await checked(input.folder, context);
          return {
            text: [`${manifest.name} ${manifest.version} is ready: ${entries.length} entr${entries.length === 1 ? "y" : "ies"}, ${manifest.pages?.length ?? 0} page${manifest.pages?.length === 1 ? "" : "s"}, ${size}.`, ...(tried.length ? ["Examples:", ...tried] : ["No entry has examples; add some for check to run."]), `Next: omg plugin dev ${input.folder} to use it as you work on it.`].join("\n"),
            data: { name: manifest.name, version: manifest.version, entries, examples, files: files.length, bytes },
          };
        },
      }),
      defineEntry({
        name: "plugin_publish",
        command: ["plugin", "publish"],
        summary: "Publish a plugin's folder to GitHub from your account, as a release Next's plugin index can list",
        description:
          "Checks the folder as omg plugin check does (and stops at any problem), then puts its files (hidden ones and node_modules aside) in the public repository <your GitHub login>/<name> (--repository for another name), adds the ohmygame-next-plugin topic, and makes the release v<version> with the plugin packed as <name>-<version>.tar.gz. omg plugin add <login>/<repository> installs it from there; Next's plugin index, once it runs, lists it as <login>/<name>. A version is published once: raise \"version\" to publish again. A repository of that name that isn't this plugin is left alone. Needs omg github login.",
        risk: "public",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({
          folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }),
          repository: Type.Optional(Type.String({ minLength: 1, maxLength: 100, pattern: "^(?!\\.\\.?$)[A-Za-z0-9._-]+$", description: "The repository's name; the plugin's by default" })),
        }),
        preview: async (input, context) => {
          const login = GitHubAccount.for(home).view().login;
          if (!login) throw new EngineError("auth_required", "Sign in to GitHub first", { next: "omg github login" });
          const { manifest, files, size } = await checked(input.folder, context);
          const repository = `github.com/${login}/${input.repository ?? manifest.name}`;
          return {
            text: `Publish ${manifest.name} ${manifest.version} to the public repository ${repository} (${size}) with the release v${manifest.version}; omg plugin add ${login}/${input.repository ?? manifest.name} installs it, and Next's plugin index lists it as ${login.toLowerCase()}/${manifest.name} once it runs.`,
            data: { login, repository: `https://${repository}`, id: `${login.toLowerCase()}/${manifest.name}`, name: manifest.name, version: manifest.version, files: files.length },
          };
        },
        run: async (input, context) => {
          const { root, manifest, files } = await checked(input.folder, context);
          const published = await GitHubAccount.for(home).session((github) => publishPlugin(github, root, manifest, files, input.repository));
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
          const root = await projectRoot(context.cwd!);
          const found = await chosenPlugin(root);
          if (!found) return { text: 'This project doesn\'t make a plugin: its ohmygame.json names no "plugin" folder.', data: { plugin: null } };
          const relative = relativePath(root, found);
          let manifest: Manifest;
          try {
            manifest = await readManifest(found);
          } catch (cause) {
            const problem = cause instanceof Error ? cause.message : String(cause);
            return { text: `${relative}/ isn't a plugin yet: ${problem}`, data: { plugin: { folder: found, relative, problem } } };
          }
          const installed = (await readState()).plugins[manifest.name];
          const linked = Boolean(installed?.dev && installed.source === (await realpath(found)));
          const current = linked ? loaded.get(manifest.name) : undefined;
          const icon = await iconOf(found, manifest);
          const plugin = {
            folder: found,
            relative,
            name: manifest.name,
            ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
            version: manifest.version,
            description: manifest.description,
            ...(icon ? { icon } : {}),
            ...keyFacts(manifest),
            uses: usesOf(manifest),
            programs: Object.keys(manifest.programs),
            pages: pagesOf(manifest),
            linked,
            ...(installed && !linked ? { installedFrom: installed.source } : {}),
            entries: current?.entries ?? [],
            problems: current?.problems ?? [],
          };
          const state = linked ? `linked (omg plugin dev ${relative}): ${plugin.entries.length} entr${plugin.entries.length === 1 ? "y" : "ies"}${plugin.problems.length ? `, problems: ${plugin.problems.join("; ")}` : ""}` : installed ? `not linked; a ${manifest.name} from ${installed.source} is installed` : `not linked: omg plugin dev ${relative}`;
          return { text: `${manifest.name} ${manifest.version} in ${relative}/, ${state}`, data: { plugin } };
        },
      }),
      defineEntry({
        name: "plugin_dev",
        command: ["plugin", "dev"],
        summary: "Install a plugin's folder as it is, to work on it: saving a file loads it again",
        description:
          "Links the folder into the installed plugins instead of copying it, and loads the plugin again a moment after any of its files change (hidden ones and node_modules aside): its entries, pages and Skills follow the folder. Shows the keys it keeps and where each goes first, as omg plugin add does, and links with --yes. Replaces an installed plugin of the same name. omg plugin remove <name> unlinks it, keeping the folder.",
        risk: "write",
        scope: "global",
        positional: ["folder"],
        input: Type.Object({ folder: Type.String({ minLength: 1, description: "The plugin's folder, the one with omg-plugin.json" }) }),
        preview: async (input, context) => {
          const root = await realpath(folderOf(input.folder, context.cwd)).catch(() => {
            throw new EngineError("not_found", `No folder ${folderOf(input.folder, context.cwd)}`);
          });
          const manifest = await readManifest(root);
          await replaceable(manifest.name, root);
          const earlier = (await readState()).plugins[manifest.name];
          return {
            text: [describe(manifest, root, earlier), "Linked, not copied: saving a file in the folder loads the plugin again."].join("\n"),
            data: { name: manifest.name, version: manifest.version, source: root, ...(earlier ? { replaces: earlier.version } : {}), ...keyFacts(manifest), uses: usesOf(manifest), code: Boolean(manifest.entries) },
          };
        },
        run: async (input, context) => {
          const root = await realpath(folderOf(input.folder, context.cwd)).catch(() => {
            throw new EngineError("not_found", `No folder ${folderOf(input.folder, context.cwd)}`);
          });
          return exclusive(async () => {
            const manifest = await readManifest(root);
            await replaceable(manifest.name, root);
            const taken = nameTaken(manifest.name);
            if (taken) throw new EngineError("conflict", taken);
            await mkdir(folder, { recursive: true });
            const target = path.join(folder, manifest.name);
            unload(manifest.name);
            await rm(target, { recursive: true, force: true, maxRetries: 10 });
            await symlink(root, target, process.platform === "win32" ? "junction" : "dir");
            const state = await readState();
            state.plugins[manifest.name] = { source: root, version: manifest.version, sha256: "", installedAt: new Date().toISOString(), dev: true };
            await writeState(state);
            const result = await load(manifest.name);
            watchDev(manifest.name, root);
            publish("plugin.changed", { name: manifest.name, version: manifest.version, problems: result.problems });
            const lines = [`Linked ${manifest.name} ${manifest.version} from ${root}: ${result.entries.length} entr${result.entries.length === 1 ? "y" : "ies"} (omg ${manifest.name} --help). Saving a file loads it again; omg plugin remove ${manifest.name} unlinks it and keeps the folder.`];
            for (const problem of result.problems) lines.push(`Problem: ${problem}`);
            return { text: lines.join("\n"), data: { name: manifest.name, version: manifest.version, folder: root, entries: result.entries, problems: result.problems } };
          });
        },
      }),
      defineEntry({
        name: "plugin_list",
        command: ["plugin", "list"],
        summary: "List installed plugins, their entries and which keys are set; --all adds the ones that come with Next",
        risk: "read",
        scope: "global",
        input: Type.Object({ all: Type.Optional(Type.Boolean({ description: "Also list the plugins that come with Next and aren't installed" })) }),
        run: async (input) => {
          const state = await readState();
          const setKeys = readKeys();
          const templates = await pluginTemplates(home);
          // A newer version that comes with this Next (after `omg update`); GitHub releases aren't asked here.
          const bundled = await bundledPlugins();
          const shipped = new Map(bundled.map((plugin) => [plugin.manifest.name, plugin.manifest.version]));
          // A plugin from before names and categories takes the ones the copy that comes with Next has.
          const shippedManifests = new Map(bundled.map((plugin) => [plugin.manifest.name, plugin.manifest]));
          // Icons as data: URLs; one installed before it had an icon takes the one its copy that comes with Next has.
          const icons = new Map(
            await Promise.all(
              Object.entries(state.plugins).map(async ([name, installed]) => {
                const current = loaded.get(name);
                const shippedOne = installed.source === name ? bundled.find((plugin) => plugin.manifest.name === name) : undefined;
                const icon = (current && (await iconOf(path.join(folder, name), current.manifest))) ?? (shippedOne && (await iconOf(shippedOne.folder, shippedOne.manifest)));
                return [name, icon] as const;
              }),
            ),
          );
          const plugins = Object.entries(state.plugins).map(([name, installed]) => {
            const current = loaded.get(name);
            const icon = icons.get(name);
            // A newer version that comes with this Next, or in the plugin index as last read.
            const offered = installed.source === name ? shipped.get(name) : installed.source.startsWith("market:") ? indexedVersion(installed.source) : undefined;
            const update = offered && newer(offered, installed.version) ? offered : undefined;
            const secrets = current ? Object.keys(current.manifest.secrets) : [];
            return {
              name,
              version: installed.version,
              source: installed.source,
              ...(installed.dev ? { dev: true } : {}),
              ...(update ? { update } : {}),
              ...(current ? { description: current.manifest.description, programs: Object.keys(current.manifest.programs), ...(current.manifest.pages ? { pages: pagesOf(current.manifest) } : {}) } : {}),
              ...((own, shippedOne) => ({
                ...((own?.displayName ?? shippedOne?.displayName) ? { displayName: own?.displayName ?? shippedOne?.displayName } : {}),
                ...((own?.categories ?? shippedOne?.categories) ? { categories: own?.categories ?? shippedOne?.categories } : {}),
                ...((own?.try ?? shippedOne?.try) ? { try: own?.try ?? shippedOne?.try } : {}),
              }))(current?.manifest, installed.source === name ? shippedManifests.get(name) : undefined),
              ...(icon ? { icon } : {}),
              entries: current?.entries ?? [],
              templates: templates.filter((template) => template.plugin === name).map(({ name, title }) => ({ name, title })),
              skills: skillsOf(path.join(folder, name), current?.manifest.skills),
              keys: Object.fromEntries(secrets.map((key) => [key, Boolean(setKeys[name]?.[key])])),
              ...keyFacts(current?.manifest),
              uses: usesOf(current?.manifest),
              problems: current?.problems ?? ["Not loaded"],
            };
          });
          // What comes with Next and isn't installed: what each does and what it needs before it's any use.
          const available = input.all
            ? await Promise.all(
              bundled
                .filter(({ manifest }) => !state.plugins[manifest.name])
                .map(async ({ folder, manifest }) => ({
                  name: manifest.name,
                  ...(manifest.displayName ? { displayName: manifest.displayName } : {}),
                  version: manifest.version,
                  description: manifest.description,
                  ...keyFacts(manifest),
                  uses: usesOf(manifest),
                  programs: Object.entries(manifest.programs).map(([program, about]) => ({ name: program, about: about.about, found: Boolean(findProgram(about, dataOf(manifest.name))) })),
                  templates: (await templatesOf(folder, manifest)).map(({ name, title }) => ({ name, title })),
                  skills: skillsOf(folder, manifest.skills),
                  ...(manifest.pages ? { pages: pagesOf(manifest) } : {}),
                  ...(manifest.categories ? { categories: manifest.categories } : {}),
                  ...(manifest.try ? { try: manifest.try } : {}),
                  ...(await iconOf(folder, manifest).then((icon) => (icon ? { icon } : {}))),
                })),
            )
            : undefined;
          const extra = available ? { available } : {};
          const offered = (available ?? []).map((plugin) => {
            const needs = [...Object.keys(plugin.keyNotes), ...plugin.programs.map((program) => `${program.name}${program.found ? "" : " (not found)"}`)];
            return `  ${plugin.name}  ${plugin.description}${needs.length ? `  needs ${needs.join(", ")}` : ""}`;
          });
          const offer = offered.length ? ["", "Come with Next (omg plugin add <name>):", ...offered] : [];
          if (!plugins.length)
            return {
              text: [input.all ? "No plugins installed." : "No plugins installed. omg plugin list --all lists the ones that come with Next; omg plugin add <name | folder | owner/repo> installs one.", ...offer].join("\n"),
              data: { plugins, ...extra },
            };
          const lines = plugins.map((plugin) => {
            const unset = Object.entries(plugin.keys).filter(([, set]) => !set).map(([key]) => key);
            return [
              `${plugin.name} ${plugin.version}  ${plugin.entries.length} entr${plugin.entries.length === 1 ? "y" : "ies"}${plugin.templates.length ? `, ${plugin.templates.length} template${plugin.templates.length === 1 ? "" : "s"}` : ""}${plugin.skills.length ? `, ${plugin.skills.length} Skill${plugin.skills.length === 1 ? "" : "s"}` : ""}${unset.length ? `  needs ${unset.join(", ")}` : ""}`,
              ...(plugin.dev ? [`  linked from ${plugin.source} (omg plugin dev)`] : []),
              ...(plugin.update ? [`  ${plugin.update} ${plugin.source.startsWith("market:") ? "is in the plugin index" : "comes with this Next"}: omg plugin update ${plugin.name}`] : []),
              ...plugin.problems.map((problem) => `  problem: ${problem}`),
            ].join("\n");
          });
          return { text: [...lines, ...offer].join("\n"), data: { plugins, ...extra } };
        },
      }),
      defineEntry({
        name: "plugin_market",
        command: ["plugin", "market"],
        summary: "List the plugins in the plugin index (plugins.url): checked, signed releases from GitHub, newest version of each",
        description:
          "Off until Next's plugin index runs (plugins.url). The last index read serves for half an hour, and when it can't be reached, saying so; --refresh reads it again. Install one with omg plugin add <owner/name>; it downloads from the index's mirror or GitHub (plugins.download) and installs only if it is the archive the index signed.",
        risk: "read",
        scope: "global",
        input: Type.Object({ refresh: Type.Optional(Type.Boolean({ description: "Read the index again now" })) }),
        run: async (input) => {
          const url = indexUrl(config.get("plugins.url").value);
          if (!url) return { text: "The plugin index is off: Next's index doesn't run yet (plugins.url). The plugins that come with Next: omg plugin list --all.", data: { off: true, plugins: [], featured: [] } };
          const { index, saved, problem } = await readIndex(home, url, input.refresh === true);
          const state = await readState();
          const installed = new Map(Object.entries(state.plugins).filter(([, each]) => each.source.startsWith("market:")).map(([name, each]) => [each.source.slice("market:".length).toLowerCase(), { name, version: each.version }]));
          const plugins = index.plugins.map(({ release: _release, github: _github, iconFrom: _iconFrom, secrets, uses, ...plugin }) => {
            const mine = installed.get(plugin.id.toLowerCase());
            return {
              ...plugin,
              uses: usesOf({ uses }),
              keyNotes: Object.fromEntries(Object.entries(secrets ?? {}).map(([key, { about }]) => [key, about])),
              keyHosts: Object.fromEntries(Object.entries(secrets ?? {}).map(([key, { hosts }]) => [key, hosts])),
              ...(mine ? { installed: mine.version } : {}),
            };
          });
          const lines = plugins.map((plugin) => `${plugin.id} ${plugin.version}${plugin.installed ? ` (installed ${plugin.installed})` : ""}  ${plugin.description}`);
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
        summary: "The HTML of one of a plugin's pages, for the web UI to show",
        description: "Its first page when --page is left out. The web UI shows a page in a sandboxed frame that can call the plugin's own entries and those its manifest uses, as host.call can.",
        risk: "read",
        scope: "global",
        positional: ["plugin"],
        input: Type.Object({ plugin: Type.String({ minLength: 1 }), page: Type.Optional(Type.String({ minLength: 1, description: "The page's id" })) }),
        run: async (input) => {
          const current = loaded.get(input.plugin);
          const pages = current?.manifest.pages ?? [];
          const page = input.page === undefined ? pages[0] : pages.find((each) => each.id === input.page);
          if (!page) throw new EngineError("not_found", input.page === undefined || !pages.length ? `${input.plugin} has no pages` : `${input.plugin} has no page ${input.page}; it has ${pages.map((each) => each.id).join(", ")}`, { next: "omg plugin list" });
          const html = await readFile(path.join(folder, input.plugin, page.file), "utf8");
          return { text: `${input.plugin}'s ${page.id} page (${page.place}), ${html.length} characters of HTML`, data: { html, entries: current!.entries, uses: current!.manifest.uses ?? [], page: page.id, place: page.place } };
        },
      }),
      defineEntry({
        name: "plugin_remove",
        command: ["plugin", "remove"],
        summary: "Uninstall a plugin with its downloads and keys",
        risk: "write",
        scope: "global",
        positional: ["name"],
        input: Type.Object({ name: Type.String({ minLength: 1 }) }),
        run: (input) => exclusive(async () => {
          const stored = loadState();
          refuseUnreadable(stored, stateFile);
          const state = stored.value;
          if (!state.plugins[input.name]) throw new EngineError("not_found", `No plugin ${input.name}`, { next: "omg plugin list" });
          delete state.plugins[input.name];
          await writeState(state);
          unload(input.name);
          // Retried: on Windows a stopped plugin's process lets go of its files a moment later.
          await rm(path.join(folder, input.name), { recursive: true, force: true, maxRetries: 10 });
          await rm(dataOf(input.name), { recursive: true, force: true, maxRetries: 10 });
          const all = ownKeys();
          if (all[input.name]) {
            delete all[input.name];
            writeKeys(all);
          }
          return { text: `Removed ${input.name} with its downloads and keys` };
        }),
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
        run: async (input) => {
          const current = loaded.get(input.plugin);
          if (!current) throw new EngineError("not_found", `No plugin ${input.plugin}`, { next: "omg plugin list" });
          const mine = readKeys()[input.plugin] ?? {};
          const listed = () => Object.entries(current.manifest.secrets).map(([key, { about }]) => `${key}  ${mine[key] ? "set" : "not set"}  ${about}`);
          if (input.key === undefined)
            return { text: listed().join("\n") || `${input.plugin} keeps no keys`, data: { keys: Object.fromEntries(Object.keys(current.manifest.secrets).map((key) => [key, Boolean(mine[key])])) } };
          if (!(input.key in current.manifest.secrets))
            throw new EngineError("invalid_input", `${input.plugin} has no key ${input.key}; it has ${Object.keys(current.manifest.secrets).join(", ") || "none"}`);
          if (input.value === undefined) return { text: `${input.key} is ${mine[input.key] ? "set" : "not set"}`, data: { set: Boolean(mine[input.key]) } };
          // A provider's key is kept once, for Pi and the plugin alike.
          const provider = sharedProvider(input.plugin, input.key);
          if (provider) {
            shared.set(provider.id, input.value);
            return { text: `${input.value ? "Set" : "Cleared"} ${input.plugin} ${input.key}, ${provider.title}'s key for every use (kept in ${shared.keptIn})`, data: { set: Boolean(input.value), keptIn: shared.keptIn, provider: provider.id } };
          }
          const all = ownKeys();
          const own = all[input.plugin] ?? {};
          if (input.value) own[input.key] = input.value;
          else delete own[input.key];
          all[input.plugin] = own;
          writeKeys(all);
          return { text: `${input.value ? "Set" : "Cleared"} ${input.plugin} ${input.key} (kept in ${keys.keptIn})`, data: { set: Boolean(input.value), keptIn: keys.keptIn } };
        },
      }),
    );

    // omg doctor: each plugin's programs, found or not, and plugins that didn't load.
    check(async () => {
      await busy;
      const state = await readState();
      const names = Object.keys(state.plugins).sort();
      if (!names.length) return [{ name: "Plugins", status: "ok", detail: "none installed", code: "plugins.none" }];
      return names.map((name): Check => {
        const current = loaded.get(name);
        const version = state.plugins[name]!.version;
        if (!current || current.problems.length) {
          const problems = (current?.problems ?? ["not loaded"]).join("; ");
          return { name: `Plugin ${name}`, status: "fail", detail: `${version} didn't load: ${problems}`, fix: "Remove it and add it again.", commands: [{ command: `omg plugin remove ${name}` }], code: "plugin.broken", values: { version, problems } };
        }
        // A program the plugin downloads into its own folder is its business until then.
        const programs = Object.entries(current.manifest.programs)
          .filter(([, spec]) => !spec.find.every((place) => place.startsWith(DATA)))
          .map(([program, spec]) => ({ program, spec, found: findProgram(spec, dataOf(name)) }));
        const missing = programs.filter((each) => !each.found);
        // The fix is the plugin's own words for each program, so a page shows it as written.
        if (missing.length)
          return { name: `Plugin ${name}`, status: "warn", detail: `${version}; ${missing.map((each) => `${each.program} isn't on this computer`).join(", ")}, so the entries that start it fail`, fix: missing.map((each) => `${each.program}: ${each.spec.about}`).join("; "), code: "plugin.missing", values: { version, programs: missing.map((each) => each.program).join(", ") } };
        if (!programs.length) return { name: `Plugin ${name}`, status: "ok", detail: version, code: "plugin.ok", values: { version } };
        return { name: `Plugin ${name}`, status: "ok", detail: `${version}; ${programs.map((each) => `${each.program} at ${each.found}`).join(", ")}`, code: "plugin.programs", values: { version, programs: programs.map((each) => `${each.program} ${each.found}`).join(", ") } };
      });
    });

    loading(
      exclusive(async () => {
        shareOldKeys();
        const state = await readState();
        await Promise.all(Object.keys(state.plugins).map((name) => load(name).catch((cause: unknown) => log(`plugin ${name}: ${cause instanceof Error ? cause.message : String(cause)}`))));
        for (const [name, installed] of Object.entries(state.plugins))
          if (installed.dev && existsSync(installed.source)) watchDev(name, installed.source);
      }),
    );

    return {
      async stop() {
        for (const watcher of watchers.values()) watcher.close();
        for (const current of loaded.values()) current.process?.stop();
      },
    };
  };
}

/** The project, when `file` is a relative path that stays inside it. */
function inProject(project: string | undefined, what: string, file: string): string {
  if (!project) throw new Error(`${what} needs a project: run this inside one`);
  const relative = path.normalize(file);
  if (!file || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) throw new Error(`${what}: ${file} must be a path inside the project`);
  return project;
}

/** Fills in the `default`s of a plain JSON Schema (TypeBox's Default only knows its own schemas), objects included. */
function withDefaults(schema: Record<string, unknown>, value: unknown): unknown {
  if (value === undefined && "default" in schema) return structuredClone(schema.default);
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (!properties || typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const filled: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const [key, property] of Object.entries(properties)) {
    const next = withDefaults(property, filled[key]);
    if (next !== undefined) filled[key] = next;
  }
  return filled;
}

/** Writes `relative` under `root`, refusing a path that a link leads out of it. */
async function writeInside(root: string, relative: string, body: Uint8Array): Promise<string> {
  const target = path.join(root, relative);
  // Check the deepest folder that exists before making any.
  let existing = path.dirname(target);
  while (!existsSync(existing)) existing = path.dirname(existing);
  const real = await realpath(existing);
  const rootReal = await realpath(root);
  if (real !== rootReal && !real.startsWith(`${rootReal}${path.sep}`)) throw new Error(`${relative} is outside the project`);
  if (existsSync(target) && (await lstat(target)).isSymbolicLink()) throw new Error(`${relative} is a link`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
  return target;
}

/** Downloads a GitHub release: its first .tar.gz asset if it has one, else the source tarball. */
async function download(owner: string, repo: string, tag: string | undefined, dir: string): Promise<string> {
  const api = process.env.OMG_GITHUB_API || "https://api.github.com";
  const release = await netFetch(`${api}/repos/${owner}/${repo}/releases/${tag ? `tags/${encodeURIComponent(tag)}` : "latest"}`, { headers: { accept: "application/vnd.github+json" } });
  if (release.status === 404) throw new EngineError("not_found", `${owner}/${repo} has no release${tag ? ` ${tag}` : ""} on GitHub`);
  if (!release.ok) throw new EngineError("unavailable", `GitHub answered ${release.status} for ${owner}/${repo}`, { retryable: true });
  const body = (await release.json()) as { tarball_url?: string; assets?: { name: string; browser_download_url: string }[] };
  const asset = body.assets?.find((item) => /\.(tar\.gz|tgz)$/.test(item.name));
  const url = asset?.browser_download_url ?? body.tarball_url;
  if (!url) throw new EngineError("not_found", `${owner}/${repo}'s release has nothing to download`);
  const response = await netFetch(url);
  if (!response.ok) throw new EngineError("unavailable", `Downloading ${url} failed: ${response.status}`, { retryable: true });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD) throw new EngineError("invalid_input", "The plugin's archive is larger than 50 MB");
  return unpack(bytes, dir, `${owner}/${repo}`);
}

/** A plugin's .tar.gz unpacked in `dir`: the folder with its manifest, at the top or in the one folder there. */
async function unpack(bytes: Buffer, dir: string, label: string): Promise<string> {
  const archive = path.join(dir, "plugin.tar.gz");
  await writeFile(archive, bytes);
  const out = path.join(dir, "extracted");
  await mkdir(out);
  const result = spawnSync("tar", ["-xzf", archive, "-C", out], { encoding: "utf8" });
  if (result.status !== 0) throw new EngineError("invalid_input", `The plugin's archive didn't unpack: ${result.stderr.trim()}`);
  if (existsSync(path.join(out, MANIFEST))) return out;
  const top = await readdir(out, { withFileTypes: true });
  const only = top.length === 1 && top[0]!.isDirectory() ? path.join(out, top[0]!.name) : undefined;
  if (only && existsSync(path.join(only, MANIFEST))) return only;
  throw new EngineError("invalid_input", `${label}'s release has no ${MANIFEST} at its top`);
}

/** One hash for a folder's files and their names, so an install can be checked later. */
async function hashFolder(root: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (dir: string): Promise<string[]> => {
    const items = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) files.push(...(await walk(full)));
      else if (item.isFile()) files.push(full);
    }
    return files;
  };
  for (const file of (await walk(root)).sort()) {
    hash.update(path.relative(root, file).split(path.sep).join("/"));
    hash.update("\0");
    hash.update(await readFile(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}
