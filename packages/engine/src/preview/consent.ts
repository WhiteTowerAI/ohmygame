// Per-app consent store for native window playtesting (dsh Bundle ID / executable path model).
// Decisions bind to stable OS identity (`bundleId` on macOS, normalized executable path on Windows/Linux),
// never spoofable window titles. Stored via `packages/engine/src/core/stored.ts`.
import path from "node:path";
import type { PlaytestAppConsent, PlaytestWindowInfo } from "@omg/protocol";
import { readStored, refuseUnreadable, writeStored } from "../core/stored.ts";

const CONSENT_FILE = "playtest-apps.json";

interface StoredConsentFile {
  version: 1;
  rules: PlaytestAppConsent[];
}

function normalizeAppId(raw: string): string {
  return raw.trim();
}

/** Stable app identity for consent checks: Bundle ID (macOS) → normalized executable path → session-only pid fallback. */
export function appIdentityOf(win: Pick<PlaytestWindowInfo, "bundleId" | "executablePath" | "pid" | "appId">): { appId: string; persistable: boolean } {
  if (win.bundleId?.trim()) return { appId: `bundle:${win.bundleId.trim()}`, persistable: true };
  if (win.executablePath?.trim()) {
    const clean = path.normalize(win.executablePath.trim());
    const id = process.platform === "win32" || process.platform === "darwin" ? clean.toLowerCase() : clean;
    return { appId: `exe:${id}`, persistable: true };
  }
  if (win.appId?.trim() && !win.appId.startsWith("pid:")) return { appId: win.appId.trim(), persistable: true };
  return { appId: `pid:${win.pid}`, persistable: false };
}

function parseRules(raw: unknown): StoredConsentFile | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as { version?: unknown; rules?: unknown };
  if (obj.version !== 1 || !Array.isArray(obj.rules)) return undefined;
  const rules: PlaytestAppConsent[] = [];
  for (const item of obj.rules) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.appId !== "string" || !r.appId.trim()) continue;
    if (typeof r.appName !== "string") continue;
    if (r.decision !== "allow" && r.decision !== "deny") continue;
    if (r.scope !== "project" && r.scope !== "always") continue;
    rules.push({
      appId: r.appId.trim(),
      appName: r.appName,
      decision: r.decision,
      scope: r.scope,
      ...(typeof r.project === "string" && r.project ? { project: r.project } : {}),
      updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : new Date().toISOString(),
    });
  }
  return { version: 1, rules };
}

export class PlaytestAppConsentStore {
  readonly #file: string;
  readonly #sessionRules = new Map<string, PlaytestAppConsent>();

  constructor(home: string) {
    this.#file = path.join(home, CONSENT_FILE);
  }

  #readPersisted(): PlaytestAppConsent[] {
    return readStored(this.#file, { version: 1, rules: [] } as StoredConsentFile, parseRules).value.rules;
  }

  #writePersisted(rules: PlaytestAppConsent[]): void {
    refuseUnreadable(readStored(this.#file, { version: 1, rules: [] } as StoredConsentFile, parseRules), this.#file);
    writeStored(this.#file, { version: 1, rules } satisfies StoredConsentFile);
  }

  /** Lists all active consent rules (persisted + session-scoped), optionally filtered to a project. */
  list(project?: string): PlaytestAppConsent[] {
    const persisted = this.#readPersisted().filter((rule) => !project || rule.scope === "always" || rule.project === project);
    const session = [...this.#sessionRules.values()].filter((rule) => !project || !rule.project || rule.project === project);
    return [...persisted, ...session];
  }

  /** Checks effective decision for `appId` in `project`: project rule → global rule → session rule → `"ask"`. */
  check(appId: string, project: string): "allow" | "deny" | "ask" {
    const key = normalizeAppId(appId);
    const persisted = this.#readPersisted();
    const projectRule = persisted.find((r) => r.appId === key && r.scope === "project" && r.project === project);
    if (projectRule) return projectRule.decision;
    const globalRule = persisted.find((r) => r.appId === key && r.scope === "always");
    if (globalRule) return globalRule.decision;
    const sessionKey = `${project}\0${key}`;
    const sessionRule = this.#sessionRules.get(sessionKey) ?? this.#sessionRules.get(`*\0${key}`);
    if (sessionRule) return sessionRule.decision;
    return "ask";
  }

  /** Records an allow or deny decision (session-only in memory; project/always persisted to disk). */
  set(rule: { appId: string; appName: string; decision: "allow" | "deny"; scope: "session" | "project" | "always"; project?: string }): PlaytestAppConsent {
    const appId = normalizeAppId(rule.appId);
    const entry: PlaytestAppConsent = {
      appId,
      appName: rule.appName || appId,
      decision: rule.decision,
      scope: appId.startsWith("pid:") ? "session" : rule.scope,
      ...(rule.project && rule.scope !== "always" ? { project: rule.project } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (entry.scope === "session") {
      this.#sessionRules.set(`${entry.project ?? "*"}\0${appId}`, entry);
      return entry;
    }
    const rules = this.#readPersisted().filter(
      (existing) => !(existing.appId === appId && existing.scope === entry.scope && existing.project === entry.project),
    );
    rules.push(entry);
    this.#writePersisted(rules);
    return entry;
  }

  /** Revokes all matching rules for `appId` (optionally scoped to `project`), returning true if anything was removed. */
  revoke(appId: string, project?: string): boolean {
    const key = normalizeAppId(appId);
    let removed = false;
    for (const [mapKey, rule] of this.#sessionRules) {
      if (rule.appId === key && (!project || !rule.project || rule.project === project)) {
        this.#sessionRules.delete(mapKey);
        removed = true;
      }
    }
    const persisted = this.#readPersisted();
    const kept = persisted.filter((rule) => {
      const match = rule.appId === key && (!project || rule.scope === "always" || rule.project === project);
      if (match) removed = true;
      return !match;
    });
    if (kept.length !== persisted.length) this.#writePersisted(kept);
    return removed;
  }
}
