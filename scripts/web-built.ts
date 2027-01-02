// The web scripts serve apps/web/dist: stop when it's older than the sources, so a check never passes or fails
// against yesterday's UI (`bun run build:web` was forgotten twice in M6).
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

function newest(folder: string): number {
  let latest = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) latest = Math.max(latest, statSync(path.join(entry.parentPath, entry.name)).mtimeMs);
  return latest;
}

export function assertWebBuilt(root: string): void {
  const web = path.join(root, "apps/web");
  const built = path.join(web, "dist/index.html");
  const pluginUi = path.join(root, "sdk/plugin-ui");
  const sources = Math.max(
    newest(path.join(web, "src")),
    statSync(path.join(web, "index.html")).mtimeMs,
    statSync(path.join(web, "package.json")).mtimeMs,
    existsSync(pluginUi) ? newest(pluginUi) : 0,
  );
  if (!existsSync(built) || statSync(built).mtimeMs < sources) {
    console.error("apps/web/dist is older than apps/web/src or sdk/plugin-ui: run `bun run build:web` first.");
    process.exit(2);
  }
}
