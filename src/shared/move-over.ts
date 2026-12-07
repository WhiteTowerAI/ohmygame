/** Getting the new OhMyGame: `unsupported` where it has no desktop app (Linux), so the page links to the website. */
export type MoveOverState =
  | { status: "unsupported" }
  | { status: "ready" }
  | { status: "installing" }
  | { status: "installed" }
  | { status: "failed"; message: string };
