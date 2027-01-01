// The model picker, as OhMyGame's (model-selector.tsx): the composer's button shows the model's mark, its name and how
// hard it thinks; it opens a small card (thinking, the last few models used) that becomes every model, grouped by
// where it comes from, when you browse or type. Claude Code's and Codex's models are each one group under the agent's
// logo; Pi's are grouped by the company in their id (`openai/gpt-…`). Choosing a model of another agent changes the
// agent too, so a new chat (and a new project's first message) offers every ready agent's models in one list.
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EngineClient } from "@omg/client";
import type { ChatModel, ChatModelSpeed, RelayModelHealth } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { onNewEvents, onResync } from "../engine.ts";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Bolt, BoltBold, Check, ChevronDown, ChevronLeft, ChevronRight, Plug, Search, Settings } from "../icons.ts";
import { AGGREGATOR_PROVIDERS, displayModelName, modelIconProvider, providerLabel } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import { openPlansDialog } from "../relay-store.ts";
import { Badge, Button, IconButton, scrollAffects, SegmentedControl } from "../ui/index.ts";
import { keepChoice } from "../choices.ts";
import { useUser } from "./account.tsx";

/** A model as the picker lists it: which agent runs it, and the group it is listed under. */
export interface PickerModel {
  agent: string;
  id: string;
  title: string;
  /** Where an agent that serves several providers' models gets it (OpenCode's provider), shown beside its title. */
  source?: string;
  /** Its group: the agent's name, or for Pi the company in its id. */
  group: string;
  groupName: string;
  efforts?: string[];
  defaultEffort?: string;
  speeds?: ChatModelSpeed[];
  defaultSpeed?: string;
  multiplier?: number;
  health?: RelayModelHealth;
  routable?: boolean;
  vendor?: string;
  /** True when synthesized by `pickerFallback` before the agent's model catalog has loaded. */
  fallback?: true;
}

/** An agent's models as the picker lists them. */
export function pickerModels(agent: { name: string; title: string }, models: readonly ChatModel[]): PickerModel[] {
  return models.map((model) => {
    const slash = model.id.indexOf("/");
    const company = agent.name === "pi" && slash > 0 ? model.id.slice(0, slash) : undefined;
    const group = company ?? agent.name;
    // OpenCode titles a namespaced model `<provider> / <name>`: the name, and the provider beside it.
    const split = !company && slash > 0 ? model.title.indexOf(" / ") : -1;
    const rawTitle = split > 0 ? model.title.slice(split + 3) : model.title;
    const source =
      split > 0
        ? model.title.slice(0, split)
        : !company && model.id.startsWith("ohmygame/")
          ? (model.description ?? "OhMyGame")
          : undefined;
    return {
      agent: agent.name,
      id: model.id,
      title: displayModelName(rawTitle, { provider: group, modelId: model.id }),
      ...(source ? { source } : {}),
      group,
      groupName: company ? providerLabel(company) : agent.title,
      ...(model.efforts ? { efforts: model.efforts } : {}),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      ...(model.speeds?.length ? { speeds: model.speeds } : {}),
      ...(model.defaultSpeed ? { defaultSpeed: model.defaultSpeed } : {}),
      ...(model.multiplier !== undefined ? { multiplier: model.multiplier } : {}),
      ...(model.health ? { health: model.health } : {}),
      ...(model.routable !== undefined ? { routable: model.routable } : {}),
      ...(model.vendor ? { vendor: model.vendor } : {}),
    };
  });
}

/** Placeholder picker value for an agent/model before its full model list has loaded. */
export function pickerFallback(agent: string, agentTitle: string, model?: string): PickerModel {
  if (!model) return { agent, id: "", title: agentTitle, group: agent, groupName: agentTitle, fallback: true };
  return { ...pickerModels({ name: agent, title: agentTitle }, [{ id: model, title: model }])[0]!, fallback: true };
}

const EFFORT_LABELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/** An effort level in the page's language; one it doesn't know, as the agent says it. */
export function effortLabel(level: string): string {
  if (level === "none") return t("effort.off");
  if (level === "default") return t("effort.default");
  return EFFORT_LABELS.has(level) ? t(`effort.${level}`) : level;
}

/** A speed tier's display label in the page's language; unknown tiers keep the agent's own name. */
function speedLabel(tier: ChatModelSpeed): string {
  const id = tier.id.toLowerCase();
  const label = tier.label.toLowerCase();
  if (id === "priority" || id === "fast" || label === "fast") return t("modelSelector.fast");
  if (id === "ultrafast" || id === "ultra_fast" || id === "ultra-fast" || label === "ultra fast") return t("modelSelector.ultraFast");
  return tier.label;
}

const isUltraSpeed = (id: string) => /ultra/i.test(id);

/** Returns `speed` only when `model` still accepts it (`"standard"` overrides a fast default). */
export function validSpeed(model: Pick<ChatModel, "speeds" | "defaultSpeed"> | undefined, speed: string | undefined): string | undefined {
  if (!speed || !model) return speed;
  if (speed === "standard") return model.defaultSpeed ? "standard" : undefined;
  return model.speeds?.some((tier) => tier.id === speed) ? speed : undefined;
}

const RECENTS_KEY = "ohmygame:model-recents";
/** Recent models the card offers besides the current one. */
const RECENT_ROWS = 3;

export interface Recent {
  agent: string;
  id: string;
  effort?: string;
  speed?: string;
}

function loadRecents(): Recent[] {
  try {
    const saved = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "[]") as unknown;
    return Array.isArray(saved) ? saved.filter((entry): entry is Recent => typeof entry?.agent === "string" && typeof entry?.id === "string") : [];
  } catch {
    return [];
  }
}

/** The models just used first, each once. */
function remember(entries: Recent[]): void {
  try {
    const kept = [...entries, ...loadRecents()].filter((entry, index, all) => all.findIndex((other) => other.agent === entry.agent && other.id === entry.id) === index);
    keepChoice(RECENTS_KEY, JSON.stringify(kept.slice(0, 8)));
  } catch {
    // Only the card's shortcuts are lost.
  }
}

/**
 * What a new chat starts on: the model chosen last of an agent in `ready`, while the agent's list (once read) still
 * has it, at the level and speed it still offers. None such: the engine's default agent, on its own model.
 */
export function lastModel(ready: readonly string[], models: Record<string, ChatModel[] | "loading" | "failed">): Recent | undefined {
  for (const entry of loadRecents()) {
    if (!ready.includes(entry.agent)) continue;
    const list = models[entry.agent];
    if (!Array.isArray(list)) return entry;
    const model = list.find((each) => each.id === entry.id);
    if (!model) continue;
    const speed = validSpeed(model, entry.speed);
    return { agent: entry.agent, id: entry.id, ...(entry.effort && model.efforts?.includes(entry.effort) ? { effort: entry.effort } : {}), ...(speed ? { speed } : {}) };
  }
  return undefined;
}

const MODELS_KEY_PREFIX = "ohmygame:agent-models:";

function modelsCacheKey(scope: string): string {
  return `${MODELS_KEY_PREFIX}${scope}`;
}

function storedModels(scope: string): Record<string, ChatModel[]> {
  try {
    const saved = JSON.parse(localStorage.getItem(modelsCacheKey(scope)) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(saved).filter(
        (entry): entry is [string, ChatModel[]] =>
          Array.isArray(entry[1]) && entry[1].length > 0 && entry[1].every((model) => typeof model?.id === "string" && typeof model?.title === "string"),
      ),
    );
  } catch {
    return {};
  }
}

/** Drops cached model lists for removed, disabled, or hidden agents from localStorage. */
export function removeStoredModels(scope: string, agents: readonly string[]): void {
  if (!agents.length) return;
  try {
    const cached = storedModels(scope);
    let changed = false;
    for (const agent of agents) {
      if (agent in cached) {
        delete cached[agent];
        changed = true;
      }
    }
    if (changed) localStorage.setItem(modelsCacheKey(scope), JSON.stringify(cached));
  } catch {
    // Best-effort cache cleanup.
  }
}

/** Retains only cached model lists belonging to `allowed` agents in localStorage. */
export function retainStoredModels(scope: string, allowed: ReadonlySet<string>): void {
  try {
    const cached = storedModels(scope);
    const stale = Object.keys(cached).filter((agent) => !allowed.has(agent));
    if (stale.length) removeStoredModels(scope, stale);
  } catch {
    // Best-effort cache cleanup.
  }
}

/**
 * Each agent's models, scoped in localStorage by signed-in account ID so switching accounts never flashes
 * another account's models. When `visibleAgents` is supplied (once the engine's agent list loads), any
 * hidden, disabled, or removed agent is untracked, aborted, and evicted from memory and localStorage.
 */
export function useAgentModels(client: Pick<EngineClient, "run">, visibleAgents?: readonly string[]) {
  const user = useUser();
  const scope = user?.id ?? "anon";
  const scopeRef = useRef(scope);
  const visibleRef = useRef<ReadonlySet<string> | undefined>(undefined);
  visibleRef.current = visibleAgents ? new Set(visibleAgents) : undefined;
  const [models, setModels] = useState<Record<string, ChatModel[] | "loading" | "failed">>(() => storedModels(scope));
  const asked = useRef(new Set<string>());
  // Seed tracked with warm-cached agents so SSE invalidations and reconnect resyncs refresh them even before the picker opens.
  const tracked = useRef(new Set<string>(Object.keys(models)));
  const failedAgents = useRef(new Set<string>());
  const retryRefresh = useRef(new Set<string>());
  const dirtyAgents = useRef(new Set<string>());
  const seq = useRef(new Map<string, number>());
  const controllers = useRef(new Map<string, AbortController>());

  const evict = useCallback((agents: readonly string[]) => {
    if (!agents.length) return;
    for (const agent of agents) {
      tracked.current.delete(agent);
      asked.current.delete(agent);
      failedAgents.current.delete(agent);
      retryRefresh.current.delete(agent);
      dirtyAgents.current.delete(agent);
      seq.current.set(agent, (seq.current.get(agent) ?? 0) + 1);
      controllers.current.get(agent)?.abort();
      controllers.current.delete(agent);
    }
    setModels((known) => {
      const stale = agents.filter((agent) => agent in known);
      if (!stale.length) return known;
      const next = { ...known };
      for (const agent of stale) delete next[agent];
      return next;
    });
    removeStoredModels(scopeRef.current, agents);
  }, []);

  const load = useCallback(
    (agents: readonly string[]) => {
      const currentScope = scopeRef.current;
      for (const agent of agents) {
        if (visibleRef.current && !visibleRef.current.has(agent)) continue;
        tracked.current.add(agent);
        if (asked.current.has(agent) || controllers.current.has(agent)) continue;
        const shouldRefresh = retryRefresh.current.delete(agent);
        asked.current.add(agent);
        failedAgents.current.delete(agent);
        const controller = new AbortController();
        controllers.current.set(agent, controller);
        const token = (seq.current.get(agent) ?? 0) + 1;
        seq.current.set(agent, token);
        setModels((known) => (Array.isArray(known[agent]) ? known : { ...known, [agent]: "loading" }));
        client.run("chat_models", { agent, ...(shouldRefresh ? { refresh: true } : {}) }, { signal: controller.signal }).then(
          (result) => {
            if (seq.current.get(agent) !== token || scopeRef.current !== currentScope) return;
            controllers.current.delete(agent);
            const list = (result.data as { models: ChatModel[] }).models;
            if (!list.length) {
              asked.current.delete(agent);
              retryRefresh.current.add(agent);
              removeStoredModels(currentScope, [agent]);
            } else {
              try {
                localStorage.setItem(modelsCacheKey(currentScope), JSON.stringify({ ...storedModels(currentScope), [agent]: list }));
              } catch {
                // Only the names shown before the menu opens are lost.
              }
            }
            setModels((known) => ({ ...known, [agent]: list }));
            if (dirtyAgents.current.delete(agent)) {
              asked.current.delete(agent);
              load([agent]);
            }
          },
          () => {
            if (seq.current.get(agent) !== token || scopeRef.current !== currentScope) return;
            controllers.current.delete(agent);
            asked.current.delete(agent);
            retryRefresh.current.add(agent);
            if (dirtyAgents.current.delete(agent)) {
              load([agent]);
              return;
            }
            failedAgents.current.add(agent);
            setModels((known) => (Array.isArray(known[agent]) ? known : { ...known, [agent]: "failed" }));
          },
        );
      }
    },
    [client],
  );

  useEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    asked.current.clear();
    failedAgents.current.clear();
    retryRefresh.current.clear();
    dirtyAgents.current.clear();
    seq.current.clear();
    const initial = storedModels(scope);
    const allowed = visibleRef.current;
    if (allowed) {
      retainStoredModels(scope, allowed);
      for (const agent of Object.keys(initial)) if (!allowed.has(agent)) delete initial[agent];
    }
    for (const agent of Object.keys(initial)) tracked.current.add(agent);
    setModels(initial);
    const toReload = [...tracked.current].filter((agent) => !allowed || allowed.has(agent));
    if (toReload.length) load(toReload);
  }, [scope, load]);

  // Authoritative reconciliation: evict hidden, disabled, or removed agents even when toggled on another page.
  const visibleKey = visibleAgents ? visibleAgents.join("\0") : undefined;
  useEffect(() => {
    if (visibleKey === undefined) return;
    const allowed = new Set(visibleKey ? visibleKey.split("\0") : []);
    const stale = new Set<string>();
    for (const agent of tracked.current) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of asked.current) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of failedAgents.current) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of retryRefresh.current) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of dirtyAgents.current) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of controllers.current.keys()) if (!allowed.has(agent)) stale.add(agent);
    for (const agent of Object.keys(storedModels(scopeRef.current))) if (!allowed.has(agent)) stale.add(agent);
    evict([...stale]);
    setModels((known) => {
      const extra = Object.keys(known).filter((agent) => !allowed.has(agent));
      if (!extra.length) return known;
      const next = { ...known };
      for (const agent of extra) delete next[agent];
      return next;
    });
  }, [visibleKey, evict]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let invalidateAll = false;
    const pendingAgents = new Set<string>();
    const flush = () => {
      timer = undefined;
      const candidates = (invalidateAll ? [...tracked.current] : [...pendingAgents].filter((agent) => tracked.current.has(agent))).filter(
        (agent) => !failedAgents.current.has(agent),
      );
      invalidateAll = false;
      pendingAgents.clear();
      const targets: string[] = [];
      for (const agent of candidates) {
        if (controllers.current.has(agent)) dirtyAgents.current.add(agent);
        else targets.push(agent);
      }
      if (!targets.length) return;
      for (const agent of targets) asked.current.delete(agent);
      load(targets);
    };
    const schedule = (only?: string) => {
      if (only) pendingAgents.add(only);
      else invalidateAll = true;
      clearTimeout(timer);
      timer = setTimeout(flush, 50);
    };
    const stopEvents = onNewEvents((event) => {
      if (event.type === "providers.changed") {
        const data = event.data as { setting?: string; project?: string; provider?: string } | undefined;
        if (data?.setting || data?.project) return;
        const only = data?.provider === "pi-catalog" ? "pi" : undefined;
        if (only) failedAgents.current.delete(only);
        else failedAgents.current.clear();
        schedule(only);
        return;
      }
      if (event.type === "account.changed" || event.type === "relay.catalog.changed") {
        failedAgents.current.clear();
        schedule();
        return;
      }
      if (event.type === "relay.health.changed") {
        schedule();
        return;
      }
      if (event.type === "plugin.changed" && !(event.data as { startup?: boolean })?.startup) {
        const data = event.data as { removed?: boolean; enabled?: boolean; agents?: string[] } | undefined;
        if ((data?.removed || data?.enabled === false) && data.agents?.length) evict(data.agents);
        schedule();
      }
    });
    const stopResync = onResync(() => {
      failedAgents.current.clear();
      schedule();
    });
    return () => {
      stopEvents();
      stopResync();
      clearTimeout(timer);
      const aborted: string[] = [];
      for (const [agent, controller] of controllers.current) {
        seq.current.set(agent, (seq.current.get(agent) ?? 0) + 1);
        asked.current.delete(agent);
        controller.abort();
        aborted.push(agent);
      }
      controllers.current.clear();
      if (aborted.length) {
        setModels((known) => {
          const stuck = aborted.filter((agent) => known[agent] === "loading");
          if (!stuck.length) return known;
          const next = { ...known };
          for (const agent of stuck) delete next[agent];
          return next;
        });
      }
    };
  }, [load, evict]);
  return { models, load };
}

const same = (a: { agent: string; id: string }, b: { agent: string; id: string } | undefined) => !!b && a.agent === b.agent && a.id === b.id;

/** Every word has to match, so "openrouter deepseek" finds that company's DeepSeek models. */
function filterModels(models: PickerModel[], query: string): PickerModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((model) => {
    const text = `${model.title} ${model.source ?? ""} ${model.id} ${model.groupName}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

const groupKeyOf = (model: Pick<PickerModel, "agent" | "group">) => `${model.agent === "pi" ? "pi" : "agent"}:${model.group}`;

function grouped(models: PickerModel[]): { key: string; group: string; groupName: string; models: PickerModel[] }[] {
  const groups = new Map<string, { key: string; group: string; groupName: string; models: PickerModel[] }>();
  for (const model of models) {
    const key = groupKeyOf(model);
    const group = groups.get(key);
    if (group) group.models.push(model);
    else groups.set(key, { key, group: model.group, groupName: model.groupName, models: [model] });
  }
  return [...groups.values()];
}

/**
 * `models`: undefined while asked for; `value`: the model chosen, or the agent's own when none is; `effort`: the level
 * chosen, undefined for the model's own. `onPick` gets the level it was last used at, when it still offers it.
 */
export function ModelPicker({
  models,
  failed = false,
  value,
  valueAgentListed = true,
  effort,
  speed,
  placement = "above",
  disabled = false,
  extra,
  onOpen,
  onPick,
  onEffort,
  onSpeed,
}: {
  models: PickerModel[] | undefined;
  failed?: boolean;
  value: PickerModel | undefined;
  /** False when `value` belongs to a hidden/unlisted agent so its omitted models aren't misread as an unentitled OhMyGame model. */
  valueAgentListed?: boolean;
  effort: string | undefined;
  speed?: string;
  placement?: "above" | "below";
  disabled?: boolean;
  /** Below the card: the agent's subscription windows. */
  extra?: ReactNode;
  onOpen?: () => void;
  onPick: (model: PickerModel, effort?: string, speed?: string) => void;
  onEffort: (level: string) => void;
  onSpeed?: (speed: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // It opens as a card; browsing or typing shows every model in the same popup.
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState<string>();
  // The row the arrow keys point at while the search box keeps focus; -1 is none.
  const [active, setActive] = useState(-1);
  const [recents, setRecents] = useState<Recent[]>([]);
  const [position, setPosition] = useState<{ top: number; left: number }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();
  // Freeze row ordering while `open === true` so background SWR refreshes update badges in place without mid-hover jumps.
  const frozenOrder = useRef<string[] | undefined>(undefined);
  const rawAll = models ?? [];
  const all = (() => {
    if (!open || !frozenOrder.current?.length) return rawAll;
    const byKey = new Map(rawAll.map((m) => [`${m.agent}\0${m.id}`, m]));
    const ordered: PickerModel[] = [];
    for (const key of frozenOrder.current) {
      const found = byKey.get(key);
      if (found) {
        ordered.push(found);
        byKey.delete(key);
      }
    }
    for (const remaining of byKey.values()) ordered.push(remaining);
    return ordered;
  })();
  const status = failed ? "error" : models ? "ready" : "loading";
  const canSelect = all.length > 0;
  // Distinguish genuinely removed/unentitled OhMyGame models from temporarily unavailable upstream routes or hidden agents.
  const isRemovedOhMyGame = Boolean(
    status === "ready" &&
      valueAgentListed &&
      value &&
      value.id &&
      value.id.startsWith("ohmygame/") &&
      !all.some((each) => same(each, value)),
  );
  const isTemporarilyUnavailable = Boolean(
    status === "ready" &&
      value &&
      value.id &&
      value.id.startsWith("ohmygame/") &&
      !isRemovedOhMyGame &&
      (value.routable === false || value.health === "unavailable"),
  );
  const recommendedSwitch =
    isRemovedOhMyGame || isTemporarilyUnavailable ? all.find((each) => each.routable !== false && each.health !== "unavailable") : undefined;
  const levels = value?.efforts ?? [];
  const level = effort ?? value?.defaultEffort;
  const speeds = value?.speeds ?? [];
  const effectiveSpeed = speed === "standard" ? undefined : (speed ?? value?.defaultSpeed);
  const activeSpeed = effectiveSpeed ? speeds.find((tier) => tier.id === effectiveSpeed) : undefined;
  const listing = browsing || query !== "";
  /** A remembered level counts only while the model still offers it. */
  const offered = (model: PickerModel, remembered: string | undefined) => (remembered && model.efforts?.includes(remembered) ? remembered : undefined);
  /** A remembered speed counts while the model still offers it (or `"standard"` to override a fast default). */
  const offeredSpeed = (model: PickerModel, remembered: string | undefined) => validSpeed(model, remembered);
  const recentRows =
    open && canSelect && !listing
      ? recents
          .flatMap((entry) => {
            const model = same(entry, value) ? undefined : all.find((each) => same(each, entry));
            if (!model) return [];
            const rememberedSpeed = offeredSpeed(model, entry.speed);
            const shownSpeedId = rememberedSpeed === "standard" ? undefined : (rememberedSpeed ?? model.defaultSpeed);
            const speedTier = shownSpeedId ? model.speeds?.find((tier) => tier.id === shownSpeedId) : undefined;
            return [{ model, effort: offered(model, entry.effort), speed: rememberedSpeed, speedTier }];
          })
          .slice(0, RECENT_ROWS)
      : [];
  const multiGroup = new Set(all.map(groupKeyOf)).size > 1;
  const groups = grouped(open && listing ? (query.trim() ? filterModels(all, query) : groupFilter ? all.filter((model) => groupKeyOf(model) === groupFilter) : all) : []);
  const listed = groups.flatMap((group) => group.models);
  const tabs = open && listing ? grouped(all) : [];
  const rowCount = listing ? listed.length : canSelect ? recentRows.length + 1 : 0;
  // The gear manages where the models shown come from: the browsed tab's agent, else the current model's. Pi's come
  // from providers; another agent's, from its own settings.
  const managed = (listing && !query.trim() && groupFilter ? all.find((model) => groupKeyOf(model) === groupFilter) : undefined) ?? value;
  const manageAgent = managed && managed.agent !== "pi" ? managed : undefined;
  const manageLabel = manageAgent ? t("settings.agentManage", { name: manageAgent.groupName }) : t("modelSelector.manage");
  const rowId = (index: number) => `${menuId}-row-${index}`;
  const unavailable = status === "loading" ? t("modelSelector.loading") : status === "error" ? t("modelSelector.error") : t("modelSelector.none");

  function close(restoreFocus = false): void {
    frozenOrder.current = undefined;
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  function toggle(): void {
    if (open) return close();
    frozenOrder.current = rawAll.map((m) => `${m.agent}\0${m.id}`);
    onOpen?.();
    setQuery("");
    setBrowsing(false);
    setGroupFilter(undefined);
    setActive(-1);
    setRecents(loadRecents());
    setPosition(undefined);
    setOpen(true);
  }

  function backToCard(): void {
    setBrowsing(false);
    setQuery("");
    setGroupFilter(undefined);
    setActive(-1);
    search.current?.focus();
  }

  function browse(group?: string): void {
    setGroupFilter(group);
    setQuery("");
    setBrowsing(true);
    setActive(-1);
    search.current?.focus();
  }

  const currentEntry = (override: { effort?: string; speed?: string } = { effort, speed }): Recent[] =>
    value ? [{ agent: value.agent, id: value.id, ...(override.effort ? { effort: override.effort } : {}), ...(override.speed ? { speed: override.speed } : {}) }] : [];

  /** A model comes back at the level and speed it was last used at; the one it replaces is remembered with its own. */
  function select(model: PickerModel, last = recents.find((entry) => same(entry, model))): void {
    if (!same(model, value)) {
      const rememberedEffort = offered(model, last?.effort);
      const rememberedSpeed = offeredSpeed(model, last?.speed);
      remember([
        { agent: model.agent, id: model.id, ...(rememberedEffort ? { effort: rememberedEffort } : {}), ...(rememberedSpeed ? { speed: rememberedSpeed } : {}) },
        ...currentEntry(),
      ]);
      onPick(model, rememberedEffort, rememberedSpeed);
    }
    close(true);
  }

  function selectLevel(next: string): void {
    const chosen = next === "default" ? undefined : next;
    if (chosen !== level) {
      const stored = next === "default" || next === value?.defaultEffort ? undefined : next;
      remember(currentEntry({ effort: stored, speed }));
      onEffort(next);
    }
    close(true);
  }

  function selectSpeed(next: string | undefined): void {
    if (activeSpeed?.id !== next) {
      const stored = next === value?.defaultSpeed ? undefined : (next ?? "standard");
      const wire = next === value?.defaultSpeed ? "default" : (next ?? "standard");
      remember(currentEntry({ effort, speed: stored }));
      onSpeed?.(wire);
    }
    close(true);
  }

  function chooseRow(index: number): void {
    if (listing) {
      const model = listed[index];
      if (model) select(model);
      return;
    }
    const recent = recentRows[index];
    if (recent) select(recent.model, { agent: recent.model.agent, id: recent.model.id, effort: recent.effort, speed: recent.speed });
    else if (canSelect) browse();
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (isComposing(event)) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rowCount) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => (index < 0 ? (step > 0 ? 0 : rowCount - 1) : (index + step + rowCount) % rowCount));
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      // On the card, Enter with nothing highlighted opens the list.
      if (active >= 0 || !listing) chooseRow(active >= 0 ? active : recentRows.length);
    } else if (event.key === "Backspace" && browsing && query === "") {
      event.preventDefault();
      backToCard();
    }
  }

  const onEscapeRef = useRef<() => void>(undefined!);
  onEscapeRef.current = () => {
    if (listing) backToCard();
    else close(Boolean(popover.current?.contains(document.activeElement) || trigger.current?.contains(document.activeElement)));
  };

  // Beside the button, its right edges lined up, above or below as asked and flipped when there's no room.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const el = popover.current;
      if (!anchor || !el) return;
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const above = anchor.top - height - 6;
      const below = anchor.bottom + 6;
      const fitsBelow = below + height <= innerHeight - 8;
      const top = placement === "above" ? (above >= 8 || !fitsBelow ? above : below) : fitsBelow || above < 8 ? below : above;
      const nextTop = Math.min(Math.max(8, top), innerHeight - height - 8);
      const nextLeft = Math.min(Math.max(8, anchor.right - width), innerWidth - width - 8);
      setPosition((prev) => (prev && prev.top === nextTop && prev.left === nextLeft ? prev : { top: nextTop, left: nextLeft }));
    };
    const onScroll = (event: Event) => {
      if (scrollAffects(event.target, trigger.current)) place();
    };
    place();
    addEventListener("resize", place);
    addEventListener("scroll", onScroll, true);
    const resized = new ResizeObserver(place);
    if (popover.current) resized.observe(popover.current);
    return () => {
      removeEventListener("resize", place);
      removeEventListener("scroll", onScroll, true);
      resized.disconnect();
    };
    // The card and the list have their own heights, so it anchors again.
  }, [open, listing, placement, models]);

  useEffect(() => {
    if (open && position && !matchMedia("(pointer: coarse)").matches) search.current?.focus();
  }, [open, position !== undefined]);

  useEffect(() => {
    if (active >= 0) list.current?.querySelector(`[data-row="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (trigger.current?.contains(target) || popover.current?.contains(target))) return;
      if (target instanceof Element && target.classList.contains("ui-backdrop")) event.stopPropagation();
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onEscapeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => setOpen(false), [disabled]);

  const settings = (section: string) => {
    close();
    navigate(`/settings/${section}`);
  };

  const row = (index: number, content: ReactNode, extraProps: { className?: string; title?: string; selected?: boolean } = {}) => (
    <button
      key={index}
      id={rowId(index)}
      data-row={index}
      className={`model-picker-item${extraProps.className ? ` ${extraProps.className}` : ""}${index === active ? " is-active" : ""}`}
      type="button"
      role="option"
      aria-selected={index === active}
      aria-checked={extraProps.selected}
      title={extraProps.title}
      onPointerMove={() => index !== active && setActive(index)}
      onClick={() => chooseRow(index)}
    >
      {content}
    </button>
  );

  // With nothing to choose from, the button leads to where models are connected.
  if (status === "ready" && !all.length && !value && !disabled) {
    return (
      <div className="model-selector">
        <button className="model-selector-trigger model-selector-connect" type="button" onClick={() => settings("providers")}>
          <Plug aria-hidden="true" size="sm" />
          <span className="model-selector-name">{t("modelSelector.connect")}</span>
        </button>
      </div>
    );
  }

  const levelText = (levels.length > 1 || (value?.fallback && effort)) && level ? effortLabel(level) : undefined;
  const speedText = activeSpeed ? speedLabel(activeSpeed) : undefined;
  const onlySpeed = speeds.length === 1 ? speeds[0] : undefined;
  const fastHint = onlySpeed?.description ? `${speedLabel(onlySpeed)}: ${onlySpeed.description}` : t("modelSelector.fastHint");
  const fastButton =
    onlySpeed && onSpeed ? (
      <IconButton size="sm" className="model-picker-fast" label={fastHint} active={Boolean(activeSpeed)} onClick={() => selectSpeed(activeSpeed ? undefined : onlySpeed.id)}>
        {activeSpeed ? <BoltBold size="sm" /> : <Bolt size="sm" />}
      </IconButton>
    ) : null;
  const triggerDescription = [levelText ? t("modelSelector.reasoning", { level: levelText }) : "", speedText ?? ""].filter(Boolean).join(", ") || undefined;
  const triggerTitle = value ? [value.title, value.source, levelText, speedText].filter(Boolean).join(" · ") : unavailable;
  const effortOptions = levels.map((each) => ({ value: each, label: effortLabel(each) }));
  if (!value?.defaultEffort) effortOptions.unshift({ value: "default", label: t("effort.default") });
  const stackThinking = effortOptions.length >= 4;
  return (
    <div className="model-selector">
      <button
        ref={trigger}
        className="model-selector-trigger"
        type="button"
        title={triggerTitle}
        aria-label={t("modelSelector.model")}
        aria-description={triggerDescription}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={toggle}
      >
        {value ? <ProviderMark provider={value.group} model={value.id} name={value.groupName} /> : null}
        <span className="model-selector-name">{value?.title ?? unavailable}</span>
        {isRemovedOhMyGame || isTemporarilyUnavailable ? (
          <Badge tone="danger">{t("settings.healthUnavailable")}</Badge>
        ) : value?.health === "degraded" ? (
          <Badge tone="warning">{t("settings.healthDegraded")}</Badge>
        ) : null}
        {levelText ? <span className="model-selector-reasoning-value">{levelText}</span> : null}
        {activeSpeed ? <BoltBold className={`model-selector-fast${isUltraSpeed(activeSpeed.id) ? " is-ultra" : ""}`} aria-hidden="true" size="sm" /> : null}
        <ChevronDown className="model-selector-caret" aria-hidden="true" size="sm" />
      </button>

      {open
        ? createPortal(
            <div
              className={`model-picker${listing ? " is-listing" : ""}`}
              ref={popover}
              id={menuId}
              role="dialog"
              aria-label={t("modelSelector.model")}
              style={position ?? { top: 0, left: 0, visibility: "hidden" }}
            >
              <div className="model-picker-head">
                {listing ? (
                  <button className="model-picker-icon model-picker-back" type="button" aria-label={t("modelSelector.back")} title={t("modelSelector.back")} onClick={backToCard}>
                    <ChevronLeft aria-hidden="true" size="sm" />
                  </button>
                ) : null}
                <div className="model-picker-search">
                  <Search size="sm" aria-hidden="true" />
                  <input
                    ref={search}
                    value={query}
                    placeholder={t("models.search")}
                    aria-label={t("models.search")}
                    role="combobox"
                    aria-expanded={rowCount > 0}
                    aria-controls={`${menuId}-rows`}
                    aria-autocomplete="list"
                    aria-activedescendant={active >= 0 && active < rowCount ? rowId(active) : undefined}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      // Enter takes the first match.
                      setActive(event.target.value.trim() ? 0 : -1);
                    }}
                    onKeyDown={onSearchKeyDown}
                  />
                  <button className="model-picker-icon" type="button" aria-label={manageLabel} title={manageLabel} onClick={() => settings(manageAgent ? `agents/${encodeURIComponent(manageAgent.agent)}` : "providers")}>
                    <Settings aria-hidden="true" size="sm" />
                  </button>
                </div>
              </div>
              {listing ? (
                <>
                  {tabs.length > 1 ? (
                    <div className={`model-picker-tabs${query.trim() ? " is-searching" : ""}`} role="tablist" aria-label={t("modelSelector.providers")}>
                      <button type="button" role="tab" aria-selected={!query.trim() && !groupFilter} onClick={() => browse()}>
                        {t("modelSelector.allProviders")}
                      </button>
                      {tabs.map((group) => {
                        const selected = !query.trim() && groupFilter === group.key;
                        return (
                          <button key={group.key} type="button" role="tab" aria-selected={selected} aria-label={group.groupName} title={group.groupName} onClick={() => browse(group.key)}>
                            <ProviderMark provider={group.group} name={group.groupName} />
                            {selected ? <span className="model-picker-tab-name">{group.groupName}</span> : null}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <div className="model-picker-list" ref={list} id={`${menuId}-rows`} role="listbox" aria-label={t("models.title")}>
                    {(() => {
                      let index = -1;
                      return groups.map((group) => (
                        <div className="model-picker-group" role="group" aria-label={group.groupName} key={group.key}>
                          {groupFilter && !query.trim() ? null : (
                            <div className="model-picker-heading">
                              <ProviderMark provider={group.group} name={group.groupName} size={12} />
                              {group.groupName}
                            </div>
                          )}
                          {group.models.map((model) => {
                            index += 1;
                            const selected = same(model, value);
                            // Names an agent gives more than one of from one source (its aliases set to one model) say which.
                            const repeated = group.models.some((other) => other !== model && other.title === model.title && other.source === model.source);
                            const detail = repeated ? model.id : model.source;
                            // Exception-only health badge (ZERO green dots).
                            const healthTone = model.health === "unavailable" || model.routable === false ? "danger" : model.health === "degraded" ? "warning" : undefined;
                            return row(
                              index,
                              <>
                                {AGGREGATOR_PROVIDERS.has(group.group) ? <ProviderMark provider={group.group} model={model.id} name={group.groupName} /> : null}
                                <span className="model-picker-item-name">{model.title}</span>
                                {model.multiplier !== undefined && model.multiplier !== 1 ? <span className="model-picker-item-source">{`${model.multiplier}×`}</span> : null}
                                {detail ? <span className="model-picker-item-source">{detail}</span> : null}
                                {healthTone ? (
                                  <Badge tone={healthTone}>
                                    {t(healthTone === "danger" ? "settings.healthUnavailable" : "settings.healthDegraded")}
                                  </Badge>
                                ) : null}
                                {selected ? <Check className="model-picker-check" aria-hidden="true" size="sm" /> : null}
                              </>,
                              { title: model.id, selected },
                            );
                          })}
                        </div>
                      ));
                    })()}
                    {listed.length === 0 ? (
                      <p className="model-picker-empty" role="status">
                        {status === "ready" && query.trim() ? t("modelSelector.noMatch") : unavailable}
                      </p>
                    ) : null}
                  </div>
                </>
              ) : (
                <>
                  {(isRemovedOhMyGame || isTemporarilyUnavailable) && value ? (
                    <div className="model-picker-tombstone" role="status">
                      <p>
                        {t(isTemporarilyUnavailable ? "modelSelector.temporaryUnavailableHint" : "modelSelector.tombstoneHint", {
                          model: value.title,
                        })}
                      </p>
                      <div className="model-picker-tombstone-actions">
                        {recommendedSwitch ? (
                          <Button size="sm" variant="primary" onClick={() => select(recommendedSwitch)}>
                            {t("modelSelector.switchTo", { model: recommendedSwitch.title })}
                          </Button>
                        ) : null}
                        {isRemovedOhMyGame ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              close();
                              openPlansDialog({ highlightModel: value.id });
                            }}
                          >
                            {t("settings.account.viewPlans")}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  {/* Thinking levels and optional speed tiers: single-tier fast sits cleanly with Thinking; multi-tier gets its own Speed row. */}
                  {levels.length > 1 ? (
                    <div className={`model-picker-thinking${stackThinking ? " is-stacked" : ""}`}>
                      {stackThinking ? (
                        <div className="model-picker-thinking-head">
                          <span className="model-picker-thinking-label">{t("modelSelector.thinking")}</span>
                          {fastButton}
                        </div>
                      ) : (
                        <span className="model-picker-thinking-label">{t("modelSelector.thinking")}</span>
                      )}
                      <SegmentedControl size="sm" label={t("modelSelector.thinking")} value={level ?? (value?.defaultEffort ? "" : "default")} onChange={selectLevel} options={effortOptions} />
                      {!stackThinking ? fastButton : null}
                    </div>
                  ) : fastButton ? (
                    <div className="model-picker-thinking">
                      <span className="model-picker-thinking-label">{speedLabel(onlySpeed!)}</span>
                      <span className="model-picker-thinking-gap" />
                      {fastButton}
                    </div>
                  ) : null}
                  {speeds.length > 1 && onSpeed ? (
                    <div className="model-picker-thinking">
                      <span className="model-picker-thinking-label">{t("modelSelector.speed")}</span>
                      <SegmentedControl
                        size="sm"
                        label={t("modelSelector.speed")}
                        value={activeSpeed?.id ?? ""}
                        onChange={(next) => selectSpeed(next || undefined)}
                        options={[
                          { value: "", label: t("modelSelector.speedStandard") },
                          ...speeds.map((tier) => ({ value: tier.id, label: speedLabel(tier) })),
                        ]}
                      />
                    </div>
                  ) : null}
                  {canSelect ? (
                    <div className="model-picker-list" ref={list} id={`${menuId}-rows`} role="listbox" aria-label={t("models.title")}>
                      {recentRows.length ? <div className="model-picker-heading">{t("modelSelector.recent")}</div> : null}
                      {recentRows.map((recent, index) => {
                        const source = recent.model.source ?? (multiGroup && modelIconProvider(recent.model.group, recent.model.id) !== recent.model.group ? recent.model.groupName : undefined);
                        return row(
                          index,
                          <>
                            <ProviderMark provider={recent.model.group} model={recent.model.id} name={recent.model.groupName} />
                            <span className="model-picker-item-name">{recent.model.title}</span>
                            {source ? <span className="model-picker-item-source">{source}</span> : null}
                            {recent.speedTier ? <BoltBold className={`model-selector-fast${isUltraSpeed(recent.speedTier.id) ? " is-ultra" : ""}`} size="xs" aria-label={speedLabel(recent.speedTier)} /> : null}
                            {recent.effort ? <span className="model-picker-item-level">{effortLabel(recent.effort)}</span> : null}
                          </>,
                          { title: `${recent.model.groupName} · ${recent.model.id}` },
                        );
                      })}
                      {row(
                        recentRows.length,
                        <>
                          <span className="model-picker-item-name">{t("modelSelector.allModels")}</span>
                          <ChevronRight aria-hidden="true" size="xs" />
                        </>,
                        { className: "model-picker-more" },
                      )}
                    </div>
                  ) : status === "ready" || status === "error" ? (
                    // Nothing to choose (or loading failed): say where to fix it.
                    <div className="model-picker-setup" role="status">
                      <p>{status === "error" ? unavailable : t("modelSelector.setup")}</p>
                      <div>
                        {status === "error" && onOpen ? (
                          <Button size="sm" onClick={() => onOpen()}>
                            {t("common.retry")}
                          </Button>
                        ) : null}
                        {(["providers", "agents"] as const).map((section) => (
                          <Button key={section} size="sm" onClick={() => settings(section)}>
                            {t(`settings.nav.${section}`)}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <p className="model-picker-empty" role="status">
                      {unavailable}
                    </p>
                  )}
                  {extra ? <div className="model-picker-extra">{extra}</div> : null}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
