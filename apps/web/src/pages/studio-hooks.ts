// Lightweight Studio state hooks kept separate from PluginBuilder / SkillBuilder UI components so game project
// bundles can lazy-load Plugin Studio, Skill Studio, and Skill Lab without pulling their JSX or publish dialogs.
import type { EntryDescriptor, PluginLabTarget, PluginLogsEvent, ProjectChangedEvent } from "@omg/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { onNewEvents, onResync, type projectClient } from "../engine.ts";
import type { Words } from "../i18n.ts";
import type { PagePlace } from "../plugin-pages.tsx";
import { refreshProjects } from "../shell.tsx";
import type { PluginEndpointRow, PluginEndpointsSpec } from "./plugin-endpoints.tsx";
import type { Used } from "./plugin-shared.tsx";
import { shouldReloadPluginBuilder, shouldReloadPluginStudio, shouldReloadSkillStudio } from "./project-refresh.ts";
import { useCoalescedLoader } from "./use-coalesced-loader.ts";

type Client = ReturnType<typeof projectClient>;

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

export interface ValidProjectPlugin {
  folder: string;
  relative: string;
  problem?: undefined;
  name: string;
  displayName?: Words;
  version: string;
  description: Words;
  categories?: string[];
  warnings?: string[];
  icon?: string;
  keys?: Record<string, boolean>;
  keyNotes: Record<string, Words>;
  keyTitles?: Record<string, Words>;
  keyHosts: Record<string, string[]>;
  endpointsSpec?: PluginEndpointsSpec;
  endpoints?: PluginEndpointRow[];
  uses: Used[];
  programs: string[];
  pages: { id: string; place: PagePlace; title?: Words }[];
  linked: boolean;
  scope?: "studio" | "global";
  ai?: true;
  installedFrom?: string;
  revision?: number;
  entries: string[];
  descriptors?: EntryDescriptor[];
  problems: string[];
  errorCount?: number;
  historicalErrorCount?: number;
}

/** What `project_plugin` says about the project's plugin. */
export type ProjectPlugin = { folder: string; relative: string; problem: string } | ValidProjectPlugin;

export interface ProjectPluginState {
  plugin: ProjectPlugin | null | undefined;
  target?: PluginLabTarget;
  commands: EntryDescriptor[];
  lastKnownName?: string;
  linking: boolean;
  failed?: string;
  reload: () => Promise<ProjectPlugin | null | undefined>;
  link: (scope?: "studio" | "global") => Promise<void>;
}

/** Live `project_plugin` + own catalog commands + sandbox target state shared across the project workspace Dock and PluginBuilder. */
export function useProjectPlugin(client: Client, root: string, initialName?: string): ProjectPluginState {
  const [plugin, setPlugin] = useState<ProjectPlugin | null>();
  const [target, setTarget] = useState<PluginLabTarget>();
  const [commands, setCommands] = useState<EntryDescriptor[]>([]);
  const [lastKnownName, setLastKnownName] = useState<string | undefined>(initialName);
  const [linking, setLinking] = useState(false);
  const [failed, setFailed] = useState<string>();
  const loadSeq = useRef(0);
  const lastSignature = useRef<string | undefined>(undefined);
  const pluginRef = useRef<ProjectPlugin | null | undefined>(undefined);
  pluginRef.current = plugin;
  const lastKnownNameRef = useRef<string | undefined>(initialName);
  lastKnownNameRef.current = lastKnownName;

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const payload = (await client.run("project_plugin", {})).data as { plugin: ProjectPlugin | null; target?: PluginLabTarget };
      const found = payload.plugin;
      if (seq !== loadSeq.current) return undefined;
      const nextCommands =
        found && found.problem === undefined && found.linked
          ? (found.descriptors ?? (await client.catalog({ scope: "project" })).entries.filter((entry) => found.entries.includes(entry.name)))
          : [];
      if (seq !== loadSeq.current) return undefined;
      setPlugin(found);
      setTarget(payload.target);
      setCommands(nextCommands);
      setFailed(undefined);
      if (found && found.problem === undefined) {
        setLastKnownName(found.name);
        const signature = `${found.name}\0${JSON.stringify(found.displayName ?? "")}\0${JSON.stringify(found.description)}\0${found.icon ?? ""}`;
        if (lastSignature.current !== undefined && lastSignature.current !== signature) {
          void refreshProjects();
        }
        lastSignature.current = signature;
      }
      return found;
    } catch (cause) {
      if (seq === loadSeq.current) setFailed(failure(cause));
      return undefined;
    }
  }, [client]);

  const scheduleReload = useCoalescedLoader(reload);

  useEffect(() => {
    lastSignature.current = undefined;
    setPlugin(undefined);
    setTarget(undefined);
    setCommands([]);
    setLastKnownName(initialName);
    setFailed(undefined);
    scheduleReload();
    return () => {
      loadSeq.current++;
    };
  }, [scheduleReload, root]);

  const noPlugin = plugin === null;
  useEffect(() => {
    if (noPlugin) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "plugin.changed") {
        const current = pluginRef.current;
        const data = event.data as { name?: string; startup?: boolean; installed?: boolean };
        const currentName = current && current.problem === undefined ? current.name : undefined;
        if (shouldReloadPluginBuilder(data, currentName, lastKnownNameRef.current, !current || current.problem !== undefined)) {
          scheduleReload();
        }
      } else if (event.type === "plugin.logs") {
        const current = pluginRef.current;
        const data = event.data as PluginLogsEvent;
        const currentName = current && current.problem === undefined ? current.name : lastKnownNameRef.current;
        if (currentName && data.plugin === currentName) {
          setPlugin((prev) =>
            prev && prev.problem === undefined && prev.name === data.plugin
              ? { ...prev, revision: data.revision, errorCount: data.errorCount, historicalErrorCount: data.historicalErrorCount }
              : prev,
          );
        }
      } else if (event.type === "project.changed") {
        const data = event.data as ProjectChangedEvent;
        const current = pluginRef.current;
        if (data.project === root && shouldReloadPluginStudio(data, current?.relative)) scheduleReload();
      } else if (event.type === "chat.status") {
        const data = event.data as { project?: string; status?: string };
        if (data.project === root && data.status === "idle") scheduleReload();
      }
    });
    const stopResync = onResync(() => {
      scheduleReload();
    });
    return () => {
      stopEvents();
      stopResync();
    };
  }, [noPlugin, scheduleReload, root]);

  const link = useCallback(
    async (scope: "studio" | "global" = "studio") => {
      if (!plugin || plugin.problem !== undefined || linking) return;
      setLinking(true);
      setFailed(undefined);
      try {
        await client.run("plugin_dev", { folder: plugin.folder, ...(scope === "studio" ? { studio: true } : {}) }, { yes: true });
        await reload();
      } catch (cause) {
        const message = failure(cause);
        setFailed(message);
        throw new Error(message);
      } finally {
        setLinking(false);
      }
    },
    [client, linking, plugin, reload],
  );

  return { plugin, target, commands, lastKnownName, linking, failed, reload, link };
}

export interface SkillLabCase {
  id: string;
  prompt: string;
  mode: "natural" | "direct";
  skill?: string;
  note?: string;
}

export interface StudioSkill {
  name: string;
  folder: string;
  relative: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  categories?: string[];
  displayVersion?: string;
  cover?: string;
  coverVersion?: string;
  descriptionChars: number;
  estimatedTokens: number;
  bodyTokens: number;
  files: number;
  bytes: number;
  scripts: boolean;
  errors: string[];
  warnings: string[];
  linked: boolean;
  mode: "always" | "on-demand";
  installedFrom?: string;
  filesList: string[];
  readableReadmes?: string[];
}

export interface ProjectSkillStudio {
  folder: string;
  relative: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  skills: StudioSkill[];
  collection?: { repository?: string; title?: string; description?: string; skills?: string[] };
  labCases: SkillLabCase[];
  sandbox: { files: number; hasGame: boolean };
}

export interface ProjectSkillState {
  studio: ProjectSkillStudio | null | undefined;
  linking: boolean;
  failed?: string;
  reload: () => Promise<ProjectSkillStudio | null | undefined>;
  link: (mode?: "always" | "on-demand") => Promise<void>;
}

/** Live `project_skill` state shared across Skill Studio's Dock, SkillBuilder, and SkillLab. */
export function useProjectSkill(client: Client, root: string, active: boolean): ProjectSkillState {
  const [studio, setStudio] = useState<ProjectSkillStudio | null>();
  const [linking, setLinking] = useState(false);
  const [failed, setFailed] = useState<string>();
  const loadSeq = useRef(0);
  const lastSignature = useRef<string | undefined>(undefined);
  const studioRef = useRef<ProjectSkillStudio | null | undefined>(undefined);
  studioRef.current = studio;

  const reload = useCallback(async () => {
    if (!active) return null;
    const seq = ++loadSeq.current;
    try {
      const found = ((await client.run("project_skill", {})).data as { studio: ProjectSkillStudio | null }).studio;
      if (seq !== loadSeq.current) return undefined;
      setStudio(found);
      setFailed(undefined);
      if (found) {
        const signature = found.skills
          .map(
            (s) =>
              `${s.name}\0${s.description}\0${JSON.stringify(s.displayName ?? "")}\0${JSON.stringify(s.summary ?? "")}\0${s.cover ?? ""}\0${s.coverVersion ?? ""}\0${(s.categories ?? []).join(",")}\0${s.linked ? "1" : "0"}`,
          )
          .join("\n");
        if (lastSignature.current !== undefined && lastSignature.current !== signature) {
          void refreshProjects();
        }
        lastSignature.current = signature;
      }
      return found;
    } catch (cause) {
      if (seq === loadSeq.current) setFailed(failure(cause));
      return undefined;
    }
  }, [active, client]);

  const scheduleReload = useCoalescedLoader(reload);

  useEffect(() => {
    lastSignature.current = undefined;
    setStudio(active ? undefined : null);
    setFailed(undefined);
    if (active) scheduleReload();
    return () => {
      loadSeq.current++;
    };
  }, [active, scheduleReload, root]);

  useEffect(() => {
    if (!active) return;
    const stopEvents = onNewEvents((event) => {
      if (event.type === "skills.changed") {
        const data = event.data as { project?: string };
        if (!data.project || data.project === root) scheduleReload();
      } else if (event.type === "project.changed") {
        const data = event.data as ProjectChangedEvent;
        if (data.project === root && shouldReloadSkillStudio(data, studioRef.current?.relative)) scheduleReload();
      } else if (event.type === "chat.status") {
        const data = event.data as { project?: string; status?: string };
        if (data.project === root && data.status === "idle") scheduleReload();
      }
    });
    const stopResync = onResync(() => {
      scheduleReload();
    });
    return () => {
      stopEvents();
      stopResync();
    };
  }, [active, scheduleReload, root]);

  const link = useCallback(
    async (mode: "always" | "on-demand" = "on-demand") => {
      if (!studio || linking) return;
      setLinking(true);
      setFailed(undefined);
      try {
        await client.run("skill_dev", { folder: studio.folder, replace: true, mode }, { yes: true });
        await reload();
      } catch (cause) {
        const message = failure(cause);
        setFailed(message);
        throw new Error(message);
      } finally {
        setLinking(false);
      }
    },
    [client, linking, reload, studio],
  );

  return { studio, linking, failed, reload, link };
}
