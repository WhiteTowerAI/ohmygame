// The model picker, as OhMyGame's (model-selector.tsx): the composer's button shows the model's mark, its name and how
// hard it thinks; it opens a small card (thinking, the last few models used) that becomes every model, grouped by
// where it comes from, when you browse or type. Claude Code's and Codex's models are each one group under the agent's
// logo; Pi's are grouped by the company in their id (`openai/gpt-…`). Choosing a model of another agent changes the
// agent too, so a new chat (and a new project's first message) offers every ready agent's models in one list.
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EngineClient } from "@omg/client";
import type { ChatModel } from "@omg/protocol";
import { navigate } from "../app.tsx";
import { t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Plug, Search, Settings } from "../icons.ts";
import { PROVIDER_ICONS } from "../providers/icons.ts";
import { Button, SegmentedControl } from "../ui/index.ts";
import { keepChoice } from "../choices.ts";

/** A model as the picker lists it: which agent runs it, and the group it is listed under. */
export interface PickerModel {
  agent: string;
  id: string;
  title: string;
  /** Its group: the agent's name, or for Pi the company in its id. */
  group: string;
  groupName: string;
  efforts?: string[];
  defaultEffort?: string;
}

/** What Pi's ids start with, by the names the companies go by. */
const COMPANIES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  volcengine: "Volcengine",
  minimax: "MiniMax",
  xai: "xAI",
  mistral: "Mistral",
  groq: "Groq",
  moonshot: "Moonshot",
  ohmygame: "OhMyGame",
};

/** An agent's models as the picker lists them. */
export function pickerModels(agent: { name: string; title: string }, models: readonly ChatModel[]): PickerModel[] {
  return models.map((model) => {
    const slash = model.id.indexOf("/");
    const company = agent.name === "pi" && slash > 0 ? model.id.slice(0, slash) : undefined;
    return {
      agent: agent.name,
      id: model.id,
      title: model.title,
      group: company ?? agent.name,
      groupName: company ? (COMPANIES[company] ?? company) : agent.title,
      ...(model.efforts ? { efforts: model.efforts } : {}),
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
    };
  });
}

const EFFORT_LABELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

/** An effort level in the page's language; one it doesn't know, as the agent says it. */
export function effortLabel(level: string): string {
  return EFFORT_LABELS.has(level) ? t(`effort.${level}`) : level;
}

/** A group's logo, or its first letter for one without. */
export function ProviderMark({ provider, name, size = 14 }: { provider?: string; name?: string; size?: number }) {
  const icon = provider ? PROVIDER_ICONS[provider] : undefined;
  if (icon) return <img className={`provider-mark is-${icon.tone}`} src={icon.src} width={size} height={size} alt="" aria-hidden="true" />;
  const initial = (name ?? provider ?? "").trim().charAt(0).toUpperCase();
  return initial ? (
    <span className="provider-mark is-initial" style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }} aria-hidden="true">
      {initial}
    </span>
  ) : null;
}

const RECENTS_KEY = "ohmygame:model-recents";
/** Recent models the card offers besides the current one. */
const RECENT_ROWS = 3;

export interface Recent {
  agent: string;
  id: string;
  effort?: string;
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

/** The agent's model chosen last, which its new chats start on: the agent is the one set for new chats. */
export function lastModel(agent: string | undefined): Recent | undefined {
  return agent ? loadRecents().find((entry) => entry.agent === agent) : undefined;
}

const MODELS_KEY = "ohmygame:agent-models";

function storedModels(): Record<string, ChatModel[]> {
  try {
    const saved = JSON.parse(localStorage.getItem(MODELS_KEY) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, ChatModel[]] => Array.isArray(entry[1]) && entry[1].every((model) => typeof model?.id === "string" && typeof model?.title === "string")));
  } catch {
    return {};
  }
}

/**
 * Each agent's models. Listing starts the agent's program, so the lists read last time show at once (the button names
 * the model, not the agent) and each is asked again the first time it is needed while the page is open.
 */
export function useAgentModels(client: Pick<EngineClient, "run">) {
  const [models, setModels] = useState<Record<string, ChatModel[] | "loading" | "failed">>(storedModels);
  const asked = useRef(new Set<string>());
  const load = useCallback(
    (agents: readonly string[]) => {
      for (const agent of agents) {
        if (asked.current.has(agent)) continue;
        asked.current.add(agent);
        setModels((known) => (Array.isArray(known[agent]) ? known : { ...known, [agent]: "loading" }));
        client.run("chat_models", { agent }).then(
          (result) => {
            const list = (result.data as { models: ChatModel[] }).models;
            if (!list.length) asked.current.delete(agent);
            setModels((known) => ({ ...known, [agent]: list }));
            try {
              localStorage.setItem(MODELS_KEY, JSON.stringify({ ...storedModels(), [agent]: list }));
            } catch {
              // Only the names shown before the menu opens are lost.
            }
          },
          () => {
            asked.current.delete(agent);
            setModels((known) => (Array.isArray(known[agent]) ? known : { ...known, [agent]: "failed" }));
          },
        );
      }
    },
    [client],
  );
  return { models, load };
}

const same = (a: { agent: string; id: string }, b: { agent: string; id: string } | undefined) => !!b && a.agent === b.agent && a.id === b.id;

/** Every word has to match, so "openrouter deepseek" finds that company's DeepSeek models. */
function filterModels(models: PickerModel[], query: string): PickerModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((model) => {
    const text = `${model.title} ${model.id} ${model.groupName}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

function grouped(models: PickerModel[]): { group: string; groupName: string; models: PickerModel[] }[] {
  const groups = new Map<string, { group: string; groupName: string; models: PickerModel[] }>();
  for (const model of models) {
    const group = groups.get(model.group);
    if (group) group.models.push(model);
    else groups.set(model.group, { group: model.group, groupName: model.groupName, models: [model] });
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
  effort,
  placement = "above",
  disabled = false,
  extra,
  onOpen,
  onPick,
  onEffort,
}: {
  models: PickerModel[] | undefined;
  failed?: boolean;
  value: PickerModel | undefined;
  effort: string | undefined;
  placement?: "above" | "below";
  disabled?: boolean;
  /** Below the card: the agent's subscription windows. */
  extra?: ReactNode;
  onOpen?: () => void;
  onPick: (model: PickerModel, effort?: string) => void;
  onEffort: (level: string) => void;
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
  const all = models ?? [];
  const status = failed ? "error" : models ? "ready" : "loading";
  const canSelect = all.length > 0;
  const levels = value?.efforts ?? [];
  const level = effort ?? value?.defaultEffort;
  const listing = browsing || query !== "";
  /** A remembered level counts only while the model still offers it. */
  const offered = (model: PickerModel, remembered: string | undefined) => (remembered && model.efforts?.includes(remembered) ? remembered : undefined);
  const recentRows =
    open && canSelect && !listing
      ? recents
          .flatMap((entry) => {
            const model = same(entry, value) ? undefined : all.find((each) => same(each, entry));
            return model ? [{ model, effort: offered(model, entry.effort) }] : [];
          })
          .slice(0, RECENT_ROWS)
      : [];
  const groups = grouped(open && listing ? (query.trim() ? filterModels(all, query) : groupFilter ? all.filter((model) => model.group === groupFilter) : all) : []);
  const listed = groups.flatMap((group) => group.models);
  const tabs = open && listing ? grouped(all) : [];
  const rowCount = listing ? listed.length : canSelect ? recentRows.length + 1 : 0;
  const rowId = (index: number) => `${menuId}-row-${index}`;
  const unavailable = status === "loading" ? t("modelSelector.loading") : status === "error" ? t("modelSelector.error") : t("modelSelector.none");

  function close(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  function toggle(): void {
    if (open) return close();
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

  const currentEntry = (chosen = effort): Recent[] => (value ? [{ agent: value.agent, id: value.id, ...(chosen ? { effort: chosen } : {}) }] : []);

  /** A model comes back at the level it was last used at; the one it replaces is remembered with its own. */
  function select(model: PickerModel, last = recents.find((entry) => same(entry, model))?.effort): void {
    if (!same(model, value)) {
      const remembered = offered(model, last);
      remember([{ agent: model.agent, id: model.id, ...(remembered ? { effort: remembered } : {}) }, ...currentEntry()]);
      onPick(model, remembered);
    }
    close(true);
  }

  function selectLevel(next: string): void {
    if (next !== level) {
      remember(currentEntry(next));
      onEffort(next);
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
    if (recent) select(recent.model, recent.effort);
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
      setPosition({ top: Math.min(Math.max(8, top), innerHeight - height - 8), left: Math.min(Math.max(8, anchor.right - width), innerWidth - width - 8) });
    };
    place();
    addEventListener("resize", place);
    const resized = new ResizeObserver(place);
    if (popover.current) resized.observe(popover.current);
    return () => {
      removeEventListener("resize", place);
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
    const shut = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !popover.current?.contains(event.target as Node)) shut();
    };
    const onMove = (event: Event) => {
      if (!popover.current?.contains(event.target as Node)) shut();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    addEventListener("wheel", onMove, { capture: true, passive: true });
    addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      removeEventListener("wheel", onMove, true);
      removeEventListener("scroll", onMove, true);
    };
  }, [open]);

  useEffect(() => setOpen(false), [disabled]);

  const settings = (section: "agents" | "providers") => {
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

  const levelText = levels.length > 1 && level ? effortLabel(level) : undefined;
  return (
    <div className="model-selector">
      <button
        ref={trigger}
        className="model-selector-trigger"
        type="button"
        aria-label={t("modelSelector.model")}
        aria-description={levelText ? t("modelSelector.reasoning", { level: levelText }) : undefined}
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={toggle}
        title={value ? `${value.groupName} · ${value.title}${levelText ? ` · ${levelText}` : ""}` : unavailable}
      >
        {value ? <ProviderMark provider={value.group} name={value.groupName} /> : null}
        <span className="model-selector-name">{value?.title ?? unavailable}</span>
        {levelText ? <span className="model-selector-reasoning-value">{levelText}</span> : null}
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
              onKeyDown={(event) => {
                if (event.key !== "Escape" || isComposing(event)) return;
                event.preventDefault();
                event.stopPropagation();
                if (listing) backToCard();
                else close(true);
              }}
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
                  <button className="model-picker-icon" type="button" aria-label={t("modelSelector.manage")} title={t("modelSelector.manage")} onClick={() => settings(value?.agent === "pi" || !value ? "providers" : "agents")}>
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
                        const selected = !query.trim() && groupFilter === group.group;
                        return (
                          <button key={group.group} type="button" role="tab" aria-selected={selected} aria-label={group.groupName} title={group.groupName} onClick={() => browse(group.group)}>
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
                        <div className="model-picker-group" role="group" aria-label={group.groupName} key={group.group}>
                          {groupFilter && !query.trim() ? null : (
                            <div className="model-picker-heading">
                              <ProviderMark provider={group.group} name={group.groupName} size={12} />
                              {group.groupName}
                            </div>
                          )}
                          {group.models.map((model) => {
                            index += 1;
                            const selected = same(model, value);
                            // Names an agent gives more than one of (its aliases set to one model) say which.
                            const repeated = group.models.some((other) => other !== model && other.title === model.title);
                            return row(
                              index,
                              <>
                                <span className="model-picker-item-name">{model.title}</span>
                                {repeated ? <span className="model-picker-item-source">{model.id}</span> : null}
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
                  {/* Only a model whose thinking can be set shows it; a level is one click and closes the card. */}
                  {levels.length > 1 ? (
                    <div className={`model-picker-thinking${levels.length > 4 ? " is-stacked" : ""}`}>
                      <span className="model-picker-thinking-label">{t("modelSelector.thinking")}</span>
                      <SegmentedControl size="sm" label={t("modelSelector.thinking")} value={level ?? ""} onChange={selectLevel} options={levels.map((each) => ({ value: each, label: effortLabel(each) }))} />
                    </div>
                  ) : null}
                  {canSelect ? (
                    <div className="model-picker-list" ref={list} id={`${menuId}-rows`} role="listbox" aria-label={t("models.title")}>
                      {recentRows.length ? <div className="model-picker-heading">{t("modelSelector.recent")}</div> : null}
                      {recentRows.map((recent, index) =>
                        row(
                          index,
                          <>
                            <ProviderMark provider={recent.model.group} name={recent.model.groupName} />
                            <span className="model-picker-item-name">{recent.model.title}</span>
                            {recent.effort ? <span className="model-picker-item-level">{effortLabel(recent.effort)}</span> : null}
                          </>,
                          { title: recent.model.id },
                        ),
                      )}
                      {row(
                        recentRows.length,
                        <>
                          <span className="model-picker-item-name">{t("modelSelector.allModels")}</span>
                          <ChevronRight aria-hidden="true" size="xs" />
                        </>,
                        { className: "model-picker-more" },
                      )}
                    </div>
                  ) : status === "ready" ? (
                    // Nothing to choose: say where a model comes from.
                    <div className="model-picker-setup" role="status">
                      <p>{t("modelSelector.setup")}</p>
                      <div>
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
