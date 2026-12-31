// The sidebar's entries: the built-in primary pages and installed plugins' whole pages (`place: "sidebar"`),
// kept in the engine's `ui.sidebar` setting (config.ts), so the desktop shell, CLI, and browsers share it:
// ids in order, comma-separated, a leading - hiding one. Entries it doesn't name show after, in their usual order.
// Built-in entries render in the fixed top navigation; plugin pages render in the scrollable Apps section below.
import { type ReactNode, useEffect, useState } from "react";
import { engine, onNewEvents, onResync } from "./engine.ts";
import { t } from "./i18n.ts";
import { FolderWithFiles, FolderWithFilesBold, House, HouseBold, Plug, PlugBold, Skill, SkillBold, UsersGroupRounded, UsersGroupRoundedBold } from "./icons.ts";
import { keepLocal, keptLocal } from "./kept.ts";
import { PluginPageIcon, pluginPagePath, usePluginPages } from "./plugin-pages.tsx";
import { arrange, type SidebarEntryKind, splitSidebarEntries } from "./sidebar-order.ts";

export interface SidebarEntry {
  id: string;
  kind: SidebarEntryKind;
  label: string;
  href: string;
  icon: (active: boolean) => ReactNode;
  hidden: boolean;
  /** Plugin slug when `kind === "plugin"`. */
  plugin?: string;
  /** Plugin icon data URL when `kind === "plugin"`. */
  iconUrl?: string;
}

const KEY = "ui.sidebar";
const MAX_SIDEBAR_TOKENS = 64;

/** Named when asked, so they follow the language. */
const builtIns = (): Omit<SidebarEntry, "hidden">[] => [
  {
    id: "home",
    kind: "builtin",
    label: t("sidebar.home"),
    href: "/",
    icon: (active) => (active ? <HouseBold size="md" /> : <House size="md" />),
  },
  {
    id: "projects",
    kind: "builtin",
    label: t("sidebar.projects"),
    href: "/projects",
    icon: (active) => (active ? <FolderWithFilesBold size="md" /> : <FolderWithFiles size="md" />),
  },
  {
    id: "community",
    kind: "builtin",
    label: t("sidebar.community"),
    href: "/community",
    icon: (active) => (active ? <UsersGroupRoundedBold size="md" /> : <UsersGroupRounded size="md" />),
  },
  {
    id: "skills",
    kind: "builtin",
    label: t("sidebar.skills"),
    href: "/skills",
    icon: (active) => (active ? <SkillBold size="md" /> : <Skill size="md" />),
  },
  {
    id: "plugins",
    kind: "builtin",
    label: t("sidebar.plugins"),
    href: "/plugins",
    icon: (active) => (active ? <PlugBold size="md" /> : <Plug size="md" />),
  },
];

/** The setting as last read or saved; undefined until read, "" when unset. */
let kept: string | undefined;
let reading: Promise<void> | undefined;
let readSeq = 0;
let watching = false;
const listeners = new Set<(value: string) => void>();

function read(force = false): Promise<void> {
  if (!force && reading) return reading;
  const seq = ++readSeq;
  const run = engine
    .run("config_get", { key: KEY })
    .then(
      (result) => {
        if (seq === readSeq) tell((result.data as { value?: string }).value ?? "");
      },
      () => {
        if (seq === readSeq && kept === undefined) tell("");
      },
    )
    .finally(() => {
      if (reading === run) reading = undefined;
    });
  reading = run;
  return run;
}

function watchConfig(): void {
  if (watching) return;
  watching = true;
  onNewEvents((event) => {
    if (event.type !== "config.changed") return;
    const changedKey = (event.data as { key?: string } | undefined)?.key;
    if (!changedKey || changedKey === KEY) void read(true);
  });
  onResync(() => void read(true));
}

function tell(value: string): void {
  kept = value;
  keepLocal("sidebar-entries", value);
  for (const listener of listeners) listener(value);
}

/** The sidebar's entries, with a way to keep a new order or visibility; `undefined` saves the usual one. */
export function useSidebarEntries(): {
  entries: SidebarEntry[];
  core: SidebarEntry[];
  apps: SidebarEntry[];
  customized: boolean;
  save: (entries: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => Promise<void>;
} {
  const [value, setValue] = useState(() => kept ?? keptLocal("sidebar-entries", (raw) => (typeof raw === "string" ? raw : undefined)) ?? "");
  useEffect(() => {
    watchConfig();
    listeners.add(setValue);
    if (kept === undefined) void read();
    else setValue(kept);
    return () => void listeners.delete(setValue);
  }, []);
  const pages = usePluginPages("sidebar") ?? [];
  const all: Omit<SidebarEntry, "hidden">[] = [
    ...builtIns(),
    ...pages.map((page) => ({
      id: `plugin:${page.plugin}:${page.id}`,
      kind: "plugin" as const,
      label: page.title,
      href: pluginPagePath(page),
      icon: () => <PluginPageIcon page={page} size="sidebar" />,
      plugin: page.plugin,
      ...(page.icon ? { iconUrl: page.icon } : {}),
    })),
  ];
  const arranged = arrange(all, value);
  const { core, apps } = splitSidebarEntries(arranged);
  const entries = [...core, ...apps];
  const save = async (next: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => {
    const ids = new Set(next?.map((entry) => entry.id));
    // Plugins away for now keep their place for when they're back (trimmed only if needed to respect the 64-entry cap).
    const away = value
      .split(",")
      .map((each) => each.trim())
      .filter((each) => each && !ids.has(each.replace(/^-/, "")));
    const usual = !next || (next.length === all.length && next.every((entry, index) => !entry.hidden && entry.id === all[index]?.id) && !away.length);
    const activeTokens = next ? next.map((entry) => `${entry.hidden ? "-" : ""}${entry.id}`) : [];
    const keptAway = away.slice(0, Math.max(0, MAX_SIDEBAR_TOKENS - activeTokens.length));
    const written = usual ? "" : [...activeTokens, ...keptAway].join(",");
    const before = value;
    tell(written);
    try {
      if (written) await engine.run("config_set", { key: KEY, value: written }, { yes: true });
      else await engine.run("config_unset", { key: KEY }, { yes: true });
    } catch (cause) {
      tell(before);
      throw cause;
    }
  };
  return { entries, core, apps, customized: value !== "", save };
}
