import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPackage, extractFile } from "@electron/asar";
import type { Configuration } from "app-builder-lib";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

const { isolateDesktopArchive } = await import(
  pathToFileURL(path.resolve("scripts/isolated-desktop-archive.mjs")).href
);

const require = createRequire(import.meta.url);
const {
  copyFiles,
  getFileMatchers,
} = require("app-builder-lib/out/fileMatcher.js");

describe("desktop runtime packaging", () => {
  it("resolves the shipped dependency version after hoisting and rejects symbols for other code", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ohmygame-dependency-symbols-"));
    const command = path.resolve("scripts/desktop-dependency-maps.mjs");
    const archive = path.join(root, "app.asar");
    const symbols = path.join(root, "symbols");
    const frame = "node_modules/@test/library/index.js";
    const code = "throw new Error();\n//# sourceMappingURL=index.js.map\n";
    const run = (...args: string[]) => execFileSync("node", [command, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
    // createPackage resolves after end() and before close. Wait for the writer process to finish.
    const pack = (source: string, output: string) => execFileSync("node", [require.resolve("@electron/asar/bin/asar.js"), "pack", source, output]);
    async function dependency(parent: string, version: string, original?: string) {
      const dir = path.join(parent, "node_modules", "@test", "library");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "@test/library", version }));
      await writeFile(path.join(dir, "index.js"), code);
      if (original) {
        await writeFile(path.join(dir, "index.js.map"), JSON.stringify({ version: 3, sources: [original], names: [], mappings: "AAAA" }));
      }
    }
    try {
      await dependency(root, "1.0.0", "wrong.ts");
      await dependency(path.join(root, "node_modules", "parent"), "2.0.0", "right.ts");
      const app = path.join(root, "app");
      await dependency(app, "2.0.0");
      pack(app, archive);
      run(archive, symbols);
      expect(run(archive, symbols, frame, "1", "1").trim()).toBe("right.ts:1:1");
      const other = path.join(root, "other.asar");
      await writeFile(path.join(app, frame), "different executable");
      pack(app, other);
      expect(() => run(other, symbols, frame, "1", "1")).toThrow(/different generated code/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve missing packaged dependencies from the build checkout", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-isolated-archive-"));
    try {
      const checkout = path.join(directory, "checkout");
      const dependency = path.join(checkout, "node_modules", "missing-packaged-dependency");
      await mkdir(dependency, { recursive: true });
      await writeFile(path.join(dependency, "package.json"), JSON.stringify({ name: "missing-packaged-dependency", main: "index.js" }));
      await writeFile(path.join(dependency, "index.js"), "module.exports = 1;");
      const app = path.join(checkout, "release", "resources");
      await mkdir(app, { recursive: true });
      const source = path.join(directory, "archive-source");
      await mkdir(source);
      await writeFile(path.join(source, "package.json"), '{"name":"packaged-fixture"}');
      const archive = path.join(app, "app.asar");
      await createPackage(source, archive);
      await vi.waitFor(() => expect(extractFile(archive, "package.json").toString()).toContain("packaged-fixture"));
      const entry = path.join("dist", "daemon", "server.js");
      const resolved = createRequire(path.join(archive, entry)).resolve("missing-packaged-dependency");
      expect(await realpath(resolved)).toBe(await realpath(path.join(dependency, "index.js")));

      const isolated = await isolateDesktopArchive(archive, path.join(directory, "isolated"));
      expect(extractFile(isolated, "package.json").toString()).toContain("packaged-fixture");
      expect(() => createRequire(path.join(isolated, entry)).resolve("missing-packaged-dependency")).toThrow(/Cannot find module/);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps unpacked runtime files beside the isolated archive", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-unpacked-archive-"));
    try {
      const archive = path.join(directory, "app.asar");
      await writeFile(archive, "archive fixture");
      const relative = path.join("node_modules", "fixture", "native.node");
      const native = path.join(`${archive}.unpacked`, relative);
      await mkdir(path.dirname(native), { recursive: true });
      await writeFile(native, "native fixture");

      const isolated = await isolateDesktopArchive(archive, path.join(directory, "isolated"));
      expect(await readFile(isolated, "utf8")).toBe("archive fixture");
      expect(await readFile(path.join(`${isolated}.unpacked`, relative), "utf8")).toBe("native fixture");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("includes the multiplayer runtime resource in the application", async () => {
    const relative = "dist/multiplayer-sdk/resources.json";
    const directory = await mkdtemp(path.join(tmpdir(), "ohmygame-runtime-packaging-"));
    try {
      const config = parse(await readFile("electron-builder.yml", "utf8")) as Configuration;
      await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
      await writeFile(path.join(directory, relative), "runtime resources");
      const destination = path.join(directory, "app");
      const matchers = getFileMatchers(config, "files", destination, {
        defaultSrc: directory,
        macroExpander: (value: string) => value,
        customBuildOptions: {},
        globalOutDir: path.join(directory, "release"),
      });
      await copyFiles(matchers.filter((matcher: { from: string }) => matcher.from === directory));
      expect(await readFile(path.join(destination, relative), "utf8")).toBe("runtime resources");
      const archive = path.join(directory, "app.asar");
      await createPackage(destination, archive);
      // ASAR's promise can resolve before its output stream has finished writing.
      await vi.waitFor(() => {
        // ASAR looks files up by the system's path separators.
        expect(extractFile(archive, path.join(...relative.split("/"))).toString()).toBe("runtime resources");
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "win",
      [
        "node.exe",
        "npm.cmd",
        "node_modules/npm/bin/npm-cli.js",
        "node_modules/npm/bin/npm-prefix.js",
        "node_modules/npm/node_modules/semver/package.json",
        "node_modules/corepack/dist/corepack.js",
      ],
    ],
    [
      "mac",
      [
        "bin/node",
        "bin/npm",
        "lib/node_modules/npm/bin/npm-cli.js",
        "lib/node_modules/npm/node_modules/semver/package.json",
        "lib/node_modules/corepack/dist/corepack.js",
      ],
    ],
  ] as const)(
    "preserves the %s runtime without copying other build files",
    async (platform, files) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "ohmygame-packaging-"),
      );
      try {
        const config = parse(
          await readFile("electron-builder.yml", "utf8"),
        ) as Configuration;
        const runtimeFiles = [...files, ".ohmygame-node-version"];
        const sharedFiles = {
          "integrations/skills/ohmygame-studio/SKILL.md":
            "integrations/skills/ohmygame-studio/SKILL.md",
          ".runtime/preinstalled-plugins/skill.txt":
            "preinstalled-plugins/skill.txt",
          "resources/examples/catalog.json": "examples/catalog.json",
          "resources/examples/pond/cover.webp": "examples/pond/cover.webp",
          ".runtime/desktop-config.json": "desktop-config.json",
        };
        const sourceFiles = [
          ...runtimeFiles.map((file) => `.runtime/node/${file}`),
          ...Object.keys(sharedFiles),
          ".runtime/node-archive.zip",
          ".runtime/examples/pond/files/index.html",
          "resources/examples/pond/files/index.html",
          "resources/examples/pond/play/index.html",
          "plugins/obsolete.txt",
          ".runtime/preinstalled-plugin-sources/godot/native/godot.mjs",
          ".runtime/typebox/index.mjs",
        ];
        for (const file of sourceFiles) {
          const target = path.join(directory, file);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, file);
        }
        const resources = path.join(directory, "assembled", "resources");
        await copyFiles(
          getFileMatchers(config, "extraResources", resources, {
            defaultSrc: directory,
            macroExpander: (value: string) => value,
            customBuildOptions: config[platform] ?? {},
            globalOutDir: path.join(directory, "release"),
          }),
        );
        for (const file of runtimeFiles) {
          expect(
            await readFile(path.join(resources, "runtime/node", file), "utf8"),
          ).toBe(`.runtime/node/${file}`);
        }
        for (const [source, destination] of Object.entries(sharedFiles)) {
          expect(
            await readFile(path.join(resources, destination), "utf8"),
          ).toBe(source);
        }
        expect(await readdir(resources)).not.toContain("plugins");
        expect(await readdir(resources)).not.toContain("preinstalled-plugin-sources");
        expect(await readdir(path.join(resources, "examples", "pond"))).toEqual(["cover.webp"]);
        expect(await readdir(path.join(resources, "runtime"))).toEqual([
          "node",
        ]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
