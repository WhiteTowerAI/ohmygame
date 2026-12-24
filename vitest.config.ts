import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    globalSetup: ["test/leftovers.ts"],
    // No provider's key or address from the environment these tests run in.
    setupFiles: ["test/hermetic.ts"],
    // Engines in tests, and the ones they start, keep sign-ins in files: never in this person's keychain; they never
    // listen on the real local network or open the host browser. And the games they build with npm write no debug logs to ~/.npm/_logs.
    env: { OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1", OMG_NO_BROWSER: "1" },
  },
});
