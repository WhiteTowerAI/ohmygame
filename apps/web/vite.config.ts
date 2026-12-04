// `bun run dev` serves the UI with hot reload and passes /v1 to a running engine
// (OMG_ENGINE_URL, from `omg status --json`). Sign in with `omg open --no-browser`,
// then open the printed /login#… path on the dev server's address instead.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const engine = process.env.OMG_ENGINE_URL ?? "http://127.0.0.1:0";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      // The engine only takes its own origin; the proxy speaks as the engine's.
      "/v1": { target: engine, changeOrigin: true, headers: { origin: engine } },
    },
  },
  build: { target: "es2023", sourcemap: true },
});
