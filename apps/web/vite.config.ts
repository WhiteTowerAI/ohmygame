// `bun run dev` serves the UI with hot reload and passes /v1 to a running engine
// (OMG_ENGINE_URL, from `omg status --json`). Sign in with `omg open --no-browser`,
// then open the printed /login#… path on the dev server's address instead.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin } from "vite";

const engine = process.env.OMG_ENGINE_URL ?? "http://127.0.0.1:0";

/**
 * `virtual:plugin-ui`: OhMyGame's page components (@ohmygame/plugin-ui) as one module and its stylesheet, for a plugin
 * page that asks for them (pages/plugin-panel.tsx). A page has no origin to load files from, so they go in as text.
 * Their host bridge is Next's (src/plugin-kit/bridge.ts).
 */
function pluginUi(): Plugin {
  const id = "virtual:plugin-ui";
  return {
    name: "omg-plugin-ui",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    async load(resolved) {
      if (resolved !== `\0${id}`) return undefined;
      const stylesheet = createRequire(import.meta.url).resolve("@ohmygame/plugin-ui/plugin-ui.css");
      const root = path.dirname(stylesheet);
      const bundled = await build({
        configFile: false,
        logLevel: "silent",
        resolve: { alias: [{ find: /^\.\.\/\.\.\/plugin-ui\.js$/, replacement: path.resolve(import.meta.dirname, "src/plugin-kit/bridge.ts") }] },
        build: { write: false, minify: true, target: "es2023", lib: { entry: path.join(root, "ui/1/index.js"), formats: ["es"], fileName: "ui" } },
      });
      const output = (Array.isArray(bundled) ? bundled[0] : bundled) as { output: { type: string; code?: string }[] };
      const script = output.output.filter((chunk) => chunk.type === "chunk").map((chunk) => chunk.code).join("\n");
      // In a <script> element the text can't hold its end tag.
      return `export const css = ${JSON.stringify(await readFile(stylesheet, "utf8"))};\nexport const script = ${JSON.stringify(script.replaceAll("</script", "<\\/script"))};`;
    },
  };
}

export default defineConfig({
  plugins: [react(), pluginUi()],
  server: {
    proxy: {
      // The engine only takes its own origin; the proxy speaks as the engine's.
      "/v1": { target: engine, changeOrigin: true, headers: { origin: engine } },
    },
  },
  // CSS for the browsers the page runs in: without browsers named, the minifier takes -webkit-user-select and other
  // prefixes out, and the desktop app's system WebKit needs them (text got selected while dragging a panel's edge).
  build: { target: "es2023", cssTarget: ["chrome120", "safari16"], sourcemap: true },
});
