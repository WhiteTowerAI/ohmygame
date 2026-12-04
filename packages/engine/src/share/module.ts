// Sharing a game: `omg share` uploads it to OhMyGame as an unlisted game (M4
// task 5); `omg share --dry-run` says what would go, without building or the
// network.
import path from "node:path";
import { Type } from "typebox";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { projectRoot } from "../project/paths.ts";
import { formatBytes, gameContents, MAX_SHARE_BYTES, type GameContents } from "./pack.ts";

const LISTED = 20;

export function describeContents(contents: GameContents, root: string): string {
  if (contents.source === "unbuilt")
    return `The game hasn't been built yet. Sharing runs \`${contents.build}\` first, then shares what it puts in dist/, build/ or out/.`;
  const from = contents.source === "build" ? `the last build in ${path.relative(root, contents.folder)}/ (sharing runs \`${contents.build}\` again first)` : "the game's folder";
  const lines = [`${contents.files.length} file${contents.files.length === 1 ? "" : "s"}, ${formatBytes(contents.bytes)}, from ${from}:`];
  const width = Math.max(...contents.files.slice(0, LISTED).map((file) => file.path.length));
  for (const file of contents.files.slice(0, LISTED)) lines.push(`  ${file.path.padEnd(width)}  ${formatBytes(file.bytes)}`);
  const rest = contents.files.slice(LISTED);
  if (rest.length) lines.push(`  … and ${rest.length} more, ${formatBytes(rest.reduce((total, file) => total + file.bytes, 0))}`);
  if (contents.bytes > MAX_SHARE_BYTES) lines.push(`That is more than the ${formatBytes(MAX_SHARE_BYTES)} sharing takes.`);
  return lines.join("\n");
}

export function shareModule(): EngineModule {
  return ({ catalog }) => {
    catalog.register(
      defineEntry({
        name: "share",
        command: ["share"],
        summary: "Share the game as a link anyone can play",
        description:
          "Uploads the game to OhMyGame, unlisted: only people with the link find it. A static game shares its folder; a game with package.json is built first and shares dist/, build/ or out/. Never .ohmygame/, dotfiles, node_modules, ohmygame.json or agent files. --dry-run lists what would go, without building or uploading.",
        risk: "write",
        scope: "project",
        input: Type.Object({
          dryRun: Type.Boolean({ default: false, description: "Only list the files and sizes that would upload" }),
        }),
        async run(input, context) {
          const root = await projectRoot(context.cwd ?? process.cwd());
          const contents = await gameContents(root);
          if (!input.dryRun) throw new EngineError("unavailable", "Uploading isn't built yet (M4 task 5).", { next: "omg share --dry-run", retryable: false });
          return {
            text: `${describeContents(contents, root)}\nNothing was uploaded.`,
            data: { source: contents.source, folder: contents.folder, files: contents.files, bytes: contents.bytes, ...(contents.build ? { build: contents.build } : {}) },
          };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
