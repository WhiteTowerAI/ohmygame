// Builds and validates the bundled `release-notes.json` (for packaged engines) and GitHub Release notes body
// from root `CHANGELOG.md` and `CHANGELOG.zh-CN.md`.
// Zero workspace dependencies so CI's `release` job can run it directly with `node` before `bun install`.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ENGINE_VERSION } from "../packages/engine/src/core/version.ts";
import {
  buildReleaseNotesBundle,
  renderGithubReleaseBody,
  serializeReleaseNotesBundle,
  type ReleaseNotesBundle,
} from "../packages/engine/src/update/changelog-format.ts";

const repo = path.resolve(import.meta.dirname, "..");

export function buildRepoReleaseNotes(version = ENGINE_VERSION, options: { strict?: boolean } = {}): ReleaseNotesBundle {
  const changelog = readFileSync(path.join(repo, "CHANGELOG.md"), "utf8");
  const zhFile = path.join(repo, "CHANGELOG.zh-CN.md");
  const changelogZhCN = existsSync(zhFile) ? readFileSync(zhFile, "utf8") : undefined;
  return buildReleaseNotesBundle({
    appVersion: version,
    changelog,
    changelogZhCN,
    strict: options.strict ?? false,
  });
}

export function writeRepoReleaseNotes(targetFile: string, version = ENGINE_VERSION, options: { strict?: boolean } = {}): ReleaseNotesBundle {
  const bundle = buildRepoReleaseNotes(version, options);
  writeFileSync(targetFile, serializeReleaseNotesBundle(bundle));
  return bundle;
}

function renderVersionBody(bundle: ReleaseNotesBundle, version: string): string {
  const entry = bundle.releases.find((release) => release.version === version);
  if (!entry) throw new Error(`Release notes for ${version} not found.`);
  return renderGithubReleaseBody(entry);
}

export function writeGithubReleaseBody(targetFile: string, version = ENGINE_VERSION): string {
  const bundle = buildRepoReleaseNotes(version, { strict: true });
  const body = renderVersionBody(bundle, version);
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
  const strict = Boolean(values.strict || values["github-body"]);
  const bundle = buildRepoReleaseNotes(version, { strict });
  const serialized = serializeReleaseNotesBundle(bundle);
  if (values.out) writeFileSync(path.resolve(values.out), serialized);
  if (values["github-body"]) {
    writeFileSync(path.resolve(values["github-body"]), renderVersionBody(bundle, version));
  }
  const current = bundle.releases.find((release) => release.version === version);
  const status = !current
    ? "not in CHANGELOG.md"
    : `${current.highlightItems.length} highlights${current.highlightItems.length === 0 ? " — toast only" : ""}`;
  const bytes = Buffer.byteLength(serialized, "utf8");
  process.stdout.write(`release-notes: ${version} (${bundle.releases.length} releases, ${status}, ${bytes} B)\n`);
}
