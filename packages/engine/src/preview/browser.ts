// Which Chromium `omg play` drives. No browser ships with the engine (yet):
// OMG_BROWSER, then one Playwright already downloaded, then an installed one.
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const BROWSER_HELP = "npx playwright install chromium-headless-shell";

function playwrightCache(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "ms-playwright");
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "ms-playwright");
}

/** Playwright's headless shells, newest first. */
function downloaded(): string[] {
  const cache = playwrightCache();
  let names: string[];
  try {
    names = readdirSync(cache);
  } catch {
    return [];
  }
  const revision = (name: string) => Number(name.split("-").pop()) || 0;
  const executable = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
  return names
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort((a, b) => revision(b) - revision(a))
    .flatMap((name) => {
      const folder = path.join(cache, name);
      try {
        return readdirSync(folder)
          .filter((sub) => sub.startsWith("chrome-headless-shell-"))
          .map((sub) => path.join(folder, sub, executable));
      } catch {
        return [];
      }
    });
}

function installed(): string[] {
  if (process.platform === "darwin")
    return ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"].map((app) => `/Applications/${app}.app/Contents/MacOS/${app}`);
  if (process.platform === "win32") {
    const roots = [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    return roots.flatMap((root) => [path.join(root, "Google/Chrome/Application/chrome.exe"), path.join(root, "Microsoft/Edge/Application/msedge.exe")]);
  }
  return ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"];
}

/** The browser to use and where it was found, or undefined when there is none. */
export function findBrowser(): { path: string; from: "OMG_BROWSER" | "playwright" | "installed" } | undefined {
  if (process.env.OMG_BROWSER) return { path: process.env.OMG_BROWSER, from: "OMG_BROWSER" };
  const shell = downloaded().find((file) => existsSync(file));
  if (shell) return { path: shell, from: "playwright" };
  const app = installed().find((file) => existsSync(file));
  return app ? { path: app, from: "installed" } : undefined;
}
