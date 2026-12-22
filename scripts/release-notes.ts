// Builds and validates the bundled `release-notes.json` (for packaged engines) and GitHub Release notes body
// from root `CHANGELOG.md` and `packages/engine/src/update/highlights.json`.
// Zero workspace dependencies so CI's `release` job can run it directly with `node` before `bun install`.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import {
  buildReleaseNotesBundle,
  renderGithubReleaseBody,
  type ReleaseNotesBundle,
} from "../packages/engine/src/update/changelog-format.ts";

const repo = path.resolve(import.meta.dirname, "..");

export function buildRepoReleaseNotes(version = ENGINE_VERSION, options: { strict?: boolean } = {}): ReleaseNotesBundle {
  const changelog = readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
  const highlights = JSON.parse(readFileSync(path.join(repo, "packages/engine/src/update/highlights.json"), "utf8")) as unknown;
  return buildReleaseNotesBundle({
    appVersion: version,
    changelog,
    highlights,
    strict: options.strict ?? false,
  });
}

export function writeRepoReleaseNotes(targetFile: string, version = ENGINE_VERSION, options: { strict?: boolean } = {}): ReleaseNotesBundle {
  const bundle = buildRepoReleaseNotes(version, options);
  writeFileSync(targetFile, `${JSON.stringify(bundle, null, 2)}\n`);
  return bundle;
}

export function writeGithubReleaseBody(targetFile: string, version = ENGINE_VERSION): string {
  const bundle = buildRepoReleaseNotes(version, { strict: true });
  const entry = bundle.releases.find((release) => release.version === version);
  if (!entry) throw new Error(`Release notes for ${version} not found.`);
  const body = renderGithubReleaseBody(entry);
  writeFileSync(targetFile, body);
  return body;
}

const entryUrl = (() => {
  try {
    return process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
  } catch {
    return "";
  }
})();
if (import.meta.url === entryUrl) {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      out: { type: "string" },
      "github-body": { type: "string" },
      strict: { type: "boolean" },
    },
  });
  const version = (values.version ?? ENGINE_VERSION).replace(/^v/, "");
  const bundle = buildRepoReleaseNotes(version, { strict: Boolean(values.strict) });
  if (values.out) writeFileSync(path.resolve(values.out), `${JSON.stringify(bundle, null, 2)}\n`);
  if (values["github-body"]) {
    const entry = bundle.releases.find((release) => release.version === version);
    if (!entry) throw new Error(`Release notes for ${version} not found.`);
    writeFileSync(path.resolve(values["github-body"]), renderGithubReleaseBody(entry));
  }
  const bytes = Buffer.byteLength(JSON.stringify(bundle), "utf8");
  process.stdout.write(`release-notes: ${version} (${bundle.releases.length} releases, ${bytes} B)\n`);
}
