import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as prettier from "prettier";

// Most of the repository predates Prettier, and formatting it all at once
// would rewrite a quarter of a million lines. This fails when a file outside
// the baseline is unformatted instead: new files start formatted, formatted
// files stay that way, and old ones leave the baseline as they are formatted.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = path.join(root, "scripts/format-baseline.json");

/** The files among `files` (relative to `directory`) that Prettier would change, sorted. */
export async function findUnformatted(directory, files) {
  const ignorePath = path.join(directory, ".prettierignore");
  const unformatted = [];
  const queue = [...files];
  const worker = async () => {
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      const full = path.join(directory, file);
      const { ignored, inferredParser } = await prettier.getFileInfo(full, {
        ignorePath,
      });
      if (ignored || !inferredParser) continue;
      let source;
      try {
        source = await readFile(full, "utf8");
      } catch (error) {
        // Git still lists a file deleted from the working tree.
        if (error.code === "ENOENT") continue;
        throw error;
      }
      // A Windows checkout may convert line endings; what is committed is checked on Linux.
      if (process.platform === "win32")
        source = source.replaceAll("\r\n", "\n");
      const options = {
        ...(await prettier.resolveConfig(full)),
        filepath: full,
      };
      if (!(await prettier.check(source, options))) unformatted.push(file);
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return unformatted.sort();
}

/** Unformatted files the baseline does not allow, and baseline files that no longer need it. */
export function compareFormat(baseline, unformatted) {
  const allowed = new Set(baseline);
  const current = new Set(unformatted);
  return {
    added: unformatted.filter((file) => !allowed.has(file)).sort(),
    cleared: baseline.filter((file) => !current.has(file)).sort(),
  };
}

async function main() {
  const { values } = parseArgs({
    options: { update: { type: "boolean", default: false } },
  });
  // Untracked files count too, so a new file fails before it is committed.
  const listed = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const unformatted = await findUnformatted(root, [
    ...new Set(listed.split("\0").filter(Boolean)),
  ]);
  const baseline = JSON.parse(await readFile(BASELINE, "utf8"));
  const { added, cleared } = compareFormat(baseline, unformatted);
  if (values.update) {
    // Only ever shrinks: an unformatted file cannot be added to the baseline this way.
    const kept = baseline.filter((file) => !cleared.includes(file));
    await writeFile(
      BASELINE,
      await prettier.format(JSON.stringify(kept), { filepath: BASELINE }),
    );
    console.log(
      `Format baseline updated (${kept.length} files, ${cleared.length} removed).`,
    );
  }
  if (added.length) {
    console.error("These files are not formatted with Prettier:");
    for (const file of added) console.error(`  ${file}`);
    console.error(
      "Run `bunx --bun --no-install prettier --write <files>` on them.",
    );
    process.exitCode = 1;
    return;
  }
  if (cleared.length && !values.update) {
    console.log(
      `${cleared.length} more files are formatted or gone; run \`bun run lint:format --update\` to lock that in.`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
