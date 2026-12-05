// The panels a project can show, built-in and plugins' alike, in one registry: the tabs, the + menu and the areas
// all read it (as OhMyGame's PanelDef in panel-layout.tsx). A panel is its id, name, icon and what it shows.
import type { ReactNode } from "react";
import { ChatSquare, Code2, GalleryWide, Gamepad2, Image, Plug, Running, type IconComponent } from "../icons.ts";
import { t } from "../i18n.ts";

export type BuiltIn = "chat" | "game" | "canvas" | "playtest" | "assets" | "files";
/** A built-in panel, or a plugin's (`plugin:<name>`). */
export type PanelId = BuiltIn | `plugin:${string}`;

export interface PanelDef {
  id: PanelId;
  title: string;
  /** What its tab reads where that isn't its name, as the chat's conversation. */
  heading?: string;
  icon: IconComponent;
  /** Opened from the + menu and closed again; the others always stay. */
  closable: boolean;
  /** A count on its tab. */
  badge?: number;
  /** Its controls, in its area's tab strip while it is in front. */
  toolbar?: ReactNode;
  content: () => ReactNode;
}

const BUILT_IN: Record<BuiltIn, { icon: IconComponent; title: () => string; closable: boolean }> = {
  chat: { icon: ChatSquare, title: () => t("panels.chat"), closable: false },
  game: { icon: Gamepad2, title: () => t("panels.game"), closable: false },
  canvas: { icon: GalleryWide, title: () => t("panels.canvas"), closable: false },
  playtest: { icon: Running, title: () => t("panels.playtest"), closable: true },
  assets: { icon: Image, title: () => t("panels.assets"), closable: true },
  files: { icon: Code2, title: () => t("panels.files"), closable: true },
};

export const BUILT_INS = Object.keys(BUILT_IN) as BuiltIn[];
export const isPluginPanel = (id: string): id is `plugin:${string}` => id.startsWith("plugin:");
/** Whether a panel opens from the + menu and closes again, so is kept among the open ones. */
export const isClosable = (id: string) => isPluginPanel(id) || BUILT_IN[id as BuiltIn]?.closable === true;

/** A built-in panel, with what it shows and its controls. */
export function builtInPanel(id: BuiltIn, content: () => ReactNode, extra: Pick<PanelDef, "heading" | "badge" | "toolbar"> = {}): PanelDef {
  const { icon, title, closable } = BUILT_IN[id];
  return { id, title: title(), icon, closable, content, ...extra };
}

/** A plugin's panel, named after the plugin: pixel-sprites is "Pixel sprites". */
export function pluginPanel(plugin: string, content: () => ReactNode): PanelDef {
  return { id: `plugin:${plugin}`, title: plugin.replace(/^./, (letter) => letter.toUpperCase()).replaceAll("-", " "), icon: Plug, closable: true, content };
}
