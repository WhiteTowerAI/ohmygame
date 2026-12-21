// `bun run dev` serves the UI with hot reload and passes /v1 to a running engine
// (OMG_ENGINE_URL, from `omg status --json`). Sign in with `omg open --no-browser`,
// then open the printed /login#… path on the dev server's address instead.
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite";

const engine = process.env.OMG_ENGINE_URL ?? "http://127.0.0.1:0";
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN?.trim();
const versionSource = readFileSync(path.resolve(import.meta.dirname, "../../packages/engine/src/core/version.ts"), "utf8");
const appVersion = versionSource.match(/ENGINE_VERSION\s*=\s*"([^"]+)"/)?.[1] ?? "";

/**
 * `virtual:plugin-ui`: OhMyGame's page components (sdk/plugin-ui, published as @ohmygame/plugin-ui) as one module and
 * its stylesheet, for a plugin page that asks for them (pages/plugin-panel.tsx). A page has no origin to load files
 * from, so they go in as text. They come from this repository, so the app ships the ones its pages are tested with.
 */
function pluginUi(): Plugin {
  const id = "virtual:plugin-ui";
  return {
    name: "omg-plugin-ui",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    async load(resolved) {
      if (resolved !== `\0${id}`) return undefined;
      const root = path.resolve(import.meta.dirname, "../../sdk/plugin-ui");
      const stylesheet = path.join(root, "plugin-ui.css");
      const bundled = await build({
        configFile: false,
        logLevel: "silent",
        build: { write: false, minify: true, target: "es2023", lib: { entry: path.join(root, "ui/1/index.js"), formats: ["es"], fileName: "ui" } },
      });
      const output = (Array.isArray(bundled) ? bundled[0] : bundled) as { output: { type: string; code?: string }[] };
      const script = output.output.filter((chunk) => chunk.type === "chunk").map((chunk) => chunk.code).join("\n");
      // In a <script> element the text can't hold its end tag.
      return `export const css = ${JSON.stringify(await readFile(stylesheet, "utf8"))};\nexport const script = ${JSON.stringify(script.replaceAll("</script", "<\\/script"))};`;
    },
  };
}

/**
 * `virtual:changelog`: recent release entries parsed from root `CHANGELOG.md` at build/dev time, for Settings › About.
 */
function changelog(): Plugin {
  const id = "virtual:changelog";
  return {
    name: "omg-changelog",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    async load(resolved) {
      if (resolved !== `\0${id}`) return undefined;
      const text = await readFile(path.resolve(import.meta.dirname, "../../CHANGELOG.md"), "utf8").catch(() => "");
      const versionSource = await readFile(path.resolve(import.meta.dirname, "../../packages/engine/src/core/version.ts"), "utf8").catch(() => "");
      const appVersion = versionSource.match(/ENGINE_VERSION\s*=\s*"([^"]+)"/)?.[1] ?? "";
      const entries: { version: string; date?: string; notes: string }[] = [];
      let current: { version: string; date?: string; lines: string[] } | undefined;
      for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
        const match = line.match(/^##\s+\[?([^\]\s]+)\]?(?:\s+-\s+(\d{4}-\d{2}-\d{2}))?/);
        if (match) {
          if (current) entries.push({ version: current.version, ...(current.date ? { date: current.date } : {}), notes: current.lines.join("\n").trim() });
          const version = match[1]!.replace(/^v/, "");
          current = version.toLowerCase() === "unreleased" ? undefined : { version, date: match[2], lines: [] };
        } else if (current) {
          current.lines.push(line);
        }
      }
      if (current) entries.push({ version: current.version, ...(current.date ? { date: current.date } : {}), notes: current.lines.join("\n").trim() });
      return `export const version = ${JSON.stringify(appVersion)};\nexport const entries = ${JSON.stringify(entries.slice(0, 12))};`;
    },
  };
}

export default defineConfig({
  define: {
    __OMG_APP_VERSION__: JSON.stringify(appVersion),
  },
  plugins: [
    react(),
    pluginUi(),
    changelog(),
    ...(sentryAuthToken
      ? [
          sentryVitePlugin({
            org: process.env.SENTRY_ORG?.trim() || "whitetower-hk-limited",
            project: process.env.SENTRY_PROJECT?.trim() || "ohmygame",
            authToken: sentryAuthToken,
            telemetry: false,
            release: { name: `ohmygame@${appVersion}`, inject: false },
            sourcemaps: { filesToDeleteAfterUpload: ["dist/**/*.map"] },
          }),
        ]
      : []),
  ],
  server: {
    // Match the engine's serveApp (packages/engine/src/core/web.ts) so external images don't receive a localhost Referer in dev.
    headers: {
      "Referrer-Policy": "no-referrer",
    },
    proxy: {
      // The engine only takes its own origin; the proxy speaks as the engine's.
      "/v1": { target: engine, changeOrigin: true, headers: { origin: engine } },
      // Plugin pages' own files.
      "/plugin-files": { target: engine, changeOrigin: true },
    },
  },
  // CSS for the browsers the page runs in: without browsers named, the minifier takes -webkit-user-select and other
  // prefixes out, and the desktop app's system WebKit needs them (text got selected while dragging a panel's edge).
  // Release builds upload hidden source maps to Sentry and delete them so packages never ship `.map` files.
  build: { target: "es2023", cssTarget: ["chrome120", "safari16"], sourcemap: sentryAuthToken ? "hidden" : false },
});
