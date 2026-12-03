import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const checkout = path.resolve(process.argv[2] ?? ".");
const output = path.resolve(process.argv[3] ?? ".runtime/gallery-results.json");
const rounds = Number(process.argv[4] ?? 3);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0);
const repo = createRequire(path.join(checkout, "package.json"));
const temp = await mkdtemp(path.join(tmpdir(), "ohmygame-bench-gallery-"));
process.chdir(checkout);
process.env.OHMYGAME_DATA_DIR = path.join(temp, "data");
process.env.PI_CODING_AGENT_DIR = path.join(temp, "pi");
process.env.SENTRY_AUTH_TOKEN = "";
const { build } = await import(pathToFileURL(repo.resolve("vite")).href);
const sharp = repo("sharp");
const { createApp } = await import(
  pathToFileURL(path.join(checkout, "src/daemon/app.ts")).href
);
const daemon = createApp({
  dataDirectory: process.env.OHMYGAME_DATA_DIR,
  piAgentDirectory: process.env.PI_CODING_AGENT_DIR,
});
let server;
try {
  const built = path.join(temp, "build");
  const jsx = `
    import { createRoot } from "react-dom/client";
    import { AssetsView } from "./coding-workspace.js";
    import { ToastProvider } from "./ui/index.js";
    import "./styles.css";
    const live = new Map();
    const create = URL.createObjectURL.bind(URL);
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      live.set(url, blob.size);
      return url;
    };
    URL.revokeObjectURL = url => {
      live.delete(url);
      revoke(url);
    };
    window.snapshot = () => ({
      thumbnailCache: window.thumbnailCache?.() ?? { entries: 0, bytes: 0 },
      urls: live.size,
      bytes: [...live.values()].reduce((sum, bytes) => sum + bytes, 0),
      images: document.querySelectorAll(".library-tiles img").length,
    });
    const setup = await (await fetch("/fixture" + location.search)).json();
    const root = createRoot(document.getElementById("root"));
    window.detach = () => {
      root.unmount();
      delete window.thumbnailCache;
    };
    root.render(<ToastProvider>
      <section className="viewer-pane coding-workspace" data-active-tab="assets" style={{ height: "800px", width: "710px" }}>
        <AssetsView projectId={setup.projectId} files={setup.files} loading={false} revision={1} onShowInCode={() => {}} />
      </section>
    </ToastProvider>);
  `;
  await build({
    root: checkout,
    configFile: path.join(checkout, "vite.config.ts"),
    cacheDir: path.join(temp, "vite-cache"),
    logLevel: "error",
    build: { outDir: built, emptyOutDir: true },
    plugins: [
      {
        name: "gallery-bench-entry",
        enforce: "pre",
        transform(_code, id) {
          if (id.endsWith("/src/renderer/main.tsx"))
            return { code: jsx, map: null };
          if (id.endsWith("/src/renderer/asset-thumbnail-cache.ts")) {
            // Observe cache counts without retaining it or changing the shipping class.
            const declaration = "export class AssetThumbnailCache {";
            assert.ok(
              _code.includes(declaration),
              "Update the gallery benchmark cache observer.",
            );
            const observer = `
              constructor() {
                const cache = new WeakRef(this);
                globalThis.thumbnailCache = () => {
                  const current = cache.deref();
                  return current && { entries: current.#blobs.size, bytes: current.#bytes };
                };
              }`;
            return {
              code: _code.replace(declaration, declaration + observer),
              map: null,
            };
          }
        },
      },
    ],
  });
  // Fixed across checkouts even when the project adds more template covers.
  const sources = [
    ...[
      "circuit-craftsman",
      "ember-route",
      "last-bus",
      "tidal-workshop",
      "wetland-birdwatching",
    ].map((name) => `resources/examples/${name}/cover.webp`),
    ...[
      "animation-cover",
      "characters-cover",
      "creatures-cover",
      "effects/covers/classic-cover",
      "objects-cover",
      "scenes-cover",
      "skins-cover",
      "terrain-cover",
    ].map((name) => `src/renderer/assets/templates/examples/${name}.webp`),
  ];
  const pictures = await Promise.all(
    sources.map((p) => readFile(path.join(checkout, p))),
  );
  const fixtures = {};
  for (const [name, count] of [
    ["65-images", 65],
    ["18-large", 18],
  ]) {
    const response = await daemon.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "Gallery fixture", type: "general" },
    });
    assert.ok(response.statusCode < 300, response.body);
    const project = response.json();
    const dir = path.join(project.workspacePath, "fixture");
    await mkdir(dir, { recursive: true });
    const files = [];
    for (let i = 0; i < count; i++) {
      const base = pictures[i % pictures.length],
        large = name === "18-large";
      const bytes = large
        ? await sharp(base)
            .resize(4096, 2304, { fit: "fill" })
            .jpeg({ quality: 88 })
            .toBuffer()
        : base;
      const relative =
        "fixture/item-" +
        String(i).padStart(3, "0") +
        (large ? ".jpg" : ".webp");
      await writeFile(path.join(project.workspacePath, relative), bytes);
      files.push({
        path: relative,
        size: bytes.length,
        width: (await sharp(bytes).metadata()).width,
        mediaType: "image",
        modifiedAt: "2026-11-27T12:00:00Z",
      });
    }
    fixtures[name] = { projectId: project.id, files };
  }
  const multimedia = (
    await daemon.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "Media formats", type: "general" },
    })
  ).json();
  const frames = Buffer.concat([
    Buffer.alloc(640 * 360 * 3, 255),
    Buffer.alloc(640 * 360 * 3, 0),
  ]);
  const animation = await sharp(frames, {
    raw: { width: 640, height: 720, channels: 3, pageHeight: 360 },
  })
    .webp({ delay: [120, 120] })
    .toBuffer();
  await writeFile(
    path.join(multimedia.workspacePath, "motion.webp"),
    animation,
  );
  const movieFile = path.join(multimedia.workspacePath, "movie.mp4");
  execFileSync(repo("ffmpeg-static"), [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=24:duration=3",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    "-preset",
    "ultrafast",
    "-crf",
    "17",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    movieFile,
  ]);
  const movie = await readFile(movieFile),
    svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="611" height="123"><rect width="611" height="123" fill="red"/></svg>',
    );
  await writeFile(path.join(multimedia.workspacePath, "drawing.svg"), svg);
  fixtures["media-formats"] = {
    projectId: multimedia.id,
    files: [
      ["motion.webp", animation, "image"],
      ["movie.mp4", movie, "video"],
      ["drawing.svg", svg, "image"],
    ].map(([p, b, kind]) => ({
      path: p,
      size: b.length,
      sha256: createHash("sha256").update(b).digest("hex"),
      mediaType: kind,
      modifiedAt: "2026-11-27T12:00:00Z",
    })),
  };
  fixtures["missing-decoder"] = {
    projectId: multimedia.id,
    files: fixtures["media-formats"].files.filter(
      (file) => file.mediaType === "video",
    ),
  };
  let reads;
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost"),
        p = url.pathname;
      if (p === "/fixture") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(fixtures[url.searchParams.get("case")]));
        return;
      }
      if (p === "/stats") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(reads));
        return;
      }
      if (p.startsWith("/api/")) {
        if (!/^\/api\/projects\/[^/]+\/files\/raw$/.test(p)) {
          res.setHeader("content-type", "application/json");
          res.end("[]");
          return;
        }
        const answer = await daemon.inject({ url: p.slice(4) + url.search });
        if (![200, 204].includes(answer.statusCode)) throw Error(answer.body);
        reads.requests++;
        reads.bytes += answer.rawPayload.length;
        const tile = url.searchParams.get("thumbnail") === "tile";
        if (tile) reads.tiles++;
        if (url.searchParams.get("path") === "movie.mp4") {
          reads.video.requests++;
          reads.video.bytes += answer.rawPayload.length;
          if (tile) reads.video.tiles++;
        }
        res.statusCode = answer.statusCode;
        if (answer.headers["content-type"])
          res.setHeader("content-type", answer.headers["content-type"]);
        res.end(answer.rawPayload);
        return;
      }
      if (!/^\/(?:index\.html|assets\/[\w.$-]+)$/.test(p)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const bytes = await readFile(path.join(built, p));
      res.setHeader(
        "content-type",
        {
          ".html": "text/html",
          ".js": "text/javascript",
          ".css": "text/css",
          ".woff2": "font/woff2",
          ".webp": "image/webp",
        }[path.extname(p)] ?? "application/octet-stream",
      );
      res.end(bytes);
    } catch (error) {
      console.error(error);
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const records = [];
  for (let round = 0; round < rounds; round++)
    for (const name of Object.keys(fixtures)) {
      reads = {
        requests: 0,
        bytes: 0,
        tiles: 0,
        video: { requests: 0, bytes: 0, tiles: 0 },
      };
      const previousFfmpeg = process.env.OHMYGAME_FFMPEG_PATH;
      if (name === "missing-decoder")
        process.env.OHMYGAME_FFMPEG_PATH = path.join(
          temp,
          "unavailable-ffmpeg",
        );
      const profile = await mkdtemp(path.join(temp, "profile-")),
        result = path.join(profile, "result.json");
      const env = {
        ...process.env,
        OMG_BENCH_ORIGIN: "http://127.0.0.1:" + server.address().port,
        OMG_BENCH_CASE: name,
        OMG_BENCH_PROFILE: profile,
        OMG_BENCH_RESULT: result,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(
        repo("electron"),
        [path.join(import.meta.dirname, "exercise.cjs")],
        { env, stdio: "inherit" },
      );
      const code = await new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", resolve);
      });
      if (previousFfmpeg === undefined) delete process.env.OHMYGAME_FFMPEG_PATH;
      else process.env.OHMYGAME_FFMPEG_PATH = previousFfmpeg;
      assert.equal(code, 0);
      records.push({
        round: round + 1,
        fixture: name,
        ...JSON.parse(await readFile(result, "utf8")),
      });
    }
  await writeFile(
    output,
    JSON.stringify(
      {
        commit: execFileSync("git", ["rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim(),
        rounds,
        platform: process.platform,
        architecture: process.arch,
        records,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(output);
} finally {
  if (server) await new Promise((r) => server.close(r));
  await daemon.close();
  await rm(temp, { recursive: true, force: true });
}
