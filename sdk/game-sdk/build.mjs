import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("./", import.meta.url);
const srcDir = path.resolve(fileURLToPath(new URL("src/", root))) + path.sep;
const MODULES = ["index", "errors", "identity", "account", "account-protocol", "cloud", "cloud-protocol", "define-game", "host", "multiplayer-client", "multiplayer-protocol", "peers", "rules", "smoothing", "testing"];

/** The modules client.js carries; multiplayer.js imports them from it instead of bundling a copy. */
const SHARED = new Set(["index", "errors", "identity", "account", "account-protocol", "cloud", "cloud-protocol", "define-game", "multiplayer-protocol"]);

/**
 * Bundles the browser SDK with its dependencies from the package sources. Test-only
 * options are marked @internal and stay out of the declarations.
 */
export async function buildBrowserSdk() {
  const [{ build }, ts, manifest] = await Promise.all([
    import("esbuild"),
    import("typescript"),
    readFile(new URL("package.json", root), "utf8").then(JSON.parse),
  ]);
  const banner = { js: `/* ${manifest.name} ${manifest.version} */` };
  const bundle = async (entry, options = {}) => {
    const result = await build({
      entryPoints: [fileURLToPath(new URL(`src/${entry}.ts`, root))],
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2022",
      banner,
      write: false,
      ...options,
    });
    return result.outputFiles[0].text;
  };
  // Shared modules resolve to the copy in client.js, so both files use one OhMyGameError class.
  const fromClient = {
    name: "ohmygame-shared-modules",
    setup(build) {
      build.onResolve({ filter: /^\.\/[a-z-]+\.js$/ }, ({ path: spec, importer }) => {
        if (!path.resolve(importer).startsWith(srcDir)) return undefined;
        return !SHARED.has(path.basename(importer).slice(0, -3)) && SHARED.has(spec.slice(2, -3))
          ? { path: "./client.js", external: true }
          : undefined;
      });
    },
  };
  const declare = async (name) => {
    const source = await readFile(new URL(`src/${name}.ts`, root), "utf8");
    return ts.transpileDeclaration(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, stripInternal: true },
    }).outputText;
  };
  const [esm, multiplayer, iife, defineGame, testing, entry, ...declarations] = await Promise.all([
    // Static games ship client.js and multiplayer.js directly without a bundler, so minify them.
    bundle("bundle", { minify: true }),
    bundle("multiplayer-client", { plugins: [fromClient], minify: true }),
    bundle("bundle-script", { format: "iife", globalName: "OhMyGame", minify: true }),
    // Rules files import defineGame from this copy; it has no dependencies to load on the service.
    bundle("define-game", { bundle: false }),
    // Tests of a game's rules run in Node, so this copy carries all it needs and no room client.
    bundle("testing", { platform: "neutral" }),
    declare("bundle"),
    ...MODULES.map(declare),
  ]);
  return {
    esm,
    multiplayer,
    iife,
    defineGame,
    testing,
    declarations: {
      "client.d.ts": entry,
      "multiplayer.d.ts": 'export * from "./multiplayer-client.js";\n',
      ...Object.fromEntries(MODULES.map((name, index) => [`${name}.d.ts`, declarations[index]])),
    },
  };
}

/** The files a game receives under src/ohmygame. */
export async function browserSdkResources() {
  const { esm, multiplayer, defineGame, testing, declarations } = await buildBrowserSdk();
  return { "client.js": esm, "multiplayer.js": multiplayer, "define-game.js": defineGame, "testing.js": testing, ...declarations };
}

const isMain = () => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return process.argv[1] === fileURLToPath(import.meta.url);
  }
};

if (isMain()) {
  const { esm, multiplayer, iife } = await buildBrowserSdk();
  const directory = new URL("dist/browser/", root);
  await mkdir(directory, { recursive: true });
  // multiplayer.js imports ./client.js, so the two keep these names side by side.
  await Promise.all([
    writeFile(new URL("client.js", directory), esm),
    writeFile(new URL("multiplayer.js", directory), multiplayer),
    writeFile(new URL("ohmygame.iife.js", directory), iife),
  ]);
}
