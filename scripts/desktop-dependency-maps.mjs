// The release package and a frozen install may hoist a dependency to different
// directories. Only keep a map when its neighboring generated code matches the
// bytes in the actual ASAR. Preserve the ASAR path for stack-frame lookup.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { extractFile, getRawHeader } from "@electron/asar";

const dependencyMap = /\.(?:[cm]?js|[cm]?ts)\.map$/;
const executableMap = /\.[cm]?js\.map$/;

export function inventory(archive) {
  const { header } = getRawHeader(archive);
  const scripts = [];
  let mapCount = 0;
  let mapBytes = 0;
  let unpackedBytes = 0;
  function visit(directory, prefix) {
    for (const [name, entry] of Object.entries(directory)) {
      const file = `${prefix}/${name}`;
      if (entry.files) visit(entry.files, file);
      else if (typeof entry.size === "number") {
        if (entry.unpacked) unpackedBytes += entry.size;
        if (dependencyMap.test(file)) {
          mapCount++;
          mapBytes += entry.size;
        } else if (/\.[cm]?js$/.test(file)) scripts.push(file);
      }
    }
  }
  visit(header.files.node_modules.files, "node_modules");
  return {
    scripts,
    mapCount,
    mapBytes,
    unpackedBytes,
    asarBytes: statSync(archive).size,
  };
}

const hash = (data) => createHash("sha256").update(data).digest("hex");
// The manifest uses portable keys. ASAR's reader splits directory names on the host separator.
const readEntry = (archive, name) => extractFile(archive, path.normalize(name));

function saveMaps(archive, scripts, destination) {
  // The directory must be new: a retry cannot retain stale symbols.
  mkdirSync(destination);
  const bySuffix = new Map();
  const modules = path.resolve("node_modules");
  for (const file of readdirSync(modules, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isFile() || !executableMap.test(file.name)) continue;
    const absolute = path.join(file.parentPath, file.name);
    const suffix = absolute
      .split(`${path.sep}node_modules${path.sep}`)
      .at(-1)
      .split(path.sep)
      .join("/");
    const matches = bySuffix.get(suffix) ?? [];
    matches.push(absolute);
    bySuffix.set(suffix, matches);
  }
  const manifest = {};
  const versions = new Map();
  for (const name of scripts) {
    const suffix = name.split("node_modules/").at(-1);
    const candidates = bySuffix.get(`${suffix}.map`);
    if (!candidates) continue;
    const components = suffix.split("/");
    const withinPackage = components
      .slice(suffix.startsWith("@") ? 2 : 1)
      .join("/");
    const metadata = name.slice(0, -withinPackage.length) + "package.json";
    if (!versions.has(metadata))
      versions.set(
        metadata,
        JSON.parse(readEntry(archive, metadata)).version,
      );
    const shipped = readEntry(archive, name);
    const matches = candidates.filter((file) => {
      const candidateMetadata =
        file.slice(0, -withinPackage.length - 4) + "package.json";
      if (!versions.has(candidateMetadata))
        versions.set(
          candidateMetadata,
          JSON.parse(readFileSync(candidateMetadata, "utf8")).version,
        );
      return (
        versions.get(metadata) === versions.get(candidateMetadata) &&
        existsSync(file.slice(0, -4)) &&
        shipped.equals(readFileSync(file.slice(0, -4)))
      );
    });
    if (!matches.length) {
      // The TypeBox beforePack hook replaces its upstream modules with new bundles.
      assert(
        !shipped
          .toString("utf8", Math.max(0, shipped.length - 512))
          .includes("sourceMappingURL="),
        `No matching generated source for ${name}`,
      );
      continue;
    }
    const target = path.join(destination, `${name}.map`);
    const mapHash = hash(readFileSync(matches[0]));
    assert(
      matches.every((file) => hash(readFileSync(file)) === mapHash),
      `Conflicting maps for ${name}`,
    );
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(matches[0], target);
    manifest[name] = hash(shipped);
  }
  assert(
    Object.keys(manifest).length,
    "No dependency symbols matched the packaged application",
  );
  writeFileSync(
    path.join(destination, "frames.json"),
    JSON.stringify(manifest),
  );
  console.log(
    `Archived ${Object.keys(manifest).length} dependency source maps`,
  );
}

function locate(archive, symbols, name, line, column) {
  const frames = JSON.parse(
    readFileSync(path.join(symbols, "frames.json"), "utf8"),
  );
  assert(
    Object.hasOwn(frames, name),
    "This frame has no archived dependency map",
  );
  assert.equal(
    hash(readEntry(archive, name)),
    frames[name],
    "Symbols belong to different generated code",
  );
  const source = new SourceMap(
    JSON.parse(readFileSync(path.join(symbols, `${name}.map`), "utf8")),
  );
  assert(
    Number.isSafeInteger(line) &&
      line > 0 &&
      Number.isSafeInteger(column) &&
      column > 0,
    "Use one-based line and column",
  );
  const origin = source.findOrigin(line, column);
  assert(origin.fileName, "No original location for this generated position");
  console.log(`${origin.fileName}:${origin.lineNumber}:${origin.columnNumber}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const [archive, symbols, name, line, column] = process.argv.slice(2);
  assert(
    archive && (!name || (line && column)),
    "Usage: node scripts/desktop-dependency-maps.mjs <app.asar> [new-symbols-dir | symbols-dir module line column]",
  );
  if (name) locate(archive, symbols, name, Number(line), Number(column));
  else {
    const { scripts, ...sizes } = inventory(archive);
    console.log(JSON.stringify(sizes));
    if (symbols) saveMaps(archive, scripts, symbols);
  }
}
