import { defaultClientConditions, defaultServerConditions } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The packages resolve to their TypeScript sources in tests.
  resolve: { conditions: ["ohmygame-source", ...defaultClientConditions] },
  ssr: { resolve: { conditions: ["ohmygame-source", ...defaultServerConditions] } },
  test: {
    include: ["test/**/*.test.ts"],
    globals: true,
    testTimeout: 30_000,
    expect: { poll: { timeout: 10_000 } },
  },
});
