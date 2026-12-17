import { expect, test } from "vitest";
// @ts-expect-error build.mjs is plain JavaScript without declarations.
import { browserSdkResources } from "../game-sdk/build.mjs";

// The declarations a game receives are the SDK's public API: a change to them shows up in this report's diff.
test("the SDK's public API matches its report", async () => {
  const files = (await browserSdkResources()) as Record<string, string>;
  const names = ["client", "multiplayer", "index", "errors", "identity", "account", "account-protocol", "cloud", "cloud-protocol", "define-game", "host", "multiplayer-client", "multiplayer-protocol", "peers", "rules", "smoothing", "testing"];
  const report = names.map((name) => `// ${name}.d.ts\n${files[`${name}.d.ts`]}`);
  await expect(report.join("\n")).toMatchFileSnapshot("../game-sdk/api/ohmygame-sdk.api.d.ts");
  // Test-only injection points stay out of the declarations.
  expect(files["client.d.ts"]).not.toContain("transport");
});
