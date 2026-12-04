import { Bolt, BoltBold, Check, ChevronDown, ChevronLeft, ChevronRight, Plug, Search, Settings } from "./icons.js";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AGENT_REASONING_LEVELS, type AgentModel, type AgentModelRef, type AgentReasoningLevel } from "../shared/contracts.js";
import { clampReasoningLevel } from "../shared/reasoning.js";
import { isAgentRuntimeId, nativeEffort } from "../shared/agent-runtimes.js";
import { reasoningLabel } from "./reasoning-label.js";
import { t } from "./i18n.js";
import type { AgentModelCatalogStatus } from "./agent-model-catalog.js";
import { menuPlacement } from "./popover-placement.js";
import { settingsHash } from "./routes.js";
import { PROVIDER_ICONS } from "./provider-icons.js";
import { isPluginMarkId, usePluginIcon } from "./plugin-mark-icon.js";
import { loadRecentModels, rememberModels, type RecentModel } from "./model-recents.js";
import { Button, IconButton, SegmentedControl } from "./ui/index.js";
import "./model-selector.css";

interface ModelSelectorProps {
  models: AgentModel[];
  status?: AgentModelCatalogStatus;
  value?: AgentModelRef | AgentModel;
  reasoningLevel?: AgentReasoningLevel;
  nativeReasoningLevel?: string;
  disabled?: boolean;
  variant?: "chat" | "canvas";
  placement?: "above" | "below";
  /** Fast mode for a coding agent's model that offers it; the toggle shows only with `onFastModeChange`. */
  fastMode?: boolean;
  /**
   * `rememberedLevel` is the level the picker last used this model at, when the model still offers it;
   * `rememberedFastMode` says whether fast mode was on then, when the picker remembers the model and offers fast mode for it.
   */
  onChange: (model: AgentModel, reasoningLevel: AgentReasoningLevel, rememberedLevel?: string, rememberedFastMode?: boolean) => void;
  onReasoningChange: (level: AgentReasoningLevel) => void;
  onNativeReasoningChange?: (level: string) => void;
  onFastModeChange?: (enabled: boolean) => void;
}

/** Recent models the card offers besides the current one. */
const RECENT_ROWS = 3;

export function ModelSelector({ models, status = "ready", value, reasoningLevel, nativeReasoningLevel, fastMode, disabled, variant = "chat", placement = "above", onChange, onReasoningChange, onNativeReasoningChange, onFastModeChange }: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  // It opens as a card (thinking and recent models); browsing or typing shows every model in the same popup.
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<string>();
  // The row the arrow keys point at while the search box keeps focus; -1 is none.
  const [active, setActive] = useState(-1);
  const [recents, setRecents] = useState<RecentModel[]>([]);
  const [position, setPosition] = useState<{ top: number; left: number }>();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const canvas = variant === "canvas";
  const currentKey = value ? modelKey(value) : "";
  const current = models.find((model) => modelKey(model) === currentKey) ?? (value && "name" in value ? value : undefined);
  const currentName = current?.name ?? value?.id;
  const usesNativeLevels = (model: AgentModelRef | undefined) => isAgentRuntimeId(model?.provider);
  const levelsOf = (model: AgentModel | undefined) => usesNativeLevels(model) ? model?.nativeReasoningLevels ?? [] : model?.reasoningLevels ?? [];
  const native = usesNativeLevels(value);
  const levels = levelsOf(current);
  const effectiveLevel = native ? nativeEffort(current, nativeReasoningLevel) : clampReasoningLevel(reasoningLevel ?? "medium", current?.reasoningLevels ?? []);
  const label = (level: string | undefined) => level && (AGENT_REASONING_LEVELS as readonly string[]).includes(level) ? reasoningLabel(level as AgentReasoningLevel) : level ?? "";
  const reasoningText = label(effectiveLevel);
  const supportsReasoning = levels.length > 1;
  // Fast mode is the coding agent's own, so it follows the agent's levels.
  const offersFast = (model: AgentModel | undefined) => !!onFastModeChange && usesNativeLevels(model) && model?.fastMode === true;
  const fast = offersFast(current) && fastMode === true;
  const positioned = position !== undefined;
  const canSelect = status === "ready" && models.length > 0;
  // One search box serves the card and the list, so typing (or an IME mid-word) never moves to a new input.
  const listing = browsing || query !== "";
  /** A remembered level counts only while the model still offers it. */
  const offered = (model: AgentModel, level: string | undefined) => level !== undefined && levelsOf(model).length > 1 && levelsOf(model).includes(level) ? level : undefined;
  const recentRows = open && canSelect && !listing ? recents.flatMap((entry) => {
    const model = modelKey(entry) === currentKey ? undefined : models.find((item) => modelKey(item) === modelKey(entry));
    return model ? [{ model, level: offered(model, entry.level), fast: offersFast(model) && entry.fastMode === true }] : [];
  }).slice(0, RECENT_ROWS) : [];
  const providerGroups = groupModelsByProvider(open && canSelect && listing
    ? query.trim() ? filterModels(models, query) : providerFilter ? models.filter((model) => model.provider === providerFilter) : models
    : []);
  const listedModels = providerGroups.flatMap((group) => group.models);
  const providers = open && listing ? groupModelsByProvider(models) : [];
  const rowCount = listing ? listedModels.length : canSelect ? recentRows.length + 1 : 0;
  const rowId = (index: number) => `${menuId}-row-${index}`;

  function close(restoreFocus = false): void {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }

  function toggle(): void {
    if (open) { close(); return; }
    setQuery("");
    setBrowsing(false);
    setProviderFilter(undefined);
    setActive(-1);
    setRecents(loadRecentModels());
    setPosition(undefined);
    setOpen(true);
  }

  function backToCard(): void {
    setBrowsing(false);
    setQuery("");
    setProviderFilter(undefined);
    setActive(-1);
    search.current?.focus();
  }

  /** Shows every model, or one provider's; it clears the search, so it keeps the list open itself. */
  function browse(provider?: string): void {
    setProviderFilter(provider);
    setQuery("");
    setBrowsing(true);
    setActive(-1);
    search.current?.focus();
  }

  function changeQuery(next: string): void {
    setQuery(next);
    // Enter takes the first match, as it did before the card.
    setActive(next.trim() ? 0 : -1);
  }

  /** The model, its level and fast mode as they stand, for the recents. */
  function currentEntry(level = effectiveLevel, fastOn = fast): RecentModel[] {
    return value ? [{ provider: value.provider, id: value.id, ...(supportsReasoning && level ? { level } : {}), ...(fastOn ? { fastMode: true as const } : {}) }] : [];
  }

  /** A model comes back at the level and fast mode it was last used with; the one it replaces is remembered with its own. */
  function select(model: AgentModel, last: { level?: string; fastMode?: boolean } | undefined = recents.find((entry) => modelKey(entry) === modelKey(model))): void {
    if (modelKey(model) !== currentKey) {
      const remembered = offered(model, last?.level);
      const rememberedFast = offersFast(model) && last ? last.fastMode === true : undefined;
      const piLevel = !usesNativeLevels(model) && remembered ? remembered as AgentReasoningLevel : clampReasoningLevel(reasoningLevel ?? "medium", model.reasoningLevels);
      rememberModels([...currentEntry(), { provider: model.provider, id: model.id, ...(remembered ? { level: remembered } : {}), ...(rememberedFast ? { fastMode: true as const } : {}) }]);
      onChange(model, piLevel, remembered, rememberedFast);
    }
    close(true);
  }

  function toggleFast(): void {
    rememberModels(currentEntry(effectiveLevel, !fast));
    onFastModeChange?.(!fast);
    close(true);
  }

  function selectLevel(level: string): void {
    if (level !== effectiveLevel) {
      rememberModels(currentEntry(level));
      if (native) onNativeReasoningChange?.(level);
      else onReasoningChange(level as AgentReasoningLevel);
    }
    close(true);
  }

  function chooseRow(index: number): void {
    if (listing) {
      const model = listedModels[index];
      if (model) select(model);
      return;
    }
    const recent = recentRows[index];
    if (recent) select(recent.model, { level: recent.level, fastMode: recent.fast });
    else if (canSelect) browse();
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!rowCount) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((index) => index < 0 ? step > 0 ? 0 : rowCount - 1 : (index + step + rowCount) % rowCount);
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

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current?.getBoundingClientRect();
    const bounds = popover.current?.getBoundingClientRect();
    if (anchor && bounds) setPosition(menuPlacement(anchor, bounds, { width: window.innerWidth, height: window.innerHeight }, canvas ? "start" : "end", placement));
    // The card and the list have their own heights, so it anchors again; the list keeps one height while you filter it.
  }, [open, listing, canvas, placement]);

  useEffect(() => {
    if (open && positioned) search.current?.focus();
  }, [open, positioned]);

  useEffect(() => {
    if (active >= 0) list.current?.querySelector(`[data-row="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node) && !popover.current?.contains(event.target as Node)) close();
    };
    const onMove = (event: Event) => {
      if (!popover.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("wheel", onMove, { capture: true, passive: true });
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("wheel", onMove, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  useEffect(() => {
    setOpen(false);
  }, [disabled, status]);

  const unavailableLabel = status === "loading" ? t("modelSelector.loading")
    : status === "error" ? t("modelSelector.error")
    : t("modelSelector.none");

  const row = (index: number, content: ReactNode, extra: { className?: string; title?: string; selected?: boolean } = {}) => (
    <button
      key={index}
      id={rowId(index)}
      data-row={index}
      className={`model-picker-item${extra.className ? ` ${extra.className}` : ""}${index === active ? " is-active" : ""}`}
      type="button"
      role="option"
      aria-selected={index === active}
      aria-checked={extra.selected}
      title={extra.title}
      onPointerMove={() => { if (index !== active) setActive(index); }}
      onClick={() => chooseRow(index)}
    >{content}</button>
  );

  // With nothing to choose from, the composer's button leads to where models are connected.
  if (!canvas && status === "ready" && models.length === 0 && !value && !disabled) {
    return (
      <div className="model-selector" ref={root}>
        <button className="model-selector-trigger model-selector-connect" type="button" onClick={() => { window.location.hash = settingsHash("providers"); }}>
          <Plug aria-hidden="true" size="sm" />
          <span className="model-selector-name">{t("modelSelector.connect")}</span>
        </button>
      </div>
    );
  }

  return (
    <div className={`model-selector${canvas ? " model-selector-canvas" : ""}`} ref={root}>
      <button
        ref={trigger}
        className={canvas ? "canvas-chip" : "model-selector-trigger"}
        type="button"
        aria-label={canvas ? t("modelSelector.textModel", { name: currentName ?? unavailableLabel }) : t("modelSelector.model")}
        aria-description={[supportsReasoning ? t("modelSelector.reasoning", { level: reasoningText }) : "", fast ? t("modelSelector.fast") : ""].filter(Boolean).join(", ") || undefined}
        aria-controls={menuId}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled || (!canvas && !canSelect)}
        onClick={toggle}
        title={current ? `${t("modelSelector.textModelTitle", { provider: current.providerName, name: current.name })}${supportsReasoning ? ` · ${reasoningText}` : ""}${fast ? ` · ${t("modelSelector.fast")}` : ""}` : currentName ?? unavailableLabel}
      >
        {value ? <ProviderMark provider={value.provider} name={current?.providerName} /> : null}
        <span className="model-selector-name">{currentName ?? unavailableLabel}</span>
        {supportsReasoning ? <span className="model-selector-reasoning-value">{reasoningText}</span> : null}
        {fast ? <BoltBold className="model-selector-fast" aria-hidden="true" size={canvas ? "xs" : "sm"} /> : null}
        <ChevronDown className="model-selector-caret" aria-hidden="true" size={canvas ? "xs" : "sm"} />
      </button>

      {open ? createPortal(
        <div className={`model-picker nodrag nowheel${canvas ? " is-canvas" : ""}${listing ? " is-listing" : ""}`} ref={popover} id={menuId} role="dialog" aria-label={t("modelSelector.model")} data-native-preview-overlay style={position ?? { top: 0, left: 0, visibility: "hidden" }} onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation();
          if (listing) backToCard();
          else close(true);
        }}>
          <div className="model-picker-head">
            {listing ? <button className="model-picker-icon model-picker-back" type="button" aria-label={t("modelSelector.back")} title={t("modelSelector.back")} onClick={backToCard}><ChevronLeft aria-hidden="true" size="sm" /></button> : null}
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
                onChange={(event) => changeQuery(event.target.value)}
                onKeyDown={onSearchKeyDown}
              />
              <button className="model-picker-icon" type="button" aria-label={t("modelSelector.manage")} title={t("modelSelector.manage")} onClick={() => {
                close(true);
                window.location.hash = settingsHash(native ? "agents" : "providers");
              }}><Settings aria-hidden="true" size="sm" /></button>
            </div>
          </div>
          {listing ? (<>
            {providers.length > 1 ? (
              <div className={`model-picker-tabs${query.trim() ? " is-searching" : ""}`} role="tablist" aria-label={t("modelSelector.providers")}>
                <button type="button" role="tab" aria-selected={!query.trim() && !providerFilter} onClick={() => browse()}>{t("modelSelector.allProviders")}</button>
                {providers.map((group) => {
                  const selected = !query.trim() && providerFilter === group.provider;
                  return (
                    <button key={group.provider} type="button" role="tab" aria-selected={selected} aria-label={group.providerName} title={group.providerName} onClick={() => browse(group.provider)}>
                      <ProviderMark provider={group.provider} name={group.providerName} />
                      {selected ? <span className="model-picker-tab-name">{group.providerName}</span> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <div className="model-picker-list" ref={list} id={`${menuId}-rows`} role="listbox" aria-label={t("models.title")}>
              {(() => {
                let index = -1;
                return providerGroups.map((group) => (
                  <div className="model-picker-group" role="group" aria-label={group.providerName} key={group.provider}>
                    {providerFilter && !query.trim() ? null : <div className="model-picker-heading"><ProviderMark provider={group.provider} name={group.providerName} size={12} />{group.providerName}</div>}
                    {group.models.map((model) => {
                      index += 1;
                      const selected = modelKey(model) === currentKey;
                      const { name, source } = modelRowLabel(model);
                      return row(index, <>
                        <span className="model-picker-item-name">{name}</span>
                        {source ? <span className="model-picker-item-source">{source}</span> : null}
                        {selected ? <Check className="model-picker-check" aria-hidden="true" size="sm" /> : null}
                      </>, { title: `${model.provider}/${model.id}`, selected });
                    })}
                  </div>
                ));
              })()}
              {listedModels.length === 0 ? <p className="model-picker-empty" role="status">{status === "ready" && query.trim() ? t("modelSelector.noMatch") : unavailableLabel}</p> : null}
            </div>
          </>) : (<>
            {/* Only a model whose thinking can be set shows it; a level is one click and closes the card.
                Fast mode sits at the row's end, for models that offer it: both say how the model runs. */}
            {supportsReasoning || offersFast(current) ? (
              <div className="model-picker-thinking">
                {supportsReasoning ? <>
                  <span className="model-picker-thinking-label">{t("modelSelector.thinking")}</span>
                  <SegmentedControl size="sm" label={t("modelSelector.thinking")} value={effectiveLevel ?? ""} onChange={selectLevel} options={levels.map((level) => ({ value: level, label: label(level) }))} />
                </> : <span className="model-picker-thinking-gap" />}
                {offersFast(current) ? (
                  <IconButton size="sm" className="model-picker-fast" label={t("modelSelector.fastHint")} active={fast} onClick={toggleFast}>
                    {fast ? <BoltBold size="sm" /> : <Bolt size="sm" />}
                  </IconButton>
                ) : null}
              </div>
            ) : null}
            {canSelect ? (
              <div className="model-picker-list" ref={list} id={`${menuId}-rows`} role="listbox" aria-label={t("models.title")}>
                {recentRows.length ? <div className="model-picker-heading">{t("modelSelector.recent")}</div> : null}
                {recentRows.map((recent, index) => row(index, <>
                  <ProviderMark provider={recent.model.provider} name={recent.model.providerName} />
                  <span className="model-picker-item-name">{modelRowLabel(recent.model).name}</span>
                  {recent.fast ? <BoltBold className="model-selector-fast" size="xs" aria-label={t("modelSelector.fast")} /> : null}
                  {recent.level ? <span className="model-picker-item-level">{label(recent.level)}</span> : null}
                </>, { title: `${recent.model.provider}/${recent.model.id}` }))}
                {row(recentRows.length, <>
                  <span className="model-picker-item-name">{t("modelSelector.allModels")}</span>
                  <ChevronRight aria-hidden="true" size="xs" />
                </>, { className: "model-picker-more" })}
              </div>
            ) : status === "ready" ? (
              // Nothing to choose: say where a model comes from.
              <div className="model-picker-setup" role="status">
                <p>{t("modelSelector.setup")}</p>
                <div>
                  {(["providers", "agents"] as const).map((section) => (
                    <Button key={section} size="sm" onClick={() => {
                      close(true);
                      window.location.hash = settingsHash(section);
                    }}>{t(`settings.nav.${section}`)}</Button>
                  ))}
                </div>
              </div>
            ) : <p className="model-picker-empty" role="status">{unavailableLabel}</p>}
          </>)}
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

export { useAgentModels, useTextModels, type AgentModelCatalogState, type AgentModelCatalogStatus } from "./agent-model-catalog.js";

/** A provider's logo, or its initial when it has none (custom providers). */
/** A model's provider logo at the size canvas chips and their group headings use. */
export function chipMark(model: { provider: string; providerName?: string }): ReactNode {
  return <ProviderMark provider={model.provider} name={model.providerName} size={12} />;
}

export function ProviderMark({ provider, name, size = 14 }: { provider?: string; name?: string; size?: number }) {
  const pluginIcon = usePluginIcon(isPluginMarkId(provider) ? provider : undefined);
  const icon = (provider ? PROVIDER_ICONS[provider] : undefined) ?? (pluginIcon ? { src: pluginIcon, tone: "color" as const } : undefined);
  if (icon) return <img className={`provider-mark is-${icon.tone}`} src={icon.src} width={size} height={size} alt="" aria-hidden="true" />;
  // A plugin's icon loading keeps the space, rather than flashing the initial.
  if (pluginIcon === undefined) return <span className="provider-mark" style={{ width: size, height: size }} aria-hidden="true" />;
  const initial = (name ?? provider ?? "").trim().charAt(0).toUpperCase();
  return initial ? <span className="provider-mark is-initial" style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }} aria-hidden="true">{initial}</span> : null;
}

function modelKey(model: AgentModelRef): string {
  return `${model.provider}\n${model.id}`;
}

/** Every word has to match, so "openrouter deepseek" finds that provider's DeepSeek models. */
export function filterModels(models: AgentModel[], query: string): AgentModel[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return models;
  return models.filter((model) => {
    const text = `${model.name} ${model.id} ${model.provider} ${model.providerName}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Keep supplied titles. Split namespaced IDs only for display. */
function modelRowLabel(model: AgentModel): { name: string; source?: string } {
  if (model.provider === "opencode-cli") {
    const slash = model.id.indexOf("/");
    if (slash > 0 && slash < model.id.length - 1) {
      return {
        name: model.name === model.id ? model.id.slice(slash + 1) : model.name,
        source: model.id.slice(0, slash),
      };
    }
  } else if (!isAgentRuntimeId(model.provider) && model.name === model.id) {
    const parts = /^([a-z0-9][a-z0-9_.-]*)\/([^/\s]+)$/i.exec(model.id);
    if (parts) return { name: parts[2]!, source: parts[1]! };
  }
  return { name: model.name };
}

export function groupModelsByProvider(models: AgentModel[]): { provider: string; providerName: string; models: AgentModel[] }[] {
  const groups = new Map<string, { provider: string; providerName: string; models: AgentModel[] }>();
  for (const model of models) {
    const group = groups.get(model.provider);
    if (group) group.models.push(model);
    else groups.set(model.provider, { provider: model.provider, providerName: model.providerName, models: [model] });
  }
  return [...groups.values()];
}
