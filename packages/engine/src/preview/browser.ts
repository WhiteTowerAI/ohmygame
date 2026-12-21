// Which browser `omg play` and the Browser panel drive. No browser ships with the engine (yet):
// Chromium (default): OMG_BROWSER, then one Playwright already downloaded, then an installed one.
// WebKit (opt-in via `omg play --engine webkit`): OMG_WEBKIT, then Playwright's downloaded WebKit.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Browser, BrowserContext } from "playwright-core";
import { EngineError } from "../core/errors.ts";
import { bypassInUse, proxyInUse } from "../core/network.ts";

export type PlayEngine = "chromium" | "webkit";

/** What to do without one: most people have one of these, or can install it in a minute. */
export const BROWSER_HELP = "Install Google Chrome (google.com/chrome) or Microsoft Edge (microsoft.com/edge), then try again.";
/**
 * How to get Playwright's WebKit once, only when someone asks for `--engine webkit`: the build this engine's
 * playwright-core drives, which an unversioned `npx playwright-core` (the latest) may not download.
 */
let playwrightModule: Promise<typeof import("playwright-core")> | undefined;
function loadPlaywright(): Promise<typeof import("playwright-core")> {
  return (playwrightModule ??= import("playwright-core"));
}

let webkitInstallCache: string | undefined;
function webkitInstall(): string {
  return (webkitInstallCache ??= `npx playwright-core@${createRequire(import.meta.url)("playwright-core/package.json").version} install webkit`);
}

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

/** Where this engine's playwright-core wants its WebKit build, there or not. */
function webkitBuild(): string | undefined {
  try {
    const pw = createRequire(import.meta.url)("playwright-core") as typeof import("playwright-core");
    return pw.webkit.executablePath() || undefined;
  } catch {
    return undefined;
  }
}

/** Path to Playwright's WebKit when installed (or OMG_WEBKIT), or undefined when absent. */
export function findWebKit(): string | undefined {
  if (process.env.OMG_WEBKIT) return process.env.OMG_WEBKIT;
  const file = webkitBuild();
  return file && existsSync(file) ? file : undefined;
}

// The headless shell renders WebGL in software (SwiftShader) unless told otherwise: 2.6 fps
// against 63 on an M4 for a three.js scene (H5). Elsewhere software stays, as on CI.
const GPU_ARGS = process.platform === "darwin" ? ["--use-angle=metal"] : [];
const HEADLESS_HYGIENE_ARGS = [
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--no-first-run",
  ...(process.platform === "linux" ? ["--disable-dev-shm-usage"] : []),
];
const PROFILE_DISK_CACHE_BYTES = 64 * 1024 * 1024;

/** The browser found, or unavailable with how to get one; `what` says what it was wanted for. */
function needBrowser(what: string): string {
  const found = findBrowser();
  if (!found) throw new EngineError("unavailable", `No Chromium-based browser was found for ${what}. ${BROWSER_HELP}`);
  return found.path;
}

const couldNotStart = (where: string, next = BROWSER_HELP) => (cause: unknown) => {
  throw new EngineError("unavailable", `Could not start the browser at ${where}: ${cause instanceof Error ? cause.message.split("\n")[0] : String(cause)}`, { next });
};

export interface PlaywrightProxy {
  server: string;
  bypass: string;
  username?: string;
  password?: string;
}

const LOOPBACK_BYPASS = ["localhost", "127.0.0.1", "::1", "[::1]"] as const;

/** Translates OhMyGame's `network.proxy` and `network.bypass` into Playwright's proxy option, keeping loopback direct. */
export function playwrightProxy(value: string | undefined = proxyInUse(), bypassEntries: readonly string[] = bypassInUse()): PlaywrightProxy | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const bypass = [...new Set([...LOOPBACK_BYPASS, ...bypassEntries])].join(",");
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  const username = url.username ? decode(url.username) : undefined;
  const password = url.password ? decode(url.password) : undefined;
  return {
    server: `${url.protocol}//${url.host}`,
    bypass,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

/** Races `promise` against a timer so a hung browser call cannot stall the engine indefinitely. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label = "operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type BrowserProc = { pid?: number; kill?: (signal?: NodeJS.Signals) => boolean };

type BrowserInternal = Browser & {
  process?: () => BrowserProc | null;
  _connection?: {
    toImpl?: (target: unknown) => {
      options?: {
        browserProcess?: {
          process?: BrowserProc;
          kill?: () => Promise<void>;
        };
      };
    } | undefined;
  };
};

function readBrowserProcess(internal: BrowserInternal): {
  browserProcess?: { process?: BrowserProc; kill?: () => Promise<void> };
  proc?: BrowserProc | null;
} {
  let browserProcess: { process?: BrowserProc; kill?: () => Promise<void> } | undefined;
  try {
    browserProcess = internal._connection?.toImpl?.(internal)?.options?.browserProcess;
  } catch {
    browserProcess = undefined;
  }
  let proc: BrowserProc | null | undefined;
  try {
    proc = typeof internal.process === "function" ? internal.process() : undefined;
  } catch {
    proc = undefined;
  }
  return { browserProcess, proc: proc ?? browserProcess?.process };
}

/** Closes a Playwright browser or persistent context with a bounded timeout and SIGKILL fallback if the process hangs. */
async function closeWithFallback(close: () => Promise<void>, internal: BrowserInternal | undefined, timeoutMs = 5_000): Promise<void> {
  // Capture the child process handle before close() begins tearing down Playwright's connection map,
  // where `toImpl(browser)` or `browser.process()` can throw after a timeout.
  const captured = internal ? readBrowserProcess(internal) : {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closing = Promise.resolve()
    .then(close)
    .then(
      () => false,
      () => false,
    );
  const hung = await Promise.race([
    closing,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), timeoutMs);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  if (!hung) return;
  const current = internal ? readBrowserProcess(internal) : {};
  const browserProcess = captured.browserProcess ?? current.browserProcess;
  const proc = captured.proc ?? current.proc;
  if (proc?.pid) {
    try {
      process.kill(proc.pid, "SIGKILL");
    } catch {
      try {
        proc.kill?.("SIGKILL");
      } catch {}
    }
  } else {
    try {
      proc?.kill?.("SIGKILL");
    } catch {}
  }
  if (browserProcess?.kill) {
    try {
      await withTimeout(
        Promise.resolve().then(() => browserProcess.kill!()),
        2_000,
        "killing browser process",
      ).catch(() => {});
    } catch {}
  }
}

/** Closes a Playwright browser with a bounded timeout and SIGKILL fallback if the process hangs. */
export async function closeBrowser(browser: Browser, timeoutMs = 5_000): Promise<void> {
  await closeWithFallback(() => browser.close(), browser as BrowserInternal, timeoutMs);
}

/** Closes a persistent Playwright context with a bounded timeout and SIGKILL fallback if Chrome hangs. */
export async function closeContext(context: BrowserContext, timeoutMs = 5_000): Promise<void> {
  const internal = (context.browser() ?? undefined) as BrowserInternal | undefined;
  await closeWithFallback(() => context.close(), internal, timeoutMs);
}

const LINUX_SANDBOX_ERROR = /no usable sandbox|suid sandbox|zygote|user namespace|setuid_sandbox/i;

/** Runs a Chromium launch with `chromiumSandbox: true`, falling back only on Linux hosts whose kernel/AppArmor forbids userns sandboxes. */
async function launchSandboxed<T>(start: (chromiumSandbox: boolean) => Promise<T>): Promise<T> {
  try {
    return await start(true);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (process.platform === "linux" && LINUX_SANDBOX_ERROR.test(message)) {
      return await start(false);
    }
    throw cause;
  }
}

/** Starts the headless browser playtests use; fails as unavailable with how to get one. */
export async function launchBrowser(engine: PlayEngine = "chromium"): Promise<Browser> {
  const proxy = playwrightProxy();
  if (engine === "webkit") {
    const executablePath = findWebKit();
    if (!executablePath) {
      const expected = webkitBuild();
      const install = webkitInstall();
      // Another build there doesn't count: Playwright drives only the build it was made with.
      throw new EngineError("unavailable", `Playwright's WebKit${expected ? ` (${path.basename(path.dirname(expected))})` : ""} isn't installed for playtesting${expected ? `: there is no ${expected}` : ""}. Install it once with \`${install}\`, then try again.`, { next: install });
    }
    if (!existsSync(executablePath))
      throw new EngineError("unavailable", `OMG_WEBKIT is ${executablePath}, which isn't there.`, { next: "Point OMG_WEBKIT at Playwright's WebKit, or unset it." });
    const { webkit } = await loadPlaywright();
    return webkit.launch({ executablePath, headless: true, ...(proxy ? { proxy } : {}) }).catch(couldNotStart(executablePath, webkitInstall()));
  }
  const executablePath = needBrowser("playtesting");
  const { chromium } = await loadPlaywright();
  return launchSandboxed((chromiumSandbox) =>
    chromium.launch({ executablePath, headless: true, chromiumSandbox, ...(proxy ? { proxy } : {}), args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio", ...HEADLESS_HYGIENE_ARGS, ...GPU_ARGS] }),
  ).catch(couldNotStart(executablePath));
}

/** Starts the browser the Browser panel shows and agents browse with, keeping its sign-ins and cookies in `profile`. */
export async function launchProfile(profile: string, viewport: { width: number; height: number }, deviceScaleFactor = 2): Promise<BrowserContext> {
  const executablePath = needBrowser("browsing");
  const proxy = playwrightProxy();
  const { chromium } = await loadPlaywright();
  return launchSandboxed((chromiumSandbox) =>
    chromium.launchPersistentContext(profile, {
      executablePath,
      headless: true,
      chromiumSandbox,
      viewport,
      deviceScaleFactor,
      acceptDownloads: true,
      ...(proxy ? { proxy } : {}),
      args: [`--force-device-scale-factor=${deviceScaleFactor}`, `--disk-cache-size=${PROFILE_DISK_CACHE_BYTES}`, ...HEADLESS_HYGIENE_ARGS, ...GPU_ARGS],
    }),
  ).catch(couldNotStart(executablePath));
}
