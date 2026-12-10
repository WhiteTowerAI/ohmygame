// Which browser `omg play` and the Browser panel drive. No browser ships with the engine (yet):
// Chromium (default): OMG_BROWSER, then one Playwright already downloaded, then an installed one.
// WebKit (opt-in via `omg play --engine webkit`): OMG_WEBKIT, then Playwright's downloaded WebKit.
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, webkit, type Browser, type BrowserContext } from "playwright-core";
import { EngineError } from "../core/errors.ts";

export type PlayEngine = "chromium" | "webkit";

/** What to do without one: most people have one of these, or can install it in a minute. */
export const BROWSER_HELP = "Install Google Chrome (google.com/chrome) or Microsoft Edge (microsoft.com/edge), then try again.";
/** How to get Playwright's WebKit once, only when someone asks for `--engine webkit`. */
export const WEBKIT_INSTALL = "npx playwright-core install webkit";
export const WEBKIT_HELP = `Install Playwright's WebKit once with \`${WEBKIT_INSTALL}\`, then try again.`;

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
  return ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"];
}

/** The browser to use and where it was found, or undefined when there is none. */
export function findBrowser(): { path: string; from: "OMG_BROWSER" | "playwright" | "installed" } | undefined {
  if (process.env.OMG_BROWSER) return { path: process.env.OMG_BROWSER, from: "OMG_BROWSER" };
  const shell = downloaded().find((file) => existsSync(file));
  if (shell) return { path: shell, from: "playwright" };
  const app = installed().find((file) => existsSync(file));
  return app ? { path: app, from: "installed" } : undefined;
}

/** Playwright's WebKit when installed (or OMG_WEBKIT), or undefined when absent. */
export function findWebKit(): { path: string; from: "OMG_WEBKIT" | "playwright" } | undefined {
  if (process.env.OMG_WEBKIT) return { path: process.env.OMG_WEBKIT, from: "OMG_WEBKIT" };
  try {
    const file = webkit.executablePath();
    return file && existsSync(file) ? { path: file, from: "playwright" } : undefined;
  } catch {
    return undefined;
  }
}

// The headless shell renders WebGL in software (SwiftShader) unless told otherwise: 2.6 fps
// against 63 on an M4 for a three.js scene (H5). Elsewhere software stays, as on CI.
const GPU_ARGS = process.platform === "darwin" ? ["--use-angle=metal"] : [];

/** The browser found, or unavailable with how to get one; `what` says what it was wanted for. */
function needBrowser(what: string): string {
  const found = findBrowser();
  if (!found) throw new EngineError("unavailable", `No Chromium-based browser was found for ${what}. ${BROWSER_HELP}`);
  return found.path;
}

const couldNotStart = (where: string, next = BROWSER_HELP) => (cause: unknown) => {
  throw new EngineError("unavailable", `Could not start the browser at ${where}: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`, { next });
};

/** Starts the headless browser playtests use; fails as unavailable with how to get one. */
export async function launchBrowser(engine: PlayEngine = "chromium"): Promise<Browser> {
  if (engine === "webkit") {
    const found = findWebKit();
    if (!found) throw new EngineError("unavailable", `Playwright's WebKit isn't installed for playtesting. ${WEBKIT_HELP}`, { next: WEBKIT_INSTALL });
    if (!existsSync(found.path))
      throw new EngineError("unavailable", `OMG_WEBKIT is ${found.path}, which isn't there.`, { next: "Point OMG_WEBKIT at Playwright's WebKit, or unset it." });
    return webkit.launch({ executablePath: found.path, headless: true }).catch(couldNotStart(found.path, WEBKIT_INSTALL));
  }
  const executablePath = needBrowser("playtesting");
  return chromium.launch({ executablePath, headless: true, args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio", ...GPU_ARGS] }).catch(couldNotStart(executablePath));
}

/** Starts the browser the Browser panel shows and agents browse with, keeping its sign-ins and cookies in `profile`. */
export async function launchProfile(profile: string, viewport: { width: number; height: number }): Promise<BrowserContext> {
  const executablePath = needBrowser("browsing");
  return chromium.launchPersistentContext(profile, { executablePath, headless: true, viewport, acceptDownloads: true, args: GPU_ARGS }).catch(couldNotStart(executablePath));
}
