// Shared searchable, provider-grouped media model picker used across Canvas nodes,
// Canvas default models, Project Settings › Models, and Settings › Providers.
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RelayModel } from "@omg/protocol";
import { t } from "../i18n.ts";
import { Check, ChevronDown, Search, X } from "../icons.ts";
import { isComposing } from "../keys.ts";
import { type InstalledPluginMeta, useInstalledPlugins } from "../plugin-pages.tsx";
import { PluginTile } from "../plugin-tile.tsx";
import { AGGREGATOR_PROVIDERS, modelIconProvider, PROVIDER_ICONS } from "../providers/icons.ts";
import { ProviderMark } from "../providers/mark.tsx";
import { findRelayModel } from "../relay-store.ts";
import { Badge, Popover } from "../ui/index.ts";
import type { Placement } from "../ui/overlay.tsx";
import {
  buildMediaModelOptions,
  filterMediaModelOptions,
  groupMediaModelOptions,
  type MediaModelSource,
  shouldShowMediaFilters,
  shouldShowMediaSearch,
} from "./media-models.ts";

/**
 * Provider or plugin icon for a media model: built-in vendors and aggregator-resolved makers keep their
 * LobeHub/OhMyGame marks, while third-party plugins render their manifest icon or colored PluginTile monogram.
 */
export function MediaProviderMark({
  provider,
  model,
  name,
  plugin,
  size = 14,
}: {
  provider?: string;
  model?: string;
  name?: string;
  plugin?: InstalledPluginMeta;
  size?: number;
}) {
  const key = provider ? modelIconProvider(provider, model) : undefined;
  if (key === "ohmygame" || (key && PROVIDER_ICONS[key])) {
    return <ProviderMark provider={provider} model={model} name={name} size={size} />;
  }
  if (plugin) {
    return <PluginTile size={size <= 16 ? "xs" : "sm"} slug={plugin.name} name={plugin.title} icon={plugin.icon} />;
  }
  return <ProviderMark provider={provider} model={model} name={name} size={size} />;
}

export interface MediaModelExtraOption {
  value: string;
  label: ReactNode;
  /** Shorter label shown on the closed Select-style trigger while the list keeps `label`. */
  display?: ReactNode;
  /** Optional muted secondary text under `label`. */
  meta?: ReactNode;
  /** Plain text for search matching and tooltip (falls back to `label` when string). */
  searchText?: string;
  title?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface MediaModelTriggerProps {
  ref: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  "aria-expanded": boolean;
  "aria-haspopup": "listbox";
}

interface RenderableOption {
  key: string;
  value: string;
  label: ReactNode;
  meta?: ReactNode;
  title?: string;
  icon?: ReactNode;
  healthTone?: "danger" | "warning";
  disabled?: boolean;
}

export function MediaModelPicker({
  models,
  value,
  status = "ready",
  extraOptions = [],
  providerNames,
  relayModels,
  label,
  placeholder = t("ui.selectPlaceholder"),
  disabled = false,
  placement = "bottom-start",
  matchWidth = false,
  emptyMessage,
  loadingMessage = t("canvas.loadingModels"),
  errorMessage = t("canvas.modelsFailed"),
  trigger,
  footer,
  onSelect,
}: {
  models: readonly MediaModelSource[];
  /** Currently selected value (canonical `<provider>/<id>` or an `extraOptions` value). */
  value?: string;
  status?: "loading" | "failed" | "ready";
  /** Leading non-model options (e.g. Default model, Automatic, Off, or a missing saved model). */
  extraOptions?: readonly MediaModelExtraOption[];
  /** Optional map of provider ids to custom human titles (e.g. custom providers in Settings). */
  providerNames?: ReadonlyMap<string, string>;
  /** Optional OhMyGame gateway models for billing/health badges. */
  relayModels?: readonly RelayModel[];
  label: string;
  placeholder?: string;
  disabled?: boolean;
  placement?: Placement;
  matchWidth?: boolean;
  emptyMessage?: string;
  loadingMessage?: string;
  errorMessage?: string;
  /** Custom trigger renderer (e.g. Canvas `.canvas-chip`); omits to render a `.ui-select.ui-select-sm` trigger. */
  trigger?: (props: MediaModelTriggerProps) => ReactNode;
  /** Optional pinned footer rendered below the scrollable list (e.g. Project default models). */
  footer?: (close: () => void) => ReactNode;
  onSelect: (value: string) => void;
}) {
  const plugins = useInstalledPlugins();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<string>();
  const [activeKey, setActiveKey] = useState<string>();
  const anchor = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const listId = useId();

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) anchor.current?.focus();
  }, []);

  const options = useMemo(
    () =>
      buildMediaModelOptions(models, {
        providerNames,
        plugins,
        relayMeta: relayModels ? (_name, bareId) => findRelayModel(relayModels, bareId) : undefined,
        freeDailyLabel: t("settings.ownFreeDaily"),
      }),
    [models, providerNames, plugins, relayModels],
  );

  const allGroups = useMemo(() => groupMediaModelOptions(options), [options]);
  const showSearch = status === "ready" && shouldShowMediaSearch(options.length);
  const showFilters = status === "ready" && shouldShowMediaFilters(allGroups, options.length);
  // Reconcile filters against live catalog updates so disappearing controls never leave invisible filters applied.
  const activeQuery = showSearch ? query : "";
  const trimmedQuery = activeQuery.trim();
  const activeProvider =
    showFilters && providerFilter && allGroups.some((group) => group.provider === providerFilter) ? providerFilter : undefined;

  const extraRows = useMemo<RenderableOption[]>(() => {
    if (!open || (activeProvider && !trimmedQuery)) return [];
    const matched = !trimmedQuery
      ? extraOptions
      : extraOptions.filter((option) => {
          const words = trimmedQuery.toLowerCase().split(/\s+/).filter(Boolean);
          const hay = `${option.searchText ?? (typeof option.label === "string" ? option.label : "")} ${typeof option.meta === "string" ? option.meta : ""} ${option.value}`.toLowerCase();
          return words.every((word) => hay.includes(word));
        });
    return matched.map((option) => ({
      key: `extra:${option.value}`,
      value: option.value,
      label: option.label,
      meta: option.meta,
      title: option.title ?? (typeof option.label === "string" ? option.label : undefined),
      icon: option.icon,
      disabled: option.disabled,
    }));
  }, [open, activeProvider, trimmedQuery, extraOptions]);

  const shownGroups = useMemo(() => {
    if (!open || status !== "ready") return [];
    const filtered = filterMediaModelOptions(options, activeQuery, activeProvider);
    return groupMediaModelOptions(filtered).map((group) => {
      const showItemIcon = AGGREGATOR_PROVIDERS.has(group.provider);
      const plugin = plugins.get(group.provider);
      const rows: RenderableOption[] = group.models.map((option) => ({
        key: `model:${option.name}`,
        value: option.name,
        label: option.title,
        meta: option.meta,
        title: option.tooltip,
        healthTone: option.healthTone,
        ...(showItemIcon
          ? {
              icon: (
                <MediaProviderMark
                  provider={option.provider}
                  model={option.name}
                  name={option.providerTitle}
                  plugin={plugin}
                />
              ),
            }
          : {}),
      }));
      return { ...group, plugin, rows };
    });
  }, [open, status, options, activeQuery, activeProvider, plugins]);

  const navigableRows = useMemo<RenderableOption[]>(
    () => [...extraRows, ...shownGroups.flatMap((group) => group.rows)].filter((row) => !row.disabled),
    [extraRows, shownGroups],
  );

  const rowIds = useMemo(
    () => new Map(navigableRows.map((row, index) => [row.key, `${listId}-opt-${index}`])),
    [navigableRows, listId],
  );

  const resolvedActiveKey = activeKey && navigableRows.some((row) => row.key === activeKey) ? activeKey : undefined;
  const activeDescendantId = resolvedActiveKey ? rowIds.get(resolvedActiveKey) : undefined;

  const stepActive = useCallback(
    (direction: 1 | -1) => {
      const count = navigableRows.length;
      if (!count) return undefined;
      const currentIndex = resolvedActiveKey ? navigableRows.findIndex((row) => row.key === resolvedActiveKey) : -1;
      const nextIndex =
        currentIndex < 0 ? (direction > 0 ? 0 : count - 1) : (currentIndex + direction + count) % count;
      return navigableRows[nextIndex]?.key;
    },
    [navigableRows, resolvedActiveKey],
  );

  const pickOption = useCallback(
    (option: RenderableOption | undefined) => {
      if (!option || option.disabled) return;
      onSelect(option.value);
      close(true);
    },
    [onSelect, close],
  );

  const openPicker = useCallback(() => {
    setQuery("");
    setProviderFilter(undefined);
    setActiveKey(undefined);
    setOpen(true);
  }, []);

  useEffect(() => {
    if (!open) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    const raf = requestAnimationFrame(() => {
      if (showSearch && !matchMedia("(pointer: coarse)").matches) {
        searchRef.current?.focus();
      } else {
        listRef.current?.focus({ preventScroll: true });
      }
      const selected = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
      selected?.scrollIntoView?.({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, disabled, showSearch]);

  useEffect(() => {
    if (!open || !activeDescendantId) return;
    if (hoveredRef.current) {
      hoveredRef.current = false;
      return;
    }
    document.getElementById(activeDescendantId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeDescendantId]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>, inInput: boolean) => {
    if (isComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveKey(stepActive(1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveKey(stepActive(-1));
    } else if (!inInput && event.key === "Home") {
      event.preventDefault();
      setActiveKey(navigableRows[0]?.key);
    } else if (!inInput && event.key === "End") {
      event.preventDefault();
      setActiveKey(navigableRows.at(-1)?.key);
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const chosen = resolvedActiveKey
        ? navigableRows.find((row) => row.key === resolvedActiveKey)
        : trimmedQuery
          ? navigableRows[0]
          : undefined;
      pickOption(chosen);
    } else if (event.key === "Escape" && trimmedQuery) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setActiveKey(undefined);
    }
  };

  const triggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      openPicker();
    }
  };

  const currentExtra = extraOptions.find((option) => option.value === value);
  const currentModel = currentExtra ? undefined : options.find((option) => option.name === value);
  const currentDisplay = currentExtra ? (currentExtra.display ?? currentExtra.label) : currentModel?.title;
  const currentTitle = currentExtra
    ? (currentExtra.title ?? (typeof currentExtra.label === "string" ? currentExtra.label : undefined))
    : currentModel?.tooltip;
  const currentIcon = currentExtra
    ? currentExtra.icon
    : currentModel
      ? (
          <MediaProviderMark
            provider={currentModel.provider}
            model={currentModel.name}
            name={currentModel.providerTitle}
            plugin={plugins.get(currentModel.provider)}
          />
        )
      : null;

  const showGroupHeadings = shownGroups.length > 0 && !(activeProvider && !trimmedQuery);

  const renderOption = (option: RenderableOption) => {
    const selected = option.value === value;
    const isActive = option.key === resolvedActiveKey;
    return (
      <button
        key={option.key}
        id={rowIds.get(option.key)}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        disabled={option.disabled}
        title={option.title}
        className={`ui-option media-picker-item${isActive ? " is-active" : ""}`}
        onPointerMove={() => {
          if (option.disabled || isActive) return;
          hoveredRef.current = true;
          setActiveKey(option.key);
        }}
        onClick={() => pickOption(option)}
      >
        {option.icon ? (
          <span className="ui-option-icon media-picker-icon" aria-hidden="true">
            {option.icon}
          </span>
        ) : null}
        <span className="media-picker-item-body">
          <span className="media-picker-item-name">{option.label}</span>
          {option.meta ? <span className="media-picker-item-meta">{option.meta}</span> : null}
        </span>
        {option.healthTone ? (
          <Badge tone={option.healthTone}>
            {t(option.healthTone === "danger" ? "settings.healthUnavailable" : "settings.healthDegraded")}
          </Badge>
        ) : null}
        {selected ? <Check size="sm" className="ui-option-check media-picker-check" aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <>
      {trigger ? (
        trigger({
          ref: anchor,
          onClick: () => (open ? close() : openPicker()),
          onKeyDown: triggerKeyDown,
          "aria-expanded": open,
          "aria-haspopup": "listbox",
        })
      ) : (
        <button
          ref={anchor}
          type="button"
          role="combobox"
          className="ui-select ui-select-sm"
          aria-label={label}
          aria-describedby={`${listId}-value`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          title={currentTitle}
          disabled={disabled}
          onClick={() => (open ? close() : openPicker())}
          onKeyDown={triggerKeyDown}
        >
          {currentIcon ? <span className="ui-option-icon">{currentIcon}</span> : null}
          <span id={`${listId}-value`} className={currentDisplay !== undefined ? "ui-select-value" : "ui-select-placeholder"}>
            {currentDisplay ?? placeholder}
          </span>
          <ChevronDown size="sm" className="ui-select-caret" />
        </button>
      )}
      <Popover
        open={open}
        onClose={() => close(false)}
        anchor={anchor}
        placement={placement}
        matchWidth={matchWidth}
        label={label}
        className={`media-picker${showSearch ? " has-search" : ""}`}
      >
        {showSearch ? (
          <div className="media-picker-search">
            <Search size="sm" aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              placeholder={t("models.search")}
              aria-label={t("models.search")}
              role="combobox"
              aria-expanded={navigableRows.length > 0}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeDescendantId}
              onChange={(event) => {
                const next = event.target.value;
                setQuery(next);
                const needle = next.trim().toLowerCase();
                if (!needle) {
                  setActiveKey(undefined);
                } else {
                  const words = needle.split(/\s+/).filter(Boolean);
                  const firstExtra = extraOptions.find((option) => {
                    if (option.disabled) return false;
                    const hay = `${option.searchText ?? (typeof option.label === "string" ? option.label : "")} ${typeof option.meta === "string" ? option.meta : ""} ${option.value}`.toLowerCase();
                    return words.every((word) => hay.includes(word));
                  });
                  if (firstExtra) {
                    setActiveKey(`extra:${firstExtra.value}`);
                  } else {
                    const firstModel = filterMediaModelOptions(options, next, undefined)[0];
                    setActiveKey(firstModel ? `model:${firstModel.name}` : undefined);
                  }
                }
              }}
              onKeyDown={(event) => onKeyDown(event, true)}
            />
            {query ? (
              <button
                type="button"
                className="ui-input-clear"
                aria-label={t("common.clear")}
                onClick={() => {
                  setQuery("");
                  setActiveKey(undefined);
                  searchRef.current?.focus();
                }}
              >
                <X size="xs" />
              </button>
            ) : null}
          </div>
        ) : null}
        {showFilters ? (
          <div className={`media-picker-filters${trimmedQuery ? " is-searching" : ""}`} role="group" aria-label={t("modelSelector.providers")}>
            <button
              type="button"
              aria-pressed={!trimmedQuery && !activeProvider}
              onClick={() => {
                setQuery("");
                setProviderFilter(undefined);
                setActiveKey(undefined);
                searchRef.current?.focus();
              }}
            >
              {t("modelSelector.allProviders")}
            </button>
            {allGroups.map((group) => {
              const selected = !trimmedQuery && activeProvider === group.provider;
              return (
                <button
                  key={group.provider}
                  type="button"
                  aria-pressed={selected}
                  aria-label={group.title}
                  title={group.title}
                  onClick={() => {
                    setQuery("");
                    setProviderFilter(group.provider);
                    setActiveKey(undefined);
                    searchRef.current?.focus();
                  }}
                >
                  <MediaProviderMark provider={group.provider} name={group.title} plugin={plugins.get(group.provider)} />
                  {selected ? <span className="media-picker-filter-name">{group.title}</span> : null}
                </button>
              );
            })}
          </div>
        ) : null}
        <div
          ref={listRef}
          id={listId}
          className="media-picker-list"
          role="listbox"
          tabIndex={-1}
          aria-label={label}
          aria-activedescendant={activeDescendantId}
          onKeyDown={(event) => onKeyDown(event, false)}
        >
          {extraRows.length > 0 ? <div className="media-picker-section">{extraRows.map(renderOption)}</div> : null}
          {extraRows.length > 0 && shownGroups.length > 0 ? <div className="ui-menu-separator" role="separator" /> : null}
          {status === "loading" ? (
            <p className="media-picker-empty" role="status">
              {loadingMessage}
            </p>
          ) : status === "failed" ? (
            <p className="media-picker-empty" role="status">
              {errorMessage}
            </p>
          ) : shownGroups.length > 0 ? (
            shownGroups.map((group) => (
              <div className="media-picker-group" role="group" aria-label={group.title} key={group.provider}>
                {showGroupHeadings ? (
                  <div className="media-picker-heading">
                    <MediaProviderMark provider={group.provider} name={group.title} plugin={group.plugin} size={12} />
                    <span>{group.title}</span>
                  </div>
                ) : null}
                {group.rows.map(renderOption)}
              </div>
            ))
          ) : !extraRows.length ? (
            <p className="media-picker-empty" role="status">
              {trimmedQuery ? t("modelSelector.noMatch") : (emptyMessage ?? t("canvas.noModels"))}
            </p>
          ) : null}
        </div>
        {footer ? <div className="media-picker-footer">{footer(() => close(true))}</div> : null}
      </Popover>
    </>
  );
}
