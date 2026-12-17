// The sidebar's entries: the built-in pages and plugins' whole pages, in the order people keep and without the ones
// they hid. Kept in the engine's `ui.sidebar` setting (config.ts), so the desktop shell and a browser share it:
// ids in order, comma-separated, a leading - hiding one. Entries it doesn't name show after, in their usual order.
import { type ReactNode, useEffect, useState } from "react";
import { engine } from "./engine.ts";
import { t } from "./i18n.ts";
import { FolderWithFiles, FolderWithFilesBold, House, HouseBold, Plug, PlugBold, Skill, SkillBold, UsersGroupRounded, UsersGroupRoundedBold } from "./icons.ts";
import { keepLocal, keptLocal } from "./kept.ts";
import { PluginPageIcon, pluginPagePath, usePluginPages } from "./plugin-pages.tsx";

export interface SidebarEntry {
  id: string;
  label: string;
  href: string;
  icon: (active: boolean) => ReactNode;
  hidden: boolean;
}

const KEY = "ui.sidebar";

/** Named when asked, so they follow the language. */
const builtIns = (): Omit<SidebarEntry, "hidden">[] => [
  {
    id: "home",
    label: t("sidebar.home"),
    href: "/",
    icon: (active) => (active ? <HouseBold size="md" /> : <House size="md" />),
  },
  {
    id: "projects",
    label: t("sidebar.projects"),
    href: "/projects",
    icon: (active) => (active ? <FolderWithFilesBold size="md" /> : <FolderWithFiles size="md" />),
  },
  {
    id: "community",
    label: t("sidebar.community"),
    href: "/community",
    icon: (active) => (active ? <UsersGroupRoundedBold size="md" /> : <UsersGroupRounded size="md" />),
  },
  {
    id: "skills",
    label: t("sidebar.skills"),
    href: "/skills",
    icon: (active) => (active ? <SkillBold size="md" /> : <Skill size="md" />),
  },
  {
    id: "plugins",
    label: t("sidebar.plugins"),
    href: "/plugins",
    icon: (active) => (active ? <PlugBold size="md" /> : <Plug size="md" />),
  },
];

/** The setting as last read or saved; undefined until read, "" when unset. */
let kept: string | undefined;
let reading: Promise<void> | undefined;
const listeners = new Set<(value: string) => void>();

function read(): Promise<void> {
  reading ??= engine.run("config_get", { key: KEY }).then(
    (result) => void tell((result.data as { value?: string }).value ?? ""),
    () => void tell(""),
  );
  return reading;
}

function tell(value: string): void {
  kept = value;
  keepLocal("sidebar-entries", value);
  for (const listener of listeners) listener(value);
}

/** Every entry, in the kept order, hidden ones included. */
export function arrange(all: Omit<SidebarEntry, "hidden">[], value: string): SidebarEntry[] {
  const tokens = value
    .split(",")
    .map((each) => each.trim())
    .filter(Boolean);
  const hidden = new Set(tokens.filter((each) => each.startsWith("-")).map((each) => each.slice(1)));
  const order = tokens.map((each) => each.replace(/^-/, ""));
  const placed = order.flatMap((id) => all.filter((entry) => entry.id === id));
  const rest = all.filter((entry) => !order.includes(entry.id));
  return [...placed, ...rest].map((entry) => ({
    ...entry,
    hidden: hidden.has(entry.id),
  }));
}

/** The sidebar's entries, with a way to keep a new order or visibility; `undefined` saves the usual one. */
export function useSidebarEntries(): {
  entries: SidebarEntry[];
  customized: boolean;
  save: (entries: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => Promise<void>;
} {
  const [value, setValue] = useState(() => kept ?? keptLocal("sidebar-entries", (raw) => (typeof raw === "string" ? raw : undefined)) ?? "");
  useEffect(() => {
    listeners.add(setValue);
    if (kept === undefined) void read();
    else setValue(kept);
    return () => void listeners.delete(setValue);
  }, []);
  const pages = usePluginPages("sidebar") ?? [];
  const all = [
    ...builtIns(),
    ...pages.map((page) => ({
      id: `plugin:${page.plugin}:${page.id}`,
      label: page.title,
      href: pluginPagePath(page),
      icon: () => <PluginPageIcon page={page} />,
    })),
  ];
  const entries = arrange(all, value);
  const save = async (next: Pick<SidebarEntry, "id" | "hidden">[] | undefined) => {
    const ids = new Set(next?.map((entry) => entry.id));
    // Plugins away for now keep their place for when they're back.
    const away = value
      .split(",")
      .map((each) => each.trim())
      .filter((each) => each && !ids.has(each.replace(/^-/, "")));
    const usual = !next || (next.every((entry, index) => !entry.hidden && entry.id === all[index]?.id) && !away.length);
    const written = usual ? "" : [...next.map((entry) => `${entry.hidden ? "-" : ""}${entry.id}`), ...away].join(",");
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
  return { entries, customized: value !== "", save };
}
