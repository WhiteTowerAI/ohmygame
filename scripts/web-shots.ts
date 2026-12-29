// Screenshots of the built web UI, signed in, in light and dark, against a
// fresh engine with a few sample projects. For checking UI changes by eye.
//
//   bun run build:web && node scripts/web-shots.ts <out-folder> [path[>text] ...]
//
// Paths default to "/"; "/p/meteor-run>Files" clicks the text Files first ("a>b>c" clicks b, then c; "@Add panel" clicks what has that aria-label, "!meteor.png" right-clicks the text, "+Background" adds it to the selection, "=/" types into the focused field, "~.css-selector" hovers the first match). Sample projects come from `omg new`, and get a
// playtest so they have covers, and the example plugins are installed; meteor-run also gets a few sprites, the Blender template's robot (a model with two clips) on its canvas, and a chat with the test entries' fake agent:
// an earlier turn written into its record (with Claude Code, before the chat moved to the fake), then one waiting for an answer. With OMG_SHOTS_EMPTY=1 there are no
// projects, for the empty state; with OMG_SHOTS_PHONE=1 the page is a phone's, whole; with OMG_SHOTS_GODOT=1 there is
// also space-rocks, a Godot project whose web build fails; with OMG_SHOTS_NO_AGENT=1 no agent is installed; with OMG_SHOTS_UPDATE=1 a newer openai comes with OhMyGame; with OMG_SHOTS_MAKER=1 there is also maker-game, a TapTap Maker project; pages are in English (whatever this computer's language, as the clicks name English text) and OMG_SHOTS_LOCALE=zh-CN gives them that language; OMG_SHOTS_GITHUB=1 a fake GitHub to publish Skills to (=signed-in, signed in to it); OMG_SHOTS_SIZE=900x700 sets the window; OMG_SHOTS_DESKTOP=1 renders in WebKit as the macOS shell's page (desktop-macos), for its scrollbars and title row; OMG_SHOTS_DESKTOP=windows in Chromium (WebView2's engine) as the Windows shell's (desktop-windows), for the window's controls.
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { noPluginAgents } from "../test/fakes.ts";
import { startFakeGitHub } from "../test/fixtures/fake-github.ts";
import { launchBrowser, writePicture } from "../packages/engine/src/index.ts";

const [out, ...paths] = process.argv.slice(2);
if (!out) {
  console.error("Usage: web-shots.ts <out-folder> [path ...]");
  process.exit(2);
}
const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-web-shots-"));
// A Godot that can't make the web build (no templates, not an official build), for the game panel's error.
const bin = path.join(work, "bin");
mkdirSync(bin);
writeFileSync(path.join(bin, "godot"), `#!/bin/sh\nFAKE_GODOT_VERSION=4.6.1.stable.custom_build FAKE_GODOT_NO_TEMPLATES=1 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "test/fixtures/fake-godot.ts"))} "$@"\n`, { mode: 0o755 });
// The agents bundled plugins add: OpenCode is the fake ACP agent, so the model menu lists a second agent's models;
// the others stay out (noPluginAgents).
writeFileSync(path.join(bin, "opencode"), `#!/bin/sh\nFAKE_ACP_STATE=${JSON.stringify(path.join(work, "fake-acp"))} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "test/fixtures/fake-acp.ts"))} "$@"\n`, { mode: 0o755 });
// The plugins that come with OhMyGame, from a copy, so OMG_SHOTS_UPDATE=1 can ship a newer openai after it's installed.
const shipped = path.join(work, "shipped");
cpSync(path.join(root, "plugins"), shipped, { recursive: true });
// With OMG_SHOTS_GITHUB=1 a fake GitHub, whose sign-in waits for the code for ever; =signed-in, signed in to it as Octo.
const github = process.env.OMG_SHOTS_GITHUB ? await startFakeGitHub("Octo", [{ error: "authorization_pending" }], 2) : undefined;
const env = { ...process.env, ...(github ? { OMG_GITHUB_API: github.origin, OMG_GITHUB_LOGIN: github.origin } : {}), OMG_PLUGINS_DIR: shipped, OMG_PLUGINS_URL: process.env.OMG_PLUGINS_URL ?? "off", PATH: `${bin}${path.delimiter}${process.env.PATH}`, OMG_HOME: path.join(work, "home"), OMG_NODE: process.execPath, OMG_NO_BROWSER: "1", OMG_TEST_ENTRIES: "1", OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1", ...noPluginAgents(path.join(work, "no-agent"), ["opencode"]),
  // Neither Claude Code nor Codex on this computer, for the chat's install help.
  ...(process.env.OMG_SHOTS_NO_AGENT === "1" ? { OMG_TEST_ENTRIES: "", OMG_CLAUDE: path.join(work, "no-claude"), OMG_CODEX: path.join(work, "no-codex"), OMG_PI: path.join(work, "no-pi") } : {}) };
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();

try {
  // Seed first-run onboarding as completed so default "/" screenshots render Home; "/welcome" still renders Onboarding directly.
  // The beta.6 letter shows only with OMG_SHOTS_LETTER=1 (it goes at beta.8, see apps/web/src/update-letter.tsx).
  mkdirSync(env.OMG_HOME, { recursive: true });
  writeFileSync(path.join(env.OMG_HOME, "ui.json"), `${JSON.stringify({ version: 1, values: { "omg.choicesMoved": "1", "omg.onboarding": "done", ...(process.env.OMG_SHOTS_LETTER === "1" ? {} : { "omg.letterSeen": "0.0.0-beta.6" }) } })}\n`);
  for (const name of process.env.OMG_SHOTS_EMPTY === "1" ? [] : ["meteor-run", "tiny-farm"]) {
    omg(["new", name]);
    omg(["play", "--step", "hold right 400", "--settle", "300"], path.join(work, name));
  }
  if (process.env.OMG_SHOTS_EMPTY !== "1") {
    // The example plugins, for /plugins; fal with its key set, the others without. Pixel Sprites is in the plugin index, not with OhMyGame: from its folder.
    for (const plugin of ["fal", "openai", path.join(shipped, "pixel-sprites")]) omg(["plugin", "add", plugin, "--yes"]);
    if (process.env.OMG_SHOTS_UPDATE === "1") {
      const file = path.join(shipped, "openai", "omg-plugin.json");
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { version: string; secrets: Record<string, unknown> };
      writeFileSync(file, JSON.stringify({ ...manifest, version: "0.3.0", secrets: { ...manifest.secrets, organization: { about: "Your OpenAI organization ID", hosts: ["api.openai.com"] } } }));
    }
    if (process.env.OMG_SHOTS_GODOT === "1") {
      omg(["plugin", "add", path.join(root, "plugins", "godot"), "--yes"]);
      omg(["new", "space-rocks", "--template", "godot/2d"]);
    }
    if (process.env.OMG_SHOTS_MAKER === "1") {
      omg(["plugin", "add", path.join(shipped, "taptap-maker"), "--yes"]);
      // A TapTap Maker project as the old app moves one over: no web page, the Maker binding's config.
      omg(["new", "maker-game", "--kind", "assets"]);
      mkdirSync(path.join(work, "maker-game", ".maker-mcp"));
      writeFileSync(path.join(work, "maker-game", ".maker-mcp", "config.json"), "{}");
    }
    omg(["plugin", "config", "fal", "apiKey", "not-a-real-key"]);
    const game = path.join(work, "meteor-run");
    // Skills, for /skills: two for every project, one of meteor-run's own, and Tiled's (a plugin's).
    const skill = (folder: string, name: string, description: string, text: string) => {
      mkdirSync(path.join(folder, name), { recursive: true });
      writeFileSync(path.join(folder, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\n${text}\n`);
    };
    skill(path.join(work, "home/skills"), "hit-feel", "Makes hits feel heavy: a short pause, a shake and a flash on every hit.", "# Hit feel\n\nOn every hit:\n\n- pause the game for 60 ms\n- shake the camera 4 px for 120 ms\n- flash the hit sprite white for one frame\n\nKeep the pause shorter for small enemies.");
    mkdirSync(path.join(work, "home/skills/hit-feel/assets"), { recursive: true });
    writeFileSync(path.join(work, "home/skills/hit-feel/assets/curve.json"), "{}");
    skill(path.join(work, "home/skills"), "pixel-style", "Draws sprites in a 16-colour palette with 1 px outlines.", "Use the palette in palette.png and outline every sprite.");
    skill(path.join(game, ".agents/skills"), "meteor-waves", "How meteor-run's waves get harder.", "Each wave adds one meteor and 5% speed.");
    omg(["plugin", "add", path.join(shipped, "tiled"), "--yes"]);
    if (process.env.OMG_SHOTS_GITHUB === "signed-in") writeFileSync(path.join(work, "home/github.json"), JSON.stringify({ token: "gho_valid", login: "Octo" }), { mode: 0o600 });
    for (const [file, color] of [
      ["assets/ship.png", [79, 91, 213]],
      ["assets/meteor.png", [180, 120, 60]],
      [".ohmygame/media/generated/boss-ship.png", [200, 60, 90]],
    ] as const) {
      mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
      await writePicture(path.join(game, file), sprite(color));
    }
    // A sound, so the assets have more than one kind to filter by: a short synthesized chime.
    writeFileSync(path.join(game, "assets/jump.wav"), synthWav(0.8));
    // A chosen cover, so the card and the assets show one.
    omg(["project", "cover", "assets/ship.png"], game);
    // And an icon of its own, which the sidebar shows instead of the cover.
    omg(["project", "icon", "assets/meteor.png"], game);
    seedChat(game);
    seedCanvas(game);
  }
  const desktop = process.env.OMG_SHOTS_DESKTOP === "1" ? "desktop-macos" : process.env.OMG_SHOTS_DESKTOP === "windows" ? "desktop-windows" : undefined;
  const [width = 1440, height = 900] = (process.env.OMG_SHOTS_SIZE ?? "").split("x").map(Number).filter(Boolean);
  const size = { width, height };
  // Playwright's WebKit, from the engine's playwright-core (`npx playwright install webkit` if it is missing).
  const engineRequire = createRequire(path.join(root, "packages/engine/package.json"));
  const browser = desktop === "desktop-macos" ? await (engineRequire("playwright-core") as { webkit: { launch(): ReturnType<typeof launchBrowser> } }).webkit.launch() : await launchBrowser();
  mkdirSync(out, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    const phone = process.env.OMG_SHOTS_PHONE === "1";
    const page = await browser.newPage({ viewport: phone ? { width: 390, height: 844 } : size, colorScheme: scheme, locale: process.env.OMG_SHOTS_LOCALE || "en-US", ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    if (desktop)
      await page.addInitScript(
        `(function mark() { if (document.documentElement) document.documentElement.classList.add('${desktop}'); else document.addEventListener('readystatechange', mark, { once: true }); })();` +
          (desktop === "desktop-windows" ? `Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });` : ""),
      );
    page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
    page.on("console", (message) => message.type() === "error" && console.error(`console: ${message.text()}`));
    page.on("requestfailed", (request) => console.error(`failed: ${request.method()} ${request.url()} ${request.failure()?.errorText}`));
    await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
    await page.waitForURL((url) => url.pathname !== "/login");
    for (const [index, shot] of (paths.length ? paths : ["/"]).entries()) {
      const [route = "/", ...clicks] = shot.split(">");
      if (index > 0 || route !== "/") await page.goto(new URL(route, page.url()).href);
      // Not "networkidle": the page keeps the event stream open.
      await page.waitForSelector("header:visible, .gate-page:visible, .settings-nav:visible, .onboarding:visible");
      await page.waitForTimeout(1500);
      for (const click of clicks) {
        if (click.startsWith("~")) {
          await page.locator(click.slice(1)).first().hover();
          await page.waitForTimeout(300);
          continue;
        }
        // "=text" types into the field that has focus.
        if (click.startsWith("=")) {
          await page.keyboard.type(click.slice(1));
          await page.waitForTimeout(300);
          continue;
        }
        const target = click.replace(/^[@!+]/, "");
        // Text in an open dialog rather than the page behind it.
        const inDialog = (await page.locator('[role="dialog"]:visible').count()) > 0 ? '[role="dialog"]:visible >> ' : "";
        await page.click(click.startsWith("@") ? `[aria-label="${target}"]` : `${inDialog}text="${target}" >> visible=true`, { button: click.startsWith("!") ? "right" : "left", ...(click.startsWith("+") ? { modifiers: ["ControlOrMeta" as const] } : {}) });
        await page.waitForTimeout(300);
      }
      // A model's viewer takes a moment to load three.js and draw.
      await page.waitForTimeout(500);
      await page.waitForSelector(".model-view-state .ui-spinner", { state: "detached", timeout: 15_000 }).catch(() => console.error("a model was still loading"));
      const file = path.join(out, `${shot.replace(/\W+/g, "-").replace(/^-|-$/g, "") || "home"}-${scheme}.png`);
      await page.screenshot({ path: process.env.OMG_SHOTS_PHONE === "1" ? file.replace(/\.png$/, "-phone.png") : file, fullPage: process.env.OMG_SHOTS_PHONE === "1" });
      console.log(file);
    }
    await page.close();
  }
  await browser.close();
} finally {
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  await github?.close();
  rmSync(work, { recursive: true, force: true });
}

/** A canvas as the old daemon writes it: the sketch's art on a board, a note read by the enemy, one node generating, one failed, one whose picture is gone. */
function seedCanvas(game: string) {
  const board = "b0a4d000-0000-4000-8000-000000000001";
  const art = path.join(root, "test/fixtures/art");
  const media = path.join(game, ".ohmygame/media/generated");
  mkdirSync(media, { recursive: true });
  for (const name of ["a-player.png", "a-enemy.png", "a-bg.png"]) copyFileSync(path.join(art, name), path.join(media, name));
  copyFileSync(path.join(root, "plugins/blender/templates/three/models/hero.glb"), path.join(media, "hero.glb"));
  writeFileSync(path.join(media, "laser.wav"), synthWav(1.6));
  const image = (id: string, title: string, x: number, prompt: string, assetId?: string) => ({
    id, type: "image", title, position: { x, y: 40 },
    data: { prompt, images: [], model: { provider: "codex-cli", id: "codex-image" }, params: { resolution: "1K", aspectRatio: "1:1" }, ...(assetId ? { assetId } : {}) },
  });
  const files = {
    ".ohmygame/canvas/index.json": { version: 1, boards: [{ id: board, name: "Art" }] },
    [`.ohmygame/canvas/boards/${board}.json`]: {
      version: 2, viewport: { width: 1280, height: 720 },
      nodes: [
        image("player", "Player ship", 0, "top-down player ship, blue and white, pointing up", "asset-player"),
        image("enemy", "Enemy ship", 300, "top-down alien fighter, red and purple, pointing down", "asset-enemy"),
        image("background", "Background", 600, "deep space, vertical scrolling, stars and a faint nebula"),
        { id: "hero", type: "model-3d", title: "Hero", position: { x: 900, y: 40 }, data: { prompt: "a small friendly robot", images: [], assetId: "asset-hero" } },
        { ...image("logo", "Logo", 300, "the game's logo, chunky letters", "asset-logo"), position: { x: 300, y: 400 } },
        { id: "laser", type: "audio", title: "Laser fire", position: { x: 600, y: 400 }, data: { prompt: "crisp retro laser pulse with a short tail", assetId: "asset-laser" } },
        { id: "waves", type: "text", position: { x: -10, y: 400 }, width: 250, height: 96, data: { text: "Enemies come down from the top in waves of five; the third wave fires back." } },
      ],
      edges: [{ id: "waves-enemy", source: "waves", target: "enemy" }],
    },
    ".ohmygame/assets.json": { version: 2, assets: { "asset-player": { name: "a-player.png", path: ".ohmygame/media/generated/a-player.png", origin: "generated" }, "asset-enemy": { name: "a-enemy.png", path: ".ohmygame/media/generated/a-enemy.png", origin: "generated" }, "asset-hero": { name: "hero.glb", path: ".ohmygame/media/generated/hero.glb", origin: "generated" }, "asset-logo": { name: "a-logo.png", path: ".ohmygame/media/generated/a-logo.png", origin: "generated" }, "asset-laser": { name: "laser.wav", path: ".ohmygame/media/generated/laser.wav", origin: "generated" } } },
    ".ohmygame/jobs/j-enemy.json": { id: "j-enemy", status: "running", createdAt: new Date(Date.now() - 12_000).toISOString(), context: { boardId: board, nodeId: "enemy" } },
    ".ohmygame/jobs/j-background.json": { id: "j-background", status: "failed", error: "The model refused the prompt", createdAt: new Date().toISOString(), context: { boardId: board, nodeId: "background" } },
  };
  for (const [file, value] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
    writeFileSync(path.join(game, file), `${JSON.stringify(value, null, 2)}\n`);
  }
}

/** A chat as the panel shows it mid-work: an earlier turn from its record, then the fake agent asking. */
function seedChat(game: string): void {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const lines = [
    // Started with Claude Code, then moved to the fake agent (switched), which has it since.
    { meta: { version: 1, id: "c0ffee01", agent: "fake", title: "Add a boss at the end of level 1", createdAt: at(9), others: { claude: { session: "11111111-2222-4333-8444-555555555555", seen: "8" } } } },
    { item: { id: "1", at: at(9), kind: "user", text: "Add a boss at the end of level 1, a big ship that shoots spreads" } },
    ...["Read game.js", "Searched for spawnEnemy", "Edited game.js", 'Ran omg play --step "hold right 2000"'].map((title, index) => ({ item: { id: String(index + 2), at: at(8), kind: "tool", title, status: "done" } })),
    { item: { id: "6", at: at(8), kind: "confirm", title: 'Spend credits: omg gen image "Top-down boss battleship sprite, heavy armor plates, glowing red core, pointing down…"', always: true, answer: "always" } },
    { item: { id: "7", at: at(7), kind: "agent", text: "**The boss is in.** It comes after the last wave:\n\n- 40 HP, with a health bar at the top\n- a five-bullet spread every two seconds\n- its sprite is `assets/boss.png`\n\nThe playtest shows no errors." } },
    { item: { id: "8", at: at(7), kind: "usage", usage: { input: 2100, cacheRead: 148_000, cacheWrite: 3400, output: 1850 } } },
    { item: { id: "9", at: at(6), kind: "switched", agent: "fake", from: "claude" } },
    // A turn asked to save the chat as a Skill, and the Skill it wrote.
    { item: { id: "10", at: at(6), kind: "user", text: "Keep how the boss fires", folders: ["art/boss"], skill: true } },
    { item: { id: "11", at: at(6), kind: "agent", text: "Saved it as **boss-patterns**." } },
    { item: { id: "12", at: at(6), kind: "skill", name: "boss-patterns", description: "How meteor-run's bosses fire their spreads", updated: false } },
    // A turn that delegated two parallel worker chats in sibling projects.
    { item: { id: "13", at: at(4), kind: "user", text: "Delegate the boss arena and audio polish to Codex in sibling prototypes" } },
    {
      item: {
        id: "14",
        at: at(4),
        kind: "tool",
        title: "Codex · Tower Defense: Build boss arena prototype",
        status: "done",
        detail: "Worker Codex finished in Tower Defense (chat d1e2f3a4).\nChanged 3 files: src/arena.ts, src/boss.ts, index.html",
        step: {
          action: "helper",
          target: "Build boss arena prototype",
          helper: {
            mode: "tracked",
            role: "codex",
            outcome: "completed",
            steps: 12,
            finishedAt: at(2),
            delegate: { project: path.join(path.dirname(game), "tower-defense"), chat: "d1e2f3a4", agent: "codex", model: "gpt-6.3-astra", projectName: "Tower Defense" },
          },
        },
      },
    },
    {
      item: {
        id: "15",
        at: at(3),
        kind: "tool",
        title: "Codex · Synth Lab: Synthesize spread-fire SFX",
        status: "done",
        detail: "Worker Codex finished in Synth Lab (chat b4c5d6e7).\nSynthesized 4 Web Audio cues with zero clipping.",
        step: {
          action: "helper",
          target: "Synthesize spread-fire SFX",
          helper: {
            mode: "tracked",
            role: "codex",
            outcome: "completed",
            steps: 7,
            finishedAt: at(1),
            delegate: { project: path.join(path.dirname(game), "synth-lab"), chat: "b4c5d6e7", agent: "codex", model: "gpt-6.3-astra", projectName: "Synth Lab" },
          },
        },
      },
    },
  ];
  mkdirSync(path.join(game, ".agents/skills/boss-patterns"), { recursive: true });
  writeFileSync(path.join(game, ".agents/skills/boss-patterns/SKILL.md"), "---\nname: boss-patterns\ndescription: How meteor-run's bosses fire their spreads\n---\n\nA five-bullet spread every two seconds, 15° apart.\n");
  mkdirSync(path.join(game, ".ohmygame/chats"), { recursive: true });
  writeFileSync(path.join(game, ".ohmygame/chats/c0ffee01.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  // Waits for an answer until the engine stops.
  spawn(omgBinary, ["chat", "send", "--chat", "c0ffee01", "--wait", "0", "Now give it a sprite; keep a to-do; ask me before writing files"], { cwd: game, env, stdio: "ignore" }).unref();
}

/** A 48×48 diamond on a transparent background. */
function sprite([red, green, blue]: readonly [number, number, number]) {
  const size = 48;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) if (Math.abs(x - 23.5) + Math.abs(y - 23.5) < 22) data.set([red, green, blue, 255], (y * size + x) * 4);
  return { width: size, height: size, data };
}

/** A short mono 16-bit PCM WAV with shaped transients so waveforms show real dynamics. */
function synthWav(seconds: number): Buffer {
  const sampleRate = 8000;
  const count = Math.round(sampleRate * seconds);
  const dataBytes = count * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < count; index++) {
    const t = index / sampleRate;
    const progress = index / count;
    const burst = Math.exp(-progress * 3.2) * 0.72 + Math.exp(-((progress - 0.42) ** 2) / 0.012) * 0.85 + Math.exp(-((progress - 0.72) ** 2) / 0.008) * 0.48;
    const env = Math.min(1, progress * 35) * Math.min(1, (1 - progress) * 20) * Math.min(1, burst);
    const wave = Math.sin(2 * Math.PI * (340 - 120 * progress) * t) * 0.7 + Math.sin(2 * Math.PI * 820 * t) * 0.3;
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, wave * env)) * 28000), 44 + index * 2);
  }
  return wav;
}
