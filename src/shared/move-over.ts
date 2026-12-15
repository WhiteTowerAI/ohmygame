/** Getting the new OhMyGame: `unsupported` where it has no desktop app (Linux), so the page links to the website. */
export type MoveOverState =
  | { status: "unsupported" }
  | { status: "ready" }
  | { status: "installing"; phase?: "downloading" | "verifying" | "installing"; receivedBytes?: number; totalBytes?: number }
  | { status: "installed"; appPath: string; omgPath: string; staged?: boolean }
  | { status: "failed"; message: string };

/** UI choices kept in the legacy renderer's localStorage and passed to the daemon on move-over. */
export interface MoveOverUiPrefs {
  language?: string;
  appearance?: string;
  palette?: string;
  chatFont?: string;
  openTo?: string;
  sendKey?: string;
  runNotifications?: boolean;
  runSound?: boolean;
  keepAwake?: boolean;
  autoUpdate?: boolean;
}

/** What the new OhMyGame got. */
export interface MoveOverReport {
  projects: string[];
  chats: number;
  keys: string[];
  providers: string[];
  plugins: string[];
  skills: string[];
  mcpServers: string[];
  proxy: boolean;
  archivePath?: string;
  /** Lightweight Markdown inventory listing original and migrated paths (no secrets). */
  guidePath?: string;
  /** Projects registered in place at their legacy folder because disk space was too low to copy. */
  keptInPlace?: string[];
  /** Agent setup targets deferred until after the macOS staged bundle swap. */
  pendingSetup?: string[];
  /** What didn't come, with why (all secrets redacted). */
  failed: string[];
}

/** Result of exporting a lightweight Markdown guide with data directory and project locations. */
export interface MoveOverGuideResult {
  path: string;
  dataDirectory: string;
  projects: number;
}

/** Result of exporting a manual ZIP backup of legacy chats, plugin projects and unmigrated plugins. */
export interface MoveOverBackupResult {
  path: string;
  chats: number;
  pluginProjects: number;
  legacyPlugins: number;
}
