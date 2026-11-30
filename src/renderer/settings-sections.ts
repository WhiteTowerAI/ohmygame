import { Bell, Cpu, History, Globe2, InfoCircle, Key, Palette as PaletteIcon, Plug, Routing, Server, SettingsMinimal, User } from "./icons.js";
import type { SettingsSection } from "./routes.js";
import { t } from "./i18n.js";

// Sections in groups, as in the lab: the app itself, AI, what other tools
// connect through, then the account. Billing stays hidden until it ships;
// its page still answers its link.
export const SETTINGS_NAV: Array<{ heading?: string; items: Array<{ section: SettingsSection; label: string; icon: typeof SettingsMinimal }> }> = [
  { items: [
    { section: "general", label: t("settings.nav.general"), icon: SettingsMinimal },
    { section: "appearance", label: t("settings.nav.appearance"), icon: PaletteIcon },
    // Only the desktop app shows system notifications.
    ...(typeof window !== "undefined" && window.ohMyGameDesktop?.notifications ? [{ section: "notifications" as const, label: t("settings.nav.notifications"), icon: Bell }] : []),
  ] },
  { heading: t("settings.nav.ai"), items: [
    { section: "agents", label: t("settings.nav.agents"), icon: Cpu },
    { section: "providers", label: t("settings.nav.providers"), icon: Key },
    { section: "web-search", label: t("settings.nav.webSearch"), icon: Globe2 },
    { section: "usage", label: t("settings.nav.usage"), icon: History },
  ] },
  { heading: t("settings.nav.connections"), items: [
    { section: "connections", label: t("settings.nav.mcpConnections"), icon: Plug },
    { section: "mcp-server", label: t("settings.nav.mcpServer"), icon: Server },
    { section: "network", label: t("settings.nav.network"), icon: Routing },
  ] },
  { heading: t("settings.nav.accountGroup"), items: [
    { section: "account", label: t("settings.nav.account"), icon: User },
    { section: "about", label: t("settings.nav.about"), icon: InfoCircle },
  ] },
];
