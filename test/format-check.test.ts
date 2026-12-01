import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error The check is a script without type declarations.
import { compareFormat, findUnformatted } from "../scripts/check-format.mjs";

// `bun run lint:format`: only files the baseline lists may be unformatted.
describe("format check", () => {
  let directory: string | undefined;
  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("finds the files Prettier would change and skips the ones it cannot read or is told to ignore", async () => {
    directory = mkdtempSync(join(tmpdir(), "format-check-"));
    writeFileSync(join(directory, "formatted.ts"), 'export const a = "a";\n');
    writeFileSync(join(directory, "unformatted.ts"), "export const a = 'a'\n");
    writeFileSync(join(directory, "ignored.ts"), "export const a = 'a'\n");
    writeFileSync(join(directory, "image.png"), "not text");
    writeFileSync(join(directory, ".prettierignore"), "ignored.ts\n");
    expect(
      await findUnformatted(directory, [
        "formatted.ts",
        "unformatted.ts",
        "ignored.ts",
        "image.png",
        "deleted.ts",
      ]),
    ).toEqual(["unformatted.ts"]);
  });

  it("reports unformatted files outside the baseline, and baseline files that are now formatted or gone", () => {
    expect(
      compareFormat(["old.ts", "fixed.ts", "deleted.ts"], ["old.ts", "new.ts"]),
    ).toEqual({
      added: ["new.ts"],
      cleared: ["deleted.ts", "fixed.ts"],
    });
  });
});
