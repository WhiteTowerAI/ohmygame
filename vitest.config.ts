import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 20_000,
    globalSetup: ["test/leftovers.ts"],
    // Engines in tests, and the ones they start, keep sign-ins in files: never in this person's keychain.
    env: { OMG_KEYCHAIN: "file" },
  },
});
