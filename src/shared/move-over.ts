/** Getting the new OhMyGame: `unsupported` where it has no desktop app (Linux), so the page links to the website. */
export type MoveOverState =
  | { status: "unsupported" }
  | { status: "ready" }
  | { status: "installing" }
  | { status: "installed" }
  | { status: "failed"; message: string };

/** What the new OhMyGame got: its project folders, keys by its provider ids, custom providers by name. */
export interface MoveOverReport {
  projects: string[];
  keys: string[];
  providers: string[];
  proxy: boolean;
  /** What didn't come, with why. */
  failed: string[];
}
