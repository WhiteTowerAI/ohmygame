import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The prepared preinstalled plugins, with Game Studio and Web Game Studio
// beside them as they were before they became preinstalled Skills: the tests'
// examples of plugins that only add Skills and apply by themselves.

let folder: Promise<string> | undefined;

/** A folder of bundled plugins: the prepared ones and the two Studio fixtures. Made once per test file. */
export function bundledWithStudios(): Promise<string> {
  return folder ??= (async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-studio-plugins-"));
    await cp(path.resolve(import.meta.dirname, "../.runtime/preinstalled-plugin-sources"), directory, { recursive: true });
    for (const name of ["game-studio", "web-game-studio"])
      await cp(path.join(import.meta.dirname, "fixtures", "studio-plugins", name), path.join(directory, name), { recursive: true });
    return directory;
  })();
}
