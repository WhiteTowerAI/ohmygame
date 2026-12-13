// Clicks through the web UI the way a person would, against a fresh engine in
// a temp folder, and fails on the first step that doesn't work. Screenshots go
// to <out>. For checking UI behaviour, next to web-shots.ts for looks.
//
//   bun run build:web && node scripts/web-flows.ts <out-folder> [--lan]
//
// Always: New game, then Playtest, then chatting with the test entries' fake
// agent (streaming, a question, tool steps, stop, a message from `omg chat`, a
// second chat, moving a chat to another agent), then the canvas (Next's own, with a fake Codex and the fake old daemon's models), then a paid job shows as generating, then signing in by
// emailed code (against a fake sign-in service) and out again, then a project card's menu (rename, duplicate,
// remove from the list), then sharing. Skills come from a fake market.
// --lan: also pairs a phone-sized browser over this computer's real network
// address (by QR link and by typed code), plays through it, unpairs. The
// listener is gone when the script ends.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser, writePicture } from "../packages/engine/src/index.ts";
import { fakeAuth, fakeCloud, fakePluginIndex, fakeSkillsMarket, noPluginAgents, PIXEL } from "../test/fakes.ts";

const [out, ...flags] = process.argv.slice(2);
if (!out) {
  console.error("Usage: web-flows.ts <out-folder> [--lan]");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-web-flows-"));
// Fake sign-in service and cloud: pat@example.com signs in with the code 123456.
const auth = await fakeAuth();
const cloud = await fakeCloud();
// A fake Skills market, signed with its own key.
const skillsMarket = await fakeSkillsMarket();
// A fake plugin index, signed with its own key, with ada/tint on its mirror.
const pluginIndex = await fakePluginIndex();
// Godot, as OhMyGame's plugin in the index (it doesn't come with OhMyGame), for Discover's engine group.
pluginIndex.add("ohmygame/godot", "2.0.0", "Godot games: run, export for the web, open the editor", { displayName: "Godot", categories: ["engine"], programs: ["godot"], secrets: undefined, uses: undefined }, "WhiteTowerAI/ohmygame-plugins");
const env: Record<string, string | undefined> = {
  ...process.env,
  OMG_HOME: path.join(work, "home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_TEST_ENTRIES: "1",
  OMG_AUTH_URL: auth.url,
  OMG_AUTH_KEY: "fake",
  OMG_CLOUD_URL: cloud.url,
  OMG_SKILLS_URL: skillsMarket.url,
  OMG_SKILLS_KEYS: skillsMarket.keys,
  OMG_PLUGINS_URL: pluginIndex.url,
  OMG_PLUGINS_KEYS: pluginIndex.keys,
  // Fake sessions stay out of this person's keychain.
  OMG_KEYCHAIN: "file",
  // The fake old daemon, whose models the canvas also runs, and a fake Codex for Codex Image.
  OMG_CODEX: path.join(work, "codex"),
  CODEX_HOME: path.join(work, "codex-home"),
  // And a fake Claude Code: the pages ask every installed agent for its subscription windows.
  OMG_CLAUDE: path.join(work, "claude"),
  CLAUDE_CONFIG_DIR: path.join(work, "claude-config"),
  // The fake TapTap Maker CLI's state (test/fixtures/fake-maker.mjs).
  FAKE_MAKER_STATE: path.join(work, "maker-state"),
  // Show in Finder runs this open (xdg-open elsewhere), which writes down what it was given instead.
  PATH: `${path.join(work, "bin")}${path.delimiter}${process.env.PATH}`,
  // The agents bundled plugins add: OpenCode is the fake ACP agent (in bin), the others aren't here.
  ...noPluginAgents(path.join(work, "no-agent"), ["opencode"]),
};
if (!flags.includes("--lan")) env.OMG_LAN_ADDRESS = "127.0.0.1";
else delete env.OMG_LAN_ADDRESS;
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();
const step = (message: string) => console.log(`ok   ${message}`);
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launchBrowser>>["newPage"]>>;
/** Brings a panel forward: its tab where it is open, else the middle area's + menu. */
const openPanel = async (page: Page, name: string) => {
  const tab = page.getByRole("tab", { name, exact: true });
  const add = page.locator(".dock-area-center button[aria-label='Add panel']");
  // After a reload the tabs come with the dock: looked for before it shows, an open panel seems closed.
  await tab.or(add).first().waitFor();
  if (await tab.count()) return tab.click();
  await add.click();
  await page.click(`[role=menuitem]:has-text('${name}')`);
};
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

mkdirSync(path.join(work, "bin"));
// `open -Ra` is the code panel asking which editors there are (every one, here): not something opened.
for (const name of ["open", "xdg-open"]) writeFileSync(path.join(work, "bin", name), `#!/bin/sh\n[ "$1" = "-Ra" ] && exit 0\necho "$@" > ${JSON.stringify(path.join(work, "revealed.txt"))}\n`, { mode: 0o755 });
// Signed out while claude-signed-out is there (the M35 step), as `claude auth status` and its turns say.
writeFileSync(env.OMG_CLAUDE!, `#!/bin/sh\n[ -f ${JSON.stringify(path.join(work, "claude-signed-out"))} ] && export FAKE_CLAUDE_SIGNED_OUT=1\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "test/fixtures/fake-claude.ts"))} "$@"\n`, { mode: 0o755 });
writeFileSync(env.OMG_CODEX!, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "test/fixtures/fake-codex.ts"))} "$@"\n`, { mode: 0o755 });
// OpenCode, as the fake ACP agent, its sessions kept in the work folder.
writeFileSync(path.join(work, "bin", "opencode"), `#!/bin/sh\nFAKE_ACP_STATE=${JSON.stringify(path.join(work, "fake-acp"))} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(root, "test/fixtures/fake-acp.ts"))} "$@"\n`, { mode: 0o755 });

try {
  // Seed first-run onboarding as completed so the Home flow lands directly on Home.
  mkdirSync(env.OMG_HOME!, { recursive: true });
  writeFileSync(path.join(env.OMG_HOME!, "ui.json"), `${JSON.stringify({ version: 1, values: { "omg.choicesMoved": "1", "omg.onboarding": "done" } })}\n`);
  const browser = await launchBrowser();
  // In English whatever this computer's language: the steps find controls by their English names. Every page and
  // context says so; the one checking Chinese says zh-CN.
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  page.on("pageerror", (error) => console.error(`page error: ${error.message}`));

  // No project yet: Home as always, the three kinds' cards, then the example games with their covers; nothing is
  // missing (the test entries' fake agent).
  await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
  await page.waitForSelector("#home-new-heading");
  if ((await page.locator(".new-game-card").count()) !== 3) throw new Error("Home doesn't show the three kinds");
  await page.waitForFunction(`document.querySelector(".home-examples .example-card img")?.naturalWidth > 0`);
  if (await page.locator(".projects-missing").count()) throw new Error("Home says this computer lacks something");
  await page.screenshot({ path: path.join(out, "home-first.png") });
  step("No project yet: Home shows the three kinds' cards and the example games");

  omg(["new", "first"]);
  await page.reload();
  await page.waitForSelector(".home-continue .project-card:has-text('first')");
  await page.click(".sidebar a[href='/projects']");
  await page.waitForSelector(".projects-grid .project-card:has-text('first')");
  step("omg open signs in; Home and Projects list the project");

  // Only controls get tips: an icon button's name shows, a card's time doesn't.
  const tip = page.locator("[role=tooltip]");
  await page.locator(".projects-grid .project-card:has-text('first') .project-card-details").hover();
  await page.waitForTimeout(700);
  if (await tip.count()) throw new Error(`A project's time shows a tip: ${await tip.innerText()}`);
  await page.locator(".sidebar button[aria-label=Search]").hover();
  await tip.waitFor();
  await page.mouse.move(700, 600);
  step("Tips: an icon button shows its name; a project's time shows none");

  // ZIP or folder is the dialog's only way in now.
  await page.click("button:has-text('New project')");
  await page.click("[role=menuitem]:has-text('ZIP or folder')");
  await page.waitForSelector(".ui-dialog .new-project-drop");
  await page.keyboard.press("Escape");
  // A ZIP dropped anywhere on the page opens the dialog with it.
  const zip = await page.evaluateHandle(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["PK"], "racer.zip", { type: "application/zip" }));
    return transfer;
  })()`);
  await page.dispatchEvent(".projects-import-region", "dragenter", { dataTransfer: zip });
  await page.locator(".projects-drop-overlay:has-text('Drop a folder or ZIP')").waitFor();
  await page.screenshot({ path: path.join(out, "projects-drop.png") });
  await page.dispatchEvent(".projects-import-region", "drop", { dataTransfer: zip });
  await page.waitForSelector(".ui-dialog .new-project-drop:has-text('racer.zip')");
  if ((await page.getByRole("textbox", { name: "Folder" }).inputValue()).split("/").pop() !== "racer") throw new Error("The dropped ZIP didn't name the folder");
  if (await page.locator(".projects-drop-overlay").count()) throw new Error("The drop overlay stayed");
  await page.keyboard.press("Escape");
  step("Projects: ZIP or folder opens the dialog, and a ZIP dropped on the page opens it with that ZIP");
  // A project without a game page: the Game tab says where the game will be, not the server's Not found.
  omg(["new", "sketches", "--kind", "assets"]);
  await page.goto(new URL("/p/sketches", page.url()).href);
  await page.getByRole("tab", { name: "Game", exact: true }).click();
  await page.locator(".dock-area-center :text('Preview will appear here')").waitFor();
  await page.screenshot({ path: path.join(out, "no-game.png") });
  step("A project without a game page: the Game tab shows where the game will be");
  await page.goto(new URL("/projects", page.url()).href);
  await page.click(".sidebar a[href='/']");
  // A kind's card opens the new project dialog on that kind, as OhMyGame's; Blank project makes it without a message.
  await page.click(".new-game-card:has-text('Web Game')");
  await page.waitForSelector(".new-game-dialog .new-game-type[aria-checked=true]:has-text('Web Game')");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `new-game-dialog-${scheme}.png`) });
  }
  await page.click(".new-game-dialog button:has-text('Blank project')");
  await page.waitForURL(/\/p\/my-game$/);
  await page.waitForSelector("textarea[placeholder^='Describe your web game']");
  if (!existsSync(path.join(work, "my-game/index.html"))) throw new Error("The web game kind came without index.html");
  if (path.dirname(realpathSync(path.join(work, "my-game"))) !== realpathSync(work)) throw new Error("The project isn't beside the others");
  await page.screenshot({ path: path.join(out, "new-web-game.png") });
  step("A kind's card opens the new project dialog; Blank project makes that kind beside the others and opens it, the chat asking for that kind of game (dark, light)");
  // From the dialog with a message (the rail's + opens it on the kind used last): keeps its stable folder (`my-game-2`)
  // and updates its display title in `ohmygame.json` live when the agent sets it.
  await page.click(".project-rail .sidebar-app-new");
  await page.fill(".new-game-dialog textarea", "a little racing game, call it second");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/p\/my-game-2$/);
  if (!existsSync(path.join(work, "my-game"))) throw new Error("The dialog's project took my-game's folder");
  await page.waitForSelector(".project-name:has-text('second')");
  if (JSON.parse(readFileSync(path.join(work, "my-game-2/ohmygame.json"), "utf8")).title !== "second") throw new Error("ohmygame.json didn't take the project title");
  step("The project keeps its stable folder while its ohmygame.json display title updates live");
  await page.click(".dock-area-left button[aria-label=Maximize]");
  await page.locator(".dock-area-center").waitFor({ state: "hidden" });
  await page.click(".dock-area-left button[aria-label=Restore]");
  await page.locator(".dock-area-center").waitFor();
  step("Maximize fills the page with the chat; Restore brings the game back");
  // Panels drag between four areas, as OhMyGame's: the Game tab to the right side, which a drag shows; the game
  // keeps running, the page remembers it, and the tab's menu puts the default back.
  const secondPreview = omg(["preview"], path.join(work, "my-game-2"));
  const secondFrame = () => page.frames().find((frame) => frame.url().startsWith(secondPreview));
  for (let tries = 0; !secondFrame() && tries < 50; tries++) await page.waitForTimeout(100);
  await secondFrame()!.evaluate("window.notMoved = true");
  const gameTab = page.locator(".dock-area-center .dock-tab:has-text('Game')");
  const tabBox = (await gameTab.boundingBox())!;
  await page.mouse.move(tabBox.x + tabBox.width / 2, tabBox.y + tabBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(tabBox.x + tabBox.width / 2 + 30, tabBox.y + tabBox.height / 2 + 30, { steps: 4 });
  const zone = page.locator(".dock-zone-right");
  await zone.waitFor();
  await page.screenshot({ path: path.join(out, "drag-panel.png") });
  const zoneBox = (await zone.boundingBox())!;
  await page.mouse.move(zoneBox.x + zoneBox.width / 2, zoneBox.y + zoneBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.locator(".dock-area-right .dock-tab:has-text('Game')").waitFor();
  if (!(await secondFrame()?.evaluate("window.notMoved === true"))) throw new Error("Moving the Game panel reloaded the game");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `four-areas-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  // A phone has one area for them all, whatever the layout: the game first, then the chat and the canvas.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".dock-tab-label:text-is('Chat')").waitFor();
  const phoneTabs = (await page.locator(".dock-tab-label").allTextContents()).join(",");
  if (phoneTabs !== "Game,Chat,Canvas") throw new Error(`A phone's tabs are ${phoneTabs}`);
  await page.click(".dock-tab-button:has-text('Chat')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "four-areas-phone.png") });
  await page.click(".dock-tab-button:has-text('Game')");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.locator(".dock-area-right .dock-tab:has-text('Game')").waitFor();
  await page.click(".dock-area-right .dock-tab:has-text('Game')", { button: "right" });
  await page.click(".ui-menu [role=menuitem]:has-text('Restore default layout')");
  await page.locator(".dock-area-center .dock-tab:has-text('Game')").waitFor();
  if (await page.locator(".dock-area-right").isVisible()) throw new Error("The right area stayed after the default came back");
  step("The Game tab drags to the right side without reloading the game; a phone still has them all as tabs; the project keeps it; the tab's menu restores the default (dark, light, phone)");
  // Maximizing the game keeps the view unobstructed (no floating chat overlay); when the agent waits or works while
  // the chat panel is hidden, a quiet top-bar pill jumps back to Chat without losing what was typed.
  await page.fill(".dock-area-left textarea[aria-label=Message]", "half written");
  await page.click(".dock-area-center button[aria-label=Maximize]");
  await page.locator(".dock-area-left").waitFor({ state: "hidden" });
  if (await page.locator(".floating-chat").count()) throw new Error("Maximized game still shows a floating chat overlay");
  omg(["chat", "send", "ask before writing", "--wait", "0"], path.join(work, "my-game-2"));
  await page.locator(".project-chat-pill:has-text('Needs input')").waitFor();
  await page.click(".project-chat-pill");
  await page.locator(".dock-area-left").waitFor();
  await page.locator(".dock-area-left .approval-card").getByRole("button", { name: "Deny", exact: true }).click();
  await page.locator(".dock-area-left .approval-card").waitFor({ state: "detached" });
  await page.locator(".dock-area-left button[aria-label=Stop]").waitFor({ state: "detached" });
  if ((await page.inputValue(".dock-area-left textarea[aria-label=Message]")) !== "half written") throw new Error("The chat panel's composer lost what was typed while hidden");
  await page.fill(".dock-area-left textarea[aria-label=Message]", "");
  step("Maximizing the game keeps the view unobstructed; when Chat is hidden and needs input, the top-bar pill returns to Chat keeping what was typed");
  // Picking an element in the game, as OhMyGame's: the next click in the game names it for the chat instead of
  // reaching the game; it goes with the next message, and the agent is told where it is.
  await page.click(".dock-area-center button[aria-label='Pick an element in the game']");
  await page.locator(".preview-pick-hint").waitFor();
  const picked = page.frameLocator(".dock-area-center iframe.preview-frame");
  await picked.locator("canvas#game").hover({ position: { x: 200, y: 200 } });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `pick-element-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await picked.locator("canvas#game").click({ position: { x: 200, y: 200 } });
  await page.locator(".preview-pick-hint").waitFor({ state: "detached" });
  await page.locator(".dock-area-left .composer-context:has-text('<canvas>')").waitFor();
  await page.fill(".dock-area-left textarea[aria-label=Message]", "make this brighter");
  await page.press(".dock-area-left textarea[aria-label=Message]", "Enter");
  await page.locator(".user-message-context:has-text('<canvas>')").waitFor();
  await page.locator(".assistant-message:has-text('CSS path: #game')").waitFor();
  if (await page.locator(".composer-context:has-text('<canvas>')").count()) throw new Error("The picked element stayed for the next message");
  step("Pick an element: a click in the game puts it in the composer instead of reaching the game, and it goes with the next message");

  {
    // Recording while the person plays: a tone through Web Audio first, so the recording has the game's sound.
    const game = await (await page.locator(".dock-area-center iframe.preview-frame").elementHandle())!.contentFrame();
    await game!.evaluate(`(() => { const context = new AudioContext(); const tone = context.createOscillator(); const gain = context.createGain(); gain.gain.value = 0.05; tone.connect(gain).connect(context.destination); tone.start(); window.__testTone = context; })()`);
    await page.click(".dock-area-center button[aria-label='More game actions']");
    await page.getByRole("menuitem", { name: "Record the game" }).click();
    await page.waitForSelector(".dock-area-center .preview-record-button.is-recording");
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(out, "record-game.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "record-game-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.click(".dock-area-center .preview-record-button.is-recording");
    await page.waitForSelector("text=Recording saved to the project's assets", { timeout: 30_000 });
    await game!.evaluate(`window.__testTone && window.__testTone.close()`);
    const saved = execFileSync("find", [work, "-path", "*/.ohmygame/media/recordings/recording-*"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
    if (saved.length !== 1) throw new Error(`Expected one recording, found ${saved.length}`);
    const video = readFileSync(saved[0]!);
    const mp4 = saved[0]!.endsWith(".mp4");
    if (mp4 ? video.subarray(4, 8).toString() !== "ftyp" : video.readUInt32BE(0) !== 0x1a45dfa3) throw new Error(`${path.basename(saved[0]!)} isn't a video`);
    if (!video.includes(mp4 ? "mp4a" : "A_OPUS")) throw new Error("The recording has no sound track");
    if (video.length < 10_000) throw new Error(`The recording is only ${video.length} bytes`);
    step("Record the game: from the game's More menu, the time shows while it records and stops it; the game's canvas and its Web Audio are saved to the project's media (light, dark)");
  }

  {
    // The game's uncaught error shows under it, the first line in the row; a size from More shows the game at that size.
    const game = await (await page.locator(".dock-area-center iframe.preview-frame").elementHandle())!.contentFrame();
    await game!.evaluate(`setTimeout(() => { throw new Error("Boom at level 2"); })`);
    await page.waitForSelector(".dock-area-center .game-error:has-text('Boom at level 2')");
    await page.waitForSelector(".dock-area-center .game-error button:has-text('Ask the agent to fix')");
    await page.click(".dock-area-center button[aria-label='More game actions']");
    await page.getByText("Phone · 375 × 667").click();
    await page.waitForFunction(`document.querySelector(".dock-area-center iframe.preview-frame")?.getBoundingClientRect().width === 375`);
    await page.waitForSelector(".ui-toast", { state: "detached", timeout: 20_000 });
    await page.screenshot({ path: path.join(out, "game-error.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "game-error-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.click(".dock-area-center .game-error button[aria-label='Close']");
    await page.click(".dock-area-center button[aria-label='More game actions']");
    await page.getByText("Fit the panel").click();
    await page.waitForFunction(`document.querySelector(".dock-area-center iframe.preview-frame").getBoundingClientRect().width > 375 && !document.querySelector(".game-error")`);
    step("Game: an error the game throws shows under it with Ask the agent to fix; More › Size shows it at a phone's size and back (light, dark)");
  }

  {
    // The desktop shell on macOS (native-game.tsx): the game is the shell's own view over the panel, not a frame. A
    // stand-in shell here records what the page asks of it and answers a still; the bridge's messages come as omg-game.
    const shell = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
    await shell.addCookies(await page.context().cookies());
    const desktop = await shell.newPage();
    desktop.on("pageerror", (error) => console.error(`page error: ${error.message}`));
    await desktop.addInitScript(`(() => {
      const calls = [];
      window.__shellCalls = calls;
      window.__TAURI_INTERNALS__ = {
        invoke: async (command, args = {}) => {
          calls.push([command, JSON.parse(JSON.stringify(args))]);
          if (command !== "game_capture") return null;
          const canvas = Object.assign(document.createElement("canvas"), { width: 8, height: 8 });
          return await (await new Promise((done) => canvas.toBlob(done, "image/jpeg"))).arrayBuffer();
        },
      };
      (function mark() {
        if (document.documentElement) document.documentElement.classList.add("desktop-macos");
        else document.addEventListener("readystatechange", mark, { once: true });
      })();
    })()`);
    await desktop.goto(page.url());
    const box = desktop.locator(".dock-area-center [data-native-game-preview]");
    await box.waitFor();
    if (await desktop.locator(".dock-area-center iframe.preview-frame").count()) throw new Error("The desktop page still has the game's frame");
    type Call = [string, { url?: string; x?: number; y?: number; width?: number; height?: number; visible?: boolean; message?: Record<string, unknown> }];
    const calls = () => desktop.evaluate("window.__shellCalls") as Promise<Call[]>;
    const placed = async () => (await calls()).filter(([command]) => command === "game_place").at(-1)?.[1];
    await desktop.waitForFunction(`window.__shellCalls.some(([command]) => command === "game_place")`);
    const bounds = (await box.boundingBox())!;
    const first = (await placed())!;
    if (!first.visible || !first.url?.startsWith("http://127.0.0.1:") || Math.abs(first.x! - bounds.x) > 1 || Math.abs(first.y! - bounds.y) > 1 || Math.abs(first.width! - bounds.width) > 1 || Math.abs(first.height! - bounds.height) > 1)
      throw new Error(`The game's view went to ${JSON.stringify(first)}, not over its panel at ${JSON.stringify(bounds)}`);
    // A menu over the game hides the view, with a still of it standing in; closing the menu shows it again.
    await desktop.evaluate(`dispatchEvent(new CustomEvent("omg-game", { detail: { ohmygame: "bridge" } }))`);
    await desktop.click(".dock-area-center button[aria-label='More game actions']");
    await desktop.getByRole("menuitem", { name: "Record the game" }).waitFor();
    await desktop.locator(".dock-area-center .preview-frame-still").waitFor();
    await desktop.waitForFunction(`window.__shellCalls.filter(([command]) => command === "game_place").at(-1)?.[1].visible === false`);
    if (!(await calls()).some(([command]) => command === "game_capture")) throw new Error("The still wasn't asked of the shell");
    await desktop.keyboard.press("Escape");
    await desktop.locator(".dock-area-center .preview-frame-still").waitFor({ state: "detached" });
    if (!(await placed())!.visible) throw new Error("The game's view stayed hidden after the menu closed");
    // Picking goes to the view through the shell, and the pick comes back from it.
    await desktop.click(".dock-area-center button[aria-label='Pick an element in the game']");
    await desktop.waitForFunction(`window.__shellCalls.some(([command, args]) => command === "game_post" && args.message?.ohmygame === "pick" && args.message.active === true)`);
    await desktop.evaluate(`dispatchEvent(new CustomEvent("omg-game", { detail: { ohmygame: "picked", pick: { tag: "canvas", selector: "#game", box: { x: 0, y: 0, width: 10, height: 10 }, page: "/" } } }))`);
    await desktop.locator(".dock-area-left .composer-context:has-text('<canvas>')").waitFor();
    // Leaving the project takes the view away.
    await desktop.click("a.sidebar-brand");
    await desktop.waitForFunction(`window.__shellCalls.some(([command]) => command === "game_remove")`);
    await shell.close();
    step("Desktop shell: the game is the shell's own view over its panel; a menu over it hides it with a still standing in, picking goes through the shell, and leaving the project takes it away");
  }

  // AI playtest asks the chat's agent to play the game itself, in the chat, and shows the Playtest panel, which updates
  // live as each `omg play` run finishes.
  await page.click("button[aria-label=Playtest]");
  await page.locator(".user-input:has-text('Playtest the game like a player')").waitFor();
  await page.locator(".assistant-message:has-text('You said: Playtest the game like a player')").waitFor();
  step("AI playtest shows the Playtest panel and asks the chat's agent to play the game, which answers in the chat");

  // The panel's quick check watches the game without the agent.
  await openPanel(page, "Playtest");
  await page.click(".dock-area-center button:has-text('Quick check')");
  await page.waitForSelector(".playtest-status:has-text('No errors')", { timeout: 60_000 });
  const shots = await page.locator(".playtest-shots img").count();
  if (shots !== 3) throw new Error(`Playtest showed ${shots} screenshots, not 3`);
  await page.screenshot({ path: path.join(out, "after-playtest.png") });
  // The panel asks the agent too, beside the checks that need none.
  await page.locator(".playtest-head button:has-text('Playtest')").waitFor();
  step("Quick check in the Playtest panel shows three screenshots and no errors; the panel has AI playtest too");

  {
    // The Browser panel shows the project's tab of the engine's browser. The tab opening (an agent's call here) brings
    // the panel in beside the game; the person then opens a page from the address bar.
    const project = realpathSync(path.join(work, "my-game-2"));
    const game = omg(["preview"], project);
    execFileSync(omgBinary, ["browser", "open", game], { cwd: project, env, encoding: "utf8" });
    await page.waitForSelector(".dock-area-center [role=tab]:has-text('Browser')");
    await openPanel(page, "Browser");
    await page.waitForFunction(`(document.querySelector(".browser-frame")?.naturalWidth ?? 0) > 0`);
    await page.screenshot({ path: path.join(out, "browser.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "browser-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.fill(".browser-address", `${game}?again`);
    await page.press(".browser-address", "Enter");
    await page.waitForFunction(`document.querySelector(".browser-address").value.endsWith("?again")`);
    await page.click(".browser-frame", { position: { x: 200, y: 200 } });
    await page.mouse.wheel(0, 300);
    if (!JSON.parse(omg(["browser", "state", "--json"], project)).result.data.url.endsWith("?again")) throw new Error("The address bar didn't open the page");
    step("Browser: the tab opening brings the panel in, showing the tab; the address bar opens a page (light, dark)");
    await openPanel(page, "Playtest");
  }

  // A recorded run, as the agent's AI playtest makes one (`omg play --record`): the Playtest panel updates live without
  // reloading, shows the recording above all its screenshots, and lets the person switch between kept runs.
  omg(["play", "--record", "--step", "wait 1500", "--step", "shot", "--step", "wait 500", "--step", "shot"], path.join(work, "my-game-2"));
  await page.waitForSelector(".playtest-video", { timeout: 60_000 });
  await page.waitForFunction(`(() => { const video = document.querySelector(".playtest-video"); return video && video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 1; })()`, undefined, { timeout: 10_000 });
  if (await page.locator(".playtest-head button:has-text('Record')").count()) throw new Error("The Playtest panel still has Record");
  await page.screenshot({ path: path.join(out, "playtest-recorded.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "playtest-recorded-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.click(".playtest-head [aria-label=Playtests]");
  // The one before it: the quick check, which has no recording.
  await page.locator("[role=option]").nth(1).click();
  await page.locator(".playtest-video").waitFor({ state: "detached" });
  const earlier = await page.locator(".playtest-shots img").count();
  if (earlier !== 3) throw new Error(`The quick check chosen shows ${earlier} screenshots, not 3`);
  step("A recorded playtest shows its recording, which knows its length, above all its screenshots; an earlier run can be chosen (light, dark)");

  const field = "textarea[aria-label=Message]";
  // The chat that named the project, which the page reopened in the renamed folder.
  await page.waitForSelector("text=You said: a little racing game, call it second");
  await page.fill(field, "hello there");
  await page.press(field, "Enter");
  await page.waitForSelector("text=You said: hello there");
  if ((await page.inputValue(field)) !== "") throw new Error("The field kept the sent message");
  step("Chat: a message gets the agent's reply");

  // Dragging the chat's edge resizes it without selecting the text it passes over. The desktop app's system WebKit
  // only takes -webkit-user-select, which the CSS minifier drops unless it is told the browsers.
  const styles = readdirSync(path.join(root, "apps/web/dist/assets")).filter((name) => name.endsWith(".css"));
  if (!styles.some((name) => readFileSync(path.join(root, "apps/web/dist/assets", name), "utf8").includes("-webkit-user-select:none")))
    throw new Error("The built CSS lost -webkit-user-select, which the desktop app needs");
  const edge = (await page.locator(".dock-resizer-left").boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x - 120, edge.y + 60, { steps: 12 });
  await page.mouse.up();
  if ((await page.evaluate("String(getSelection())")) !== "") throw new Error("Dragging the chat's edge selected text");
  await page.locator(".dock-resizer-left").dblclick();
  step("Chat: dragging its edge resizes it without selecting text; double-click puts the width back");

  // The button names the chat's model before its menu is opened, not the agent.
  await page.waitForSelector(".model-selector-name:has-text('Fake Small')");
  // The model picker, as OhMyGame's: a card first, every model under All models.
  await page.click("button[aria-label=Model]");
  await page.click(".model-picker-more");
  await page.waitForSelector(".model-picker-item:has-text('Fake Large')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "chat-models.png") });
  await page.click(".model-picker-item:has-text('Fake Large')");
  await page.waitForSelector(".model-selector-name:has-text('Fake Large')");
  // A blue square, as if picked from the + button.
  const square = path.join(work, "square.png");
  await writePicture(square, { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).map((_, index) => [79, 91, 213, 255][index % 4]!) });
  await page.setInputFiles(".composer input[type=file]", square);
  await page.waitForSelector(".composer-image img");
  await page.screenshot({ path: path.join(out, "chat-picture.png") });
  await page.fill(field, "which model");
  await page.press(field, "Enter");
  await page.waitForSelector("text=Model: fake-large");
  await page.waitForSelector(".user-message-images img");
  if (await page.locator(".composer-image").count()) throw new Error("The sent picture stayed in the composer");
  step("Chat: the model menu changes the chat's model; a picture goes with the message");

  // The / menu lists the agent's commands (the fake has /wave and /compact), narrows as the word is typed, and
  // writes the picked one into the box; the agent runs it when the message goes.
  await page.fill(field, "/");
  await page.waitForSelector("#chat-commands [role=option]:has-text('/wave')");
  await page.waitForSelector("#chat-commands [role=option]:has-text('/compact')");
  await page.screenshot({ path: path.join(out, "chat-commands.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(out, "chat-commands-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  const desk = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click("text=Chat >> visible=true");
  // The phone's chat is its own composer.
  await page.fill(`${field} >> visible=true`, "/");
  await page.waitForSelector("#chat-commands >> visible=true");
  await page.screenshot({ path: path.join(out, "chat-commands-phone.png") });
  await page.setViewportSize(desk);
  await page.fill(field, "/");
  await page.waitForSelector("#chat-commands");
  await page.press(field, "w");
  if ((await page.locator("#chat-commands [role=option]").count()) !== 1) throw new Error("/w didn't narrow the commands to /wave");
  await page.press(field, "Enter");
  if ((await page.inputValue(field)) !== "/wave ") throw new Error(`Picking /wave wrote ${JSON.stringify(await page.inputValue(field))}`);
  await page.waitForSelector("#chat-commands", { state: "detached" });
  await page.type(field, "at the crowd");
  await page.press(field, "Enter");
  await page.waitForSelector("text=You said: /wave at the crowd");
  // Escape closes it; with nothing matching, Enter sends what was written.
  await page.fill(field, "/");
  await page.waitForSelector("#chat-commands");
  await page.press(field, "Escape");
  await page.waitForSelector("#chat-commands", { state: "detached" });
  await page.fill(field, "/nothing");
  await page.waitForSelector("#chat-commands:has-text('No matching items')");
  await page.fill(field, "");
  step("Chat: / lists the agent's commands, narrows as typed, and the picked one runs with the message (light, dark, phone)");

  await page.fill(field, "use a tool, then ask");
  await page.press(field, "Enter");
  await page.waitForSelector(".approval-card");
  await page.waitForSelector(".approval-card:has-text('Fake agent wants to access files'):has-text('notes.txt')");
  await page.screenshot({ path: path.join(out, "chat-question.png") });
  await page.click(".approval-card button:has-text('Always allow')");
  await page.waitForSelector("text=Got always.");
  // As OhMyGame's: the turn's work folds under how long it took; a lone step stands on its own, several fold under what they did together.
  const turn = page.locator(".agent-turn").last();
  await turn.locator(".work-summary:has-text('Worked for')").click();
  await turn.locator(".timeline-event:has-text('Always allowed: notes.txt')").waitFor();
  await turn.locator(".tool-activity-details > summary:has-text('Checked OhMyGame')").click();
  await turn.locator(".tool-shell-command:has-text('omg status')").waitFor();
  await turn.locator("pre:has-text('engine running')").waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "chat-steps.png") });
  step("Chat: a question waits as a card above the composer and is answered there; a turn's work folds, its steps open for their output");

  // What a step made shows under the turn with its work folded; the step's details say the entry and what it returned.
  await page.fill(field, "run a tool, then draw a dot");
  await page.press(field, "Enter");
  const drew = page.locator(".agent-turn").last();
  await drew.locator(".tool-artifact-tile img[alt='dot.png']").waitFor();
  await page.waitForFunction(`[...document.querySelectorAll(".tool-artifact-tile img[alt='dot.png']")].at(-1)?.naturalWidth > 0`);
  await drew.locator(".work-summary:has-text('Worked for')").click();
  await drew.locator(".tool-group-summary").click();
  await drew.locator(".tool-activity-details > summary").last().click();
  await drew.locator(".tool-detail-label:has-text('ohmygame · gen_image')").waitFor();
  await drew.locator("pre:has-text('Made a picture: a dot')").waitFor();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `chat-made-${scheme}.png`) });
  }
  step("Chat: a picture a step made shows under its turn; the step's details name the entry and what it returned (dark, light)");

  {
    // The agent's questions with choices: one at a time, an own answer, several picks; Submit sends them all.
    await page.fill(field, "choose the look");
    await page.press(field, "Enter");
    const card = page.locator(".questionnaire-card:not(.approval-card)");
    await card.locator("strong:has-text('Which art style?')").waitFor();
    await card.locator(".questionnaire-navigation:has-text('1 of 2')").waitFor();
    const next = card.getByRole("button", { name: "Next question" }).last();
    if (await next.isEnabled()) throw new Error("Next goes on before the question is answered");
    await card.getByRole("button", { name: /Pixel art/ }).click();
    await card.getByRole("button", { name: "Answer manually" }).click();
    await card.getByRole("textbox", { name: "Answer manually" }).fill("Watercolour");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-questions-${scheme}.png`) });
    }
    await next.click();
    await card.locator("strong:has-text('Which levels first?')").waitFor();
    await card.locator(".questionnaire-hint:has-text('Select one or more')").waitFor();
    await card.getByRole("button", { name: "Forest" }).click();
    await card.getByRole("button", { name: "Sky" }).click();
    const wide = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-questions-phone.png") });
    await page.setViewportSize(wide);
    await card.getByRole("button", { name: "Submit answers" }).click();
    await page.waitForSelector("text=Style: Watercolour. Levels: Forest, Sky.");
    await card.waitFor({ state: "detached" });
    const turn = page.locator(".agent-turn").last();
    await turn.locator(".work-summary:has-text('Worked for')").click();
    await turn.locator(".questionnaire-outcome > summary:has-text('Questions answered')").click();
    await turn.locator(".questionnaire-answers dd:has-text('Forest, Sky')").waitFor();
    // Skipped, the agent hears so and the chat says they weren't answered.
    await page.fill(field, "choose again");
    await page.press(field, "Enter");
    await card.getByRole("button", { name: "Skip" }).click();
    await page.waitForSelector("text=Skipped.");
    await page.locator(".agent-turn").last().locator(".work-summary:has-text('Worked for')").click();
    await page.locator(".agent-turn").last().locator(".questionnaire-outcome > summary:has-text('Questions not answered')").waitFor();
  }
  step("Chat: the agent's questions with choices wait as a card, one at a time with an own answer and several picks; submitted or skipped, they fold into the turn (dark, light, phone)");

  {
    // Plan mode from the Mode button: data-mode becomes plan, the plan shown as its own card, carried out from its button.
    const mode = page.locator(".composer-mode-button");
    const planPill = page.locator('.composer-mode-button[data-mode="plan"]');
    await mode.click();
    await page.getByRole("menuitemradio", { name: /^Plan\b/ }).click();
    await planPill.waitFor();
    await page.fill(field, "a double jump");
    await page.press(field, "Enter");
    const plan = page.locator(".proposed-plan").last();
    await plan.locator("h3:has-text('Plan for: a double jump')").waitFor();
    await plan.getByRole("button", { name: "Carry out the plan" }).waitFor();
    if (!(await planPill.isVisible())) throw new Error("Plan mode went off after one message");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-plan-${scheme}.png`) });
    }
    const wide = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-plan-phone.png") });
    await page.setViewportSize(wide);
    await plan.getByRole("button", { name: "Carry out the plan" }).click();
    await page.waitForSelector("text=You said: Go ahead with the plan.");
    await planPill.waitFor({ state: "detached" });
    if (await plan.getByRole("button", { name: "Carry out the plan" }).count()) throw new Error("The plan carried out still offers to carry it out");
    // /plan turns it on, clicking Plan in the Mode pill turns it off.
    await page.fill(field, "/pla");
    await page.locator(".composer-context-menu [role=option]:has-text('Turn plan mode on')").click();
    await planPill.waitFor();
    await mode.click();
    await page.getByRole("menuitemradio", { name: /^Plan\b/ }).click();
    await planPill.waitFor({ state: "detached" });
  }
  step("Chat: plan mode from the Mode pill or /plan shows on the pill; the plan is a card of its own, and its button carries it out out of plan mode (dark, light, phone)");

  {
    // Auto from the Mode button: the agent's question is answered without a card; switching back to Accept edits asks again.
    // About draft.txt: this chat allowed notes.txt "always", which holds for the rest of it.
    const mode = page.locator(".composer-mode-button");
    const autoPill = page.locator('.composer-mode-button[data-mode="auto"]');
    await mode.click();
    await page.getByRole("menuitemradio", { name: /^Auto\b/ }).click();
    await autoPill.waitFor();
    await page.fill(field, "ask before writing draft.txt");
    await page.press(field, "Enter");
    await page.waitForSelector("text=Got yes.");
    if (await page.locator(".approval-card").count()) throw new Error("Auto still showed a question");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-auto-${scheme}.png`) });
    }
    const wide = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-auto-phone.png") });
    await page.setViewportSize(wide);
    await mode.click();
    await page.getByRole("menuitemradio", { name: /^Accept edits\b/ }).click();
    await autoPill.waitFor({ state: "detached" });
    await page.fill(field, "ask once more about draft.txt");
    await page.press(field, "Enter");
    await page.locator(".approval-card").getByRole("button", { name: "Allow", exact: true }).click();
    await page.waitForFunction('document.body.innerText.split("Got yes.").length > 2');
  }
  step("Chat: auto from the Mode pill answers questions without a card, and switching back to Accept edits asks again (dark, light, phone)");

  {
    // The model menu's thinking section, for a model with levels (Fake Large): the level shows by the model's name
    // and stays for later messages; Default goes back to the agent's own.
    await page.click("button[aria-label=Model]");
    await page.locator(".model-picker-thinking [aria-checked=true]:has-text('Medium')").waitFor();
    // Under them, the subscription's windows: the weekly one, at 85%, nears its limit.
    const usage = page.locator(".model-picker .agent-usage-inline");
    await usage.locator("small:has-text('42%')").waitFor();
    await usage.locator(".agent-usage-meter.is-warning[aria-valuenow='85']").waitFor();
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-effort-${scheme}.png`) });
    }
    await page.click(".model-picker-thinking button:has-text('High')");
    await page.waitForSelector(".model-selector-reasoning-value:has-text('High')");
    const wide = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-effort-phone.png") });
    await page.setViewportSize(wide);
    for (const message of ["what effort", "what effort now"]) {
      const replies = page.getByText("Effort: high");
      const before = await replies.count();
      await page.fill(field, message);
      await page.press(field, "Enter");
      await replies.nth(before).waitFor();
    }
    await page.click("button[aria-label=Model]");
    // The model's own level is its default: the agent goes on choosing it.
    await page.click(".model-picker-thinking button:has-text('Medium')");
    await page.waitForSelector(".model-selector-reasoning-value:has-text('Medium')");
    await page.fill(field, "what effort");
    await page.press(field, "Enter");
    await page.waitForSelector("text=Effort: its own");
  }
  step("Chat: the model menu sets how hard a model with levels thinks, and shows the subscription's windows; the level shows by the model's name and stays until Default (dark, light, phone)");

  {
    // Another agent's model: the chat moves to it with the next message, marked in the chat; the chat's own comes back.
    await page.click("button[aria-label=Model]");
    await page.click(".model-picker-more");
    await page.waitForSelector(".model-picker-item:has-text('Fake Smart')");
    const names = await page.locator(".model-picker-item").allTextContents();
    if (names.findIndex((name) => name.includes("Fake Small")) > names.findIndex((name) => name.includes("Fake Smart"))) throw new Error("The chat's own agent's models didn't come first");
    await page.screenshot({ path: path.join(out, "chat-models-agents.png") });
    await page.click(".model-picker-item:has-text('Fake Smart')");
    await page.waitForSelector(".model-selector-name:has-text('Fake Smart')");
    await page.fill(field, "which model");
    await page.press(field, "Enter");
    await page.waitForSelector("text=Model: fake-smart");
    await page.waitForSelector(".timeline-event:has-text('Now with OpenCode')");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-switched-${scheme}.png`) });
    }
    await page.click("button[aria-label=Model]");
    await page.click(".model-picker-more");
    await page.click(".model-picker-item:has-text('Fake Small')");
    await page.fill(field, "which model is this");
    await page.press(field, "Enter");
    await page.waitForSelector("text=Model: fake-small");
    await page.waitForSelector(".timeline-event:has-text('Now with Fake agent')");
  }
  step("Chat: the model menu lists other agents' models after the chat's own; one moves the chat to its agent with the next message, marked in the chat, and the chat's own brings it back (dark, light)");

  {
    // Any file goes with a message: a chip in the box, uploaded when it goes, then a chip in the message; the agent
    // is told where it is in the chat's folder.
    const brief = path.join(work, "level brief.md");
    writeFileSync(brief, "# Levels\n\nThree of them.");
    const sounds = path.join(work, "sounds.zip");
    writeFileSync(sounds, "PK\u0005\u0006".padEnd(22, "\0"));
    await page.setInputFiles(".composer input[type=file]", [brief, sounds]);
    await page.locator(".composer-attachment:has-text('level brief.md')").waitFor();
    await page.locator(".composer-attachment:has-text('sounds.zip')").waitFor();
    await page.fill(field, "use these");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-files-${scheme}.png`) });
    }
    await page.press(field, "Enter");
    await page.waitForSelector("text=/You said: use these .*files: \\.ohmygame\\/chats\\/[a-z0-9]+\\/files\\/level brief\\.md, \\.ohmygame\\/chats\\/[a-z0-9]+\\/files\\/sounds\\.zip/");
    await page.locator(".user-message-attachment:has-text('level brief.md')").waitFor();
    if (await page.locator(".composer-attachment").count()) throw new Error("The sent files stayed in the composer");
    const wide = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-files-phone.png") });
    await page.setViewportSize(wide);
  }
  step("Chat: any file goes with a message from +, shown as a chip in the box and then in the message; the agent gets its path (dark, light, phone)");

  await page.fill(field, "slow please");
  await page.press(field, "Enter");
  await page.waitForSelector("button[aria-label=Stop]", { timeout: 5000 });
  for (const text of ["queued one", "queued two"]) {
    await page.fill(field, text);
    await page.press(field, "Enter");
    await page.waitForSelector(`.message-queue-row:has-text('${text}')`);
  }
  if ((await page.inputValue(field)) !== "") throw new Error("The field kept the queued message");
  await page.screenshot({ path: path.join(out, "chat-queue.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.hover(".message-queue-row:has-text('queued one')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "chat-queue-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  const wide = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('text="Chat" >> visible=true');
  await page.waitForSelector(".message-queue-row:has-text('queued one') >> visible=true");
  await page.screenshot({ path: path.join(out, "chat-queue-phone.png") });
  await page.setViewportSize(wide);
  await page.hover(".message-queue-row:has-text('queued two')");
  await page.click(".message-queue-row:has-text('queued two') button[aria-label='Remove queued message']");
  await page.waitForSelector(".message-queue-row:has-text('queued two')", { state: "detached" });
  await page.hover(".message-queue-row:has-text('queued one')");
  await page.click(".message-queue-row:has-text('queued one') button:has-text('Stop & send')");
  await page.waitForSelector("text=You said: queued one");
  await page.waitForSelector(".message-queue", { state: "detached" });
  if (await page.locator(".user-message:has-text('queued two')").count()) throw new Error("A removed message was sent");
  step("Chat: messages sent while the agent works wait above the composer; one is removed, Send now stops the turn and sends the other");

  // Quiet before it does anything, the turn says the agent is thinking; quiet again after a reply, a line says it.
  await page.fill(field, "ponder");
  await page.press(field, "Enter");
  await page.waitForSelector(".work-summary-active .activity-shimmer[role=status]:has-text('Thinking')");
  await page.waitForSelector(".active-work-items :text('Let me think.')");
  await page.waitForSelector(".active-work-items .thinking-activity[role=status]:has-text('Thinking')");
  if (!(await page.locator(".work-summary-active:has-text('Working for')").count())) throw new Error("Once the agent wrote, the summary didn't say how long it has worked");
  await page.locator(".active-work-items .thinking-activity").scrollIntoViewIfNeeded();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `chat-thinking-${scheme}.png`) });
  }
  await page.click("button[aria-label=Stop]");
  await page.waitForSelector(".thinking-activity", { state: "detached" });
  // The latest answer keeps Copy and Branch in sight; earlier ones show them on hover.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  const opacities = (await page.evaluate(`[...document.querySelectorAll(".assistant-response button[aria-label='Copy response']")].map((button) => getComputedStyle(button).opacity)`)) as string[];
  if (opacities.length < 2 || opacities.at(-1) !== "1" || opacities.slice(0, -1).some((opacity) => opacity !== "0")) throw new Error(`Copy shows on the latest answer only: ${JSON.stringify(opacities)}`);
  step("Chat: while the agent is quiet, Thinking shimmers at the top of the turn, and under what it wrote once it goes quiet again; the latest answer keeps Copy and Branch in sight (dark, light)");

  await page.fill(field, "slow please");
  await page.press(field, "Enter");
  await page.click("button[aria-label=Stop]", { timeout: 5000 });
  await page.locator(".agent-turn").last().locator(".work-summary-stopped:has-text('Stopped after')").waitFor();
  await page.waitForSelector("button[aria-label=Send]");
  step("Chat: Stop ends a turn");

  {
    // A turn that ends on an error is a card: what happened, Retry, the agent's words behind Details.
    await page.fill(field, "crash");
    await page.press(field, "Enter");
    const failed = page.locator(".agent-error-card:has-text('The agent stopped on an error')").last();
    await failed.locator(".agent-error-preview:has-text('The fake agent crashed.')").waitFor();
    await failed.locator("button:has-text('Try again')").waitFor();
    await failed.locator("button:has-text('Details')").click();
    await failed.locator(".agent-error-rows dd:has-text('The fake agent crashed.')").waitFor();
    await page.screenshot({ path: path.join(out, "chat-error.png") });
    // At a usage limit it says when it resets and offers to go on then, as /later limit does.
    await page.fill(field, "exhausted");
    await page.press(field, "Enter");
    const limited = page.locator(".agent-error-card:has-text('Usage limit reached')").last();
    await limited.locator(".agent-error-text:has-text('It resets at')").waitFor();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-limit-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await limited.locator("button:has-text('Continue when it resets')").click();
    await limited.locator("button:has-text('Continues when it resets'):disabled").waitFor();
    const resumes = page.locator(".message-queue[aria-label='Scheduled messages'] .message-queue-row:has-text('Continue where you left off.')");
    await resumes.waitFor();
    await resumes.hover();
    await resumes.locator("button[aria-label='Remove scheduled message']").click();
    await resumes.waitFor({ state: "detached" });
    // Stopped before it did anything, the turn says just that.
    await page.fill(field, "ponder");
    await page.press(field, "Enter");
    await page.waitForSelector(".work-summary-active [role=status]:has-text('Thinking')");
    await page.click("button[aria-label=Stop]");
    await page.locator(".agent-turn").last().locator(".stopped-work-note:has-text('Stopped before work began')").waitFor();
  }
  step("Chat: a turn that ends on an error is a card with Try again and the agent's words behind Details; at a usage limit it offers to continue when it resets (dark, light); stopped before work it says so");

  const todo = path.join(work, "my-game-2", "notes", "todo.txt");
  const turnsBeforeWrite = await page.locator(".agent-turn").count();
  await page.fill(field, "write notes/todo.txt buy milk");
  await page.press(field, "Enter");
  await page.locator(".agent-turn").nth(turnsBeforeWrite).waitFor();
  const writeTurn = page.locator(".agent-turn").nth(turnsBeforeWrite);
  await writeTurn.locator(".turn-changes-toggle:has-text('1 file changed')").click();
  await writeTurn.locator(".turn-change-row:has-text('notes/todo.txt'):has(.turn-change-icon-added):has-text('+1')").waitFor();
  writeFileSync(todo, "buy bread");
  await writeTurn.locator(".turn-changes-undo:has-text('Undo')").click();
  await writeTurn.locator(".turn-changes-panel:has-text('This file was changed after the turn: notes/todo.txt')").waitFor();
  await page.screenshot({ path: path.join(out, "chat-undo-conflict.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-undo-conflict-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await writeTurn.locator(".turn-changes-panel button:has-text('Overwrite them')").click();
  await writeTurn.locator(".turn-changes-result:has-text('1 file was put back.')").waitFor();
  await writeTurn.locator(".turn-changes-toggle:has-text('Undone')").waitFor();
  if (existsSync(todo)) throw new Error("Undo left the file the turn added");
  await writeTurn.locator(".turn-changes-undo:has-text('Reapply')").click();
  await writeTurn.locator(".turn-changes-result:has-text('1 file reapplied.')").waitFor();
  if (readFileSync(todo, "utf8") !== "buy milk") throw new Error("Reapply didn't put the turn's file back");
  await page.screenshot({ path: path.join(out, "chat-undo.png") });
  step("Chat: a turn's file changes are listed under it; Undo asks before overwriting a later edit, Reapply puts them back");

  const turnsBeforeEdit = await page.locator(".agent-turn").count();
  await page.fill(field, "write notes/todo.txt buy oat milk\\nbuy eggs\\n");
  await page.press(field, "Enter");
  await page.locator(".agent-turn").nth(turnsBeforeEdit).waitFor();
  // The second turn's changes, once they're in.
  const editTurn = page.locator(".agent-turn").nth(turnsBeforeEdit);
  await editTurn.locator(".turn-changes-toggle").click();
  await editTurn.locator(".turn-change-row:has-text('notes/todo.txt')").last().click();
  await editTurn.locator(".turn-change-row .change-counts:has-text('+2−1')").waitFor();
  await editTurn.locator(".turn-change-line-removed:has-text('buy milk')").waitFor();
  await editTurn.locator(".turn-change-line-added:has-text('buy eggs')").waitFor();
  await page.screenshot({ path: path.join(out, "chat-diff.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-diff-dark.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('text="Chat" >> visible=true');
  if (!(await editTurn.locator(".turn-change-row:has-text('notes/todo.txt')").first().isVisible())) await editTurn.locator(".turn-changes-toggle").click();
  if (!(await editTurn.locator(".turn-change-line-added").first().isVisible())) await editTurn.locator(".turn-change-row:has-text('notes/todo.txt')").last().click();
  await editTurn.locator(".turn-change-line-added").first().waitFor({ state: "visible" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-diff-phone-dark.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  step("Chat: a changed file opens to what the turn did to it, line by line (light, dark, phone)");

  omg(["chat", "send", "from the terminal"], path.join(work, "my-game-2"));
  await page.waitForSelector("text=You said: from the terminal");
  step("Chat: a message sent with omg chat shows up live");

  // A page left open: two tabs of the project; the network drops, then the engine restarts. Each tab
  // catches up by itself, nothing shows twice, and what's typed in the box stays.
  const other = await browser.newPage({ locale: "en-US" });
  await other.context().addCookies(await page.context().cookies());
  const streams = new Map<Page, string[]>([[page, []], [other, []]]);
  for (const [tab, urls] of streams) tab.on("request", (request) => void (request.url().includes("/v1/events") && urls.push(request.url())));
  await other.goto(page.url());
  await other.waitForSelector("text=You said: from the terminal");
  // Its stream opens a second after the page loads.
  for (let waited = 0; !streams.get(other)!.length; waited += 50) {
    if (waited > 10_000) throw new Error("The second tab never opened its event stream");
    await other.waitForTimeout(50);
  }
  const once = async (text: string) => {
    for (const tab of [page, other]) {
      await tab.getByText(text).first().waitFor();
      if ((await tab.getByText(text).count()) !== 1) throw new Error(`${text} shows more than once`);
    }
  };
  // The network drops: the engine ends the streams (Playwright's offline mode leaves a local one open), and a message
  // goes before the tabs are back.
  omg(["test", "drop-events"]);
  omg(["chat", "send", "while offline"], path.join(work, "my-game-2"));
  await once("You said: while offline");
  for (const [tab, urls] of streams) if (!urls.some((url) => !url.endsWith("since=0"))) throw new Error(`${tab === page ? "The first" : "The second"} tab didn't come back from where it was`);
  await page.fill(field, "half written");
  omg(["stop"]);
  omg(["chat", "send", "after the restart"], path.join(work, "my-game-2"));
  await once("You said: after the restart");
  await once("You said: while offline");
  if ((await page.inputValue(field)) !== "half written") throw new Error("What was typed went when the engine restarted");
  if (await page.locator(".work-activity-active").count()) throw new Error("The chat still shows as working after the restart");
  await page.fill(field, "");
  await other.close();
  step("Chat: a page left open catches up by itself after the network comes back and after the engine restarts, in every tab, nothing twice, what's typed kept");

  // Scrolled up, Back to latest shows over the composer and goes back to the end.
  await page.locator(".agent-body").evaluate((body) => body.scrollTo({ top: 0 }));
  await page.waitForSelector(".agent-pane > .chat-latest:has-text('Back to latest')");
  await page.screenshot({ path: path.join(out, "chat-latest.png") });
  await page.click(".agent-pane > .chat-latest");
  await page.waitForFunction(`(() => { const body = document.querySelector(".agent-body"); return body.scrollHeight - body.scrollTop - body.clientHeight < 40 && !document.querySelector(".chat-latest"); })()`);
  step("Chat: scrolled up, Back to latest goes back to the end");

  await page.click("button[aria-label='New conversation']");
  await page.waitForSelector(".agent-pane .user-message", { state: "detached" });
  await page.fill(field, "a second chat");
  await page.press(field, "Enter");
  await page.waitForSelector("text=You said: a second chat");
  await page.click("button[aria-label='Conversation history']");
  await page.waitForSelector(".conversation-option:has-text('a little racing game')");
  await page.screenshot({ path: path.join(out, "chat-list.png") });
  await page.click(".conversation-option:has-text('a little racing game')");
  await page.waitForSelector("text=You said: from the terminal");
  step("Chat: New conversation starts another; the history switches between them");

  // Going back to a message: its turn's file change is put back, what came after folds into an earlier version.
  const edited = page.locator(".agent-turn .user-input:has(.user-message:has-text('buy oat milk'))");
  await edited.locator(".user-message").hover();
  await edited.locator("button[aria-label='Edit message']").click();
  const editor = page.locator(".user-message-editor");
  await editor.locator(".user-message-editor-note:has-text('Files changed after this message will be put back.')").waitFor();
  await page.screenshot({ path: path.join(out, "chat-edit.png") });
  await editor.locator("textarea[aria-label='Edit message']").fill("recall what you were told");
  await editor.locator("textarea[aria-label='Edit message']").press("Enter");
  await page.waitForSelector(".assistant-message:has-text('I remember:'):has-text('recall what you were told')");
  if (readFileSync(todo, "utf8") !== "buy milk") throw new Error("Going back didn't put the later turn's file back");
  await page.locator(".chat-earlier .work-summary:has-text('Rewound conversation')").click();
  await page.locator(".chat-earlier .user-message:has-text('from the terminal')").waitFor();
  await page.screenshot({ path: path.join(out, "chat-earlier.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-earlier-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  // Sent again as it was from Edit + Enter: a second rewound conversation entry.
  const recall = page.locator(".agent-turn .user-input:has(.user-message:text-is('recall what you were told'))").last();
  await recall.locator(".user-message").hover();
  await recall.locator("button[aria-label='Edit message']").click();
  await page.locator(".user-message-editor textarea[aria-label='Edit message']").press("Enter");
  await page.waitForFunction('document.querySelectorAll(".chat-earlier").length === 2');
  await page.waitForSelector("button[aria-label=Send]");
  // A branch: a new chat with the conversation so far, opened; the history lists it.
  await page.locator(".assistant-response").last().hover();
  await page.locator(".assistant-response").last().locator("button[aria-label='Branch in new chat']").click();
  await page.waitForFunction('!document.querySelector(".chat-earlier")');
  await page.fill(field, "recall in the branch");
  await page.press(field, "Enter");
  await page.waitForSelector(".assistant-message:has-text('I remember:'):has-text('recall in the branch')");
  await page.click("button[aria-label='Conversation history']");
  await page.waitForSelector(".conversation-option:has-text('(branch)')");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('text="Chat" >> visible=true');
  const phoneMessage = page.locator(".user-message:text-is('recall in the branch') >> visible=true");
  await phoneMessage.hover();
  await page.locator(".user-input:has(.user-message:text-is('recall in the branch')) button[aria-label='Edit message'] >> visible=true").click();
  await page.waitForSelector(".user-message-editor textarea >> visible=true");
  await page.screenshot({ path: path.join(out, "chat-edit-phone.png") });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  step("Chat: a message edited goes again from there, its later file changes put back and what came after folded; Send again from here does it as it was; Branch starts a new chat with the conversation (light, dark, phone)");

  // The history: a chat renamed there, archived, brought back from the archived ones, archived again and deleted for good.
  await page.click("button[aria-label='Conversation history']");
  const history = page.locator("#chat-history-popover");
  const secondRow = history.locator(".conversation-row:has-text('a second chat')");
  await secondRow.hover();
  await secondRow.locator("button[aria-label='Rename a second chat']").click();
  await history.locator("input[aria-label='Conversation title']").fill("Second try");
  await history.locator("input[aria-label='Conversation title']").press("Enter");
  const renamedRow = history.locator(".conversation-row:has-text('Second try')");
  await renamedRow.waitFor();
  await renamedRow.hover();
  await page.screenshot({ path: path.join(out, "chat-history.png") });
  await renamedRow.locator("button[aria-label='Archive Second try']").click();
  await renamedRow.waitFor({ state: "detached" });
  await history.locator("button:has-text('Archived conversations')").click();
  const archivedRow = history.locator(".conversation-row.is-archived:has-text('Second try')");
  await archivedRow.waitFor();
  await page.screenshot({ path: path.join(out, "chat-archived.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-archived-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await archivedRow.locator("button[aria-label='Restore Second try']").click();
  await archivedRow.waitFor({ state: "detached" });
  await history.locator("button[aria-label='Back to conversations']").click();
  await renamedRow.hover();
  await renamedRow.locator("button[aria-label='Archive Second try']").click();
  await renamedRow.waitFor({ state: "detached" });
  await history.locator("button:has-text('Archived conversations')").click();
  const deleteButton = archivedRow.locator("button[aria-label='Delete Second try for good']");
  await deleteButton.click();
  await deleteButton.locator("text=Delete for good").waitFor();
  await page.screenshot({ path: path.join(out, "chat-delete.png") });
  await deleteButton.click();
  await archivedRow.waitFor({ state: "detached" });
  await history.locator("text=No archived conversations").waitFor();
  if (omg(["chat", "list", "--archived"], path.join(work, "my-game-2")) !== "No archived chats.") throw new Error("Delete for good left the chat");
  await history.locator("button[aria-label='Back to conversations']").click();
  // What the agent is told: OhMyGame's instructions, the person's own (none yet), its Skills and MCP servers.
  await history.locator("button:has-text(\"This conversation's instructions\")").click();
  const told = page.locator(".ui-dialog:has-text(\"This conversation's instructions\")");
  await told.locator(".ui-code-block:has-text(\"OhMyGame's instructions\")").waitFor();
  await told.locator("text=No instructions of your own. Add them in Settings › Agents.").waitFor();
  await page.screenshot({ path: path.join(out, "chat-instructions.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "chat-instructions-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await told.locator("button:has-text('Close')").click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('text="Chat" >> visible=true');
  await page.click("button[aria-label='Conversation history'] >> visible=true");
  await page.locator("#chat-history-popover .conversation-row").first().waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "chat-history-phone.png") });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  step("Chat: the history renames a chat, archives it, brings it back from Archived conversations and deletes one for good after asking; This conversation's instructions shows what the agent is told (light, dark, phone)");

  {
    // Eight chats or more: the history has a search, by title. Made here from the terminal and gone again after.
    const project = path.join(work, "my-game-2");
    const titles = ["Level 1 layout", "Level 2 layout", "Level 3 layout", "Boss fight", "Title screen", "Sound pass", "Save slots", "Pause menu"];
    const made = titles.map((title) => {
      const id = JSON.parse(omg(["chat", "start", "--json"], project)).result.data.id as string;
      omg(["chat", "rename", title, "--chat", id], project);
      return id;
    });
    await page.reload();
    await page.click("button[aria-label='Conversation history']");
    const history = page.locator("#chat-history-popover");
    const search = history.locator("input[aria-label='Search conversations']");
    await search.fill("level");
    await history.locator(".conversation-row:has-text('Level 3 layout')").waitFor();
    const found = (await history.locator(".conversation-option-title").allTextContents()).sort().join(",");
    if (found !== "Level 1 layout,Level 2 layout,Level 3 layout") throw new Error(`Searching "level" found ${found}`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "chat-history-search.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "chat-history-search-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await search.fill("dragons");
    await history.locator("text=No matching conversations").waitFor();
    await page.keyboard.press("Escape");

    // A touch screen has no hover: every row shows its rename and archive buttons, tapped as they are.
    const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-US", isMobile: true, hasTouch: true });
    touch.on("pageerror", (error) => console.error(`page error: ${error.message}`));
    await touch.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
    await touch.waitForURL((url) => !url.pathname.startsWith("/login"));
    for (const scheme of ["light", "dark"] as const) {
      await touch.emulateMedia({ colorScheme: scheme });
      await touch.goto(new URL(new URL(page.url()).pathname, touch.url()).href);
      if (!(await touch.evaluate('matchMedia("(hover: none)").matches'))) throw new Error("The touch page has hover");
      await touch.locator('text="Chat" >> visible=true').tap();
      await touch.locator("button[aria-label='Conversation history'] >> visible=true").tap();
      await touch.locator("#chat-history-popover .conversation-row:has-text('Pause menu')").waitFor();
      const shown = (await touch.evaluate('[...document.querySelectorAll("#chat-history-popover .conversation-row-actions")].map((actions) => getComputedStyle(actions).opacity)')) as string[];
      if (shown.some((opacity) => opacity !== "1")) throw new Error(`On touch, a row's buttons are hidden: ${shown.join(",")}`);
      await touch.waitForTimeout(300);
      await touch.screenshot({ path: path.join(out, `chat-history-touch${scheme === "dark" ? "-dark" : ""}.png`) });
    }
    const onTouch = touch.locator("#chat-history-popover");
    await onTouch.locator("button[aria-label='Rename Pause menu']").tap();
    await onTouch.locator("input[aria-label='Conversation title']").fill("Pause and options");
    await onTouch.locator("button[aria-label='Save']").tap();
    const renamed = onTouch.locator(".conversation-row:has-text('Pause and options')");
    await renamed.waitFor();
    await renamed.locator("button[aria-label='Archive Pause and options']").tap();
    await renamed.waitFor({ state: "detached" });
    if (!omg(["chat", "list", "--archived"], project).includes("Pause and options")) throw new Error("Archiving by touch didn't archive the chat");
    await touch.close();
    for (const id of made) {
      if (!omg(["chat", "list", "--archived"], project).includes(id)) omg(["chat", "archive", "--chat", id], project);
      omg(["chat", "delete", "--chat", id, "--yes"], project);
    }
    await page.reload();
    step("Chat: eight chats or more have a search in the history; on a touch screen every row shows rename and archive, which work by tap (light, dark, phone)");
  }

  // The file history: every turn kept; an old one (made 40 days old here) cleared after seeing what it takes.
  const checkpoints = path.join(work, "my-game-2", ".ohmygame", "checkpoints");
  const turnFiles = readdirSync(checkpoints).filter((name) => name.endsWith(".json")).sort();
  const oldest = path.join(checkpoints, turnFiles[0]!);
  writeFileSync(oldest, JSON.stringify({ ...JSON.parse(readFileSync(oldest, "utf8")), createdAt: new Date(Date.now() - 40 * 86_400_000).toISOString() }));
  const keptText = (count: number) => (count ? `${count} turn${count === 1 ? "" : "s"} kept` : "No turns kept yet.");
  await page.click("button.project-name");
  await page.click("[role=menuitem]:has-text('File history')");
  const historyDialog = page.locator(".ui-dialog:has-text('File history')");
  await historyDialog.locator(`.file-history-kept:has-text('${keptText(turnFiles.length)}')`).waitFor();
  await historyDialog.locator(".project-file-history-stat:has-text('turn loses Undo') strong:text-is('1')").waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "file-history.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "file-history-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await historyDialog.locator("[role=radio]:has-text('Custom')").click();
  await historyDialog.locator("input[type=date]").waitFor();
  await historyDialog.locator("[role=radio]:has-text('30 days')").click();
  await historyDialog.locator("button:has-text('Clear ')").click();
  await historyDialog.locator(`.file-history-kept:has-text('${keptText(turnFiles.length - 1)}')`).waitFor();
  await historyDialog.locator("button:has-text('Nothing to clear')").waitFor();
  if (existsSync(oldest)) throw new Error("Clearing kept the old turn");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "file-history-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await historyDialog.locator("button:has-text('Close')").first().click();
  step("File history: the project menu shows the turns kept and their size; clearing the history older than 30 days says what it takes and leaves the rest (light, dark, phone)");

  // /later sets a message to go later, listed above the box; Edit puts the command back, Remove takes it out.
  await page.fill(field, "/later");
  await page.waitForSelector("#chat-commands [role=option]:has-text('/later')");
  await page.press(field, "Enter");
  if ((await page.inputValue(field)) !== "/later ") throw new Error("Picking /later didn't put the command in the box");
  await page.fill(field, "/later soon check the build");
  await page.press(field, "Enter");
  await page.waitForSelector(".composer-notice:has-text('Add a time after /later')");
  await page.fill(field, "/later 2h check the build");
  await page.press(field, "Enter");
  const scheduled = page.locator(".message-queue[aria-label='Scheduled messages'] .message-queue-row:has-text('check the build')");
  await scheduled.waitFor();
  if ((await page.inputValue(field)) !== "") throw new Error("The box kept the scheduled message");
  await page.screenshot({ path: path.join(out, "chat-later.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await scheduled.hover();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "chat-later-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('text="Chat" >> visible=true');
  await page.waitForSelector(".message-queue-row:has-text('check the build') >> visible=true");
  await page.screenshot({ path: path.join(out, "chat-later-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await scheduled.hover();
  await scheduled.locator("button[aria-label='Edit scheduled message']").click();
  await scheduled.waitFor({ state: "detached" });
  if (!/^\/later 1[12]\dm check the build$/.test(await page.inputValue(field))) throw new Error(`Edit put back ${await page.inputValue(field)}`);
  await page.press(field, "Enter");
  await scheduled.waitFor();
  await scheduled.hover();
  await scheduled.locator("button[aria-label='Remove scheduled message']").click();
  await scheduled.waitFor({ state: "detached" });
  if (omg(["chat", "show"], path.join(work, "my-game-2")).includes("Later [")) throw new Error("A removed scheduled message is still set");
  step("Chat: /later sets a message to go later, listed above the box (light, dark, phone); a time it can't read is said; Edit puts the command back, Remove takes it out");

  // The canvas: Next writes it and runs its nodes (Codex Image through test/fixtures/fake-codex.ts).
  const second = path.join(work, "my-game-2");
  const boardOf = () => JSON.parse(omg(["canvas", "board", "--json"], second)).result.data as { board?: { nodes: { id: string; type: string; title?: string; position: { x: number; y: number }; data: Record<string, unknown> }[]; edges: unknown[] } };
  const until = async (done: () => boolean, message: string) => {
    for (let tries = 0; tries < 50 && !done(); tries++) await page.waitForTimeout(100);
    if (!done()) throw new Error(message);
  };
  await page.click("[role=tab]:has-text('Canvas')");
  await page.waitForSelector("text=No canvas yet.");
  await page.click(".canvas-toolbar button[aria-label=Add]");
  await page.click("[role=menuitem]:has-text('Image')");
  const image = page.locator(".react-flow__node").filter({ hasText: "New image" });
  await image.waitFor();
  step("Canvas: empty at first; Add → Image adds a node through canvas edit");

  await image.click();
  await page.fill("textarea[aria-label='Describe what to make']", "a red slime, slow1500");
  await page.click("button[aria-label=Run]");
  await image.locator("text=Generating").waitFor();
  await image.locator("img").waitFor({ timeout: 10_000 });
  if (boardOf().board?.nodes[0]?.data.prompt !== "a red slime, slow1500") throw new Error("The prompt wasn't saved to the node");
  step("Canvas: a selected node's prompt is saved and runs; it shows generating, then its picture");

  // A long prompt is written in a dialog: the same form, made big; closing it saves.
  await image.locator("button[aria-label='Expand prompt editor']").click();
  const bigPrompt = page.locator("[role=dialog] textarea[aria-label='Describe what to make']");
  if ((await bigPrompt.inputValue()) !== "a red slime, slow1500") throw new Error("The prompt editor didn't show the prompt");
  await bigPrompt.fill("a red slime, slow1500, in a hat");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-prompt-editor.png") });
  await page.keyboard.press("Escape");
  await until(() => boardOf().board?.nodes[0]?.data.prompt === "a red slime, slow1500, in a hat", "Closing the prompt editor didn't save the prompt");
  step("Canvas: the prompt editor shows the node's prompt big and saves it on closing");

  await image.locator("button[aria-label=Settings]").click();
  await page.click(".canvas-settings button:has-text('3:2')");
  await until(() => (boardOf().board!.nodes[0]!.data.params as { aspectRatio: string }).aspectRatio === "3:2", "The shape wasn't saved");
  await image.locator("button[aria-label=Settings]:has-text('3:2')").waitFor();
  await page.screenshot({ path: path.join(out, "canvas-settings.png") });
  await page.keyboard.press("Escape");
  step("Canvas: a node's settings are the ones its model takes; the shape picked shows on the chip");

  const firstVersion = boardOf().board!.nodes[0]!.data.assetId;
  await page.fill("textarea[aria-label='Describe what to make']", "a blue slime, slow1500");
  await page.click("button[aria-label=Run]");
  await image.locator("text=Generating").waitFor();
  await image.locator(".canvas-node-versions small:has-text('2/2')").waitFor({ timeout: 20_000 });
  const secondVersion = boardOf().board!.nodes[0]!.data.assetId;
  await image.locator("button[aria-label='Previous version']").click();
  await image.locator(".canvas-node-versions small:has-text('1/2')").waitFor();
  if (boardOf().board!.nodes[0]!.data.assetId !== firstVersion) throw new Error("The node didn't go back to its first version");
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  // Pan drags the board, Select its nodes, as OhMyGame's toolbar.
  await page.click(".canvas-toolbar button[aria-label=Pan]");
  await page.locator(".canvas-flow-pan").waitFor();
  await page.click(".canvas-toolbar button[aria-label=Select]");
  await page.locator(".canvas-flow-pointer").waitFor();
  await page.keyboard.press("ControlOrMeta+z");
  await image.locator(".canvas-node-versions small:has-text('2/2')").waitFor();
  if (boardOf().board!.nodes[0]!.data.assetId !== secondVersion) throw new Error("Undo didn't bring the second version back");
  step("Canvas: a second run, with Codex Image in Next, is a second version; the arrows switch them and undo switches back");

  const before = boardOf().board!.nodes[0]!.position;
  const box = (await image.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 12);
  await page.mouse.down();
  await page.mouse.move(box.x + 260, box.y + 132, { steps: 10 });
  await page.mouse.up();
  for (let tries = 0; tries < 50 && boardOf().board!.nodes[0]!.position.x === before.x; tries++) await page.waitForTimeout(100);
  const after = boardOf().board!.nodes[0]!.position;
  if (after.x <= before.x || after.y <= before.y) throw new Error(`The node moved from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
  step("Canvas: dragging a node moves it in the board file");

  omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "text", position: { x: after.x - 320, y: after.y }, data: { text: "Slimes bounce twice" } }] })], second);
  // A text node's words are in its textarea, which text matching doesn't see.
  const note = page.locator(".react-flow__node-text");
  await note.waitFor();
  if ((await note.locator("textarea").inputValue()) !== "Slimes bounce twice") throw new Error("The note's text isn't shown");
  step("Canvas: a node an agent adds with omg canvas edit shows up live");

  // Written in place once selected; leaving saves it, and Undo takes it back.
  const noteText = () => boardOf().board!.nodes.find((node) => node.data.text !== undefined)!.data.text;
  await note.locator(".canvas-node-label").click();
  await note.locator("textarea:not([readonly])").fill("Slimes bounce three times");
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  for (let tries = 0; tries < 50 && noteText() !== "Slimes bounce three times"; tries++) await page.waitForTimeout(100);
  if (noteText() !== "Slimes bounce three times") throw new Error("The note's new text wasn't saved");
  await page.keyboard.press("ControlOrMeta+z");
  for (let tries = 0; tries < 50 && noteText() !== "Slimes bounce twice"; tries++) await page.waitForTimeout(100);
  if (noteText() !== "Slimes bounce twice") throw new Error("Undo didn't bring the note's text back");
  for (let tries = 0; tries < 50 && (await note.locator("textarea").inputValue()) !== "Slimes bounce twice"; tries++) await page.waitForTimeout(100);
  if ((await note.locator("textarea").inputValue()) !== "Slimes bounce twice") throw new Error("The note still shows the undone text");
  step("Canvas: a text node is written in place, saved on leaving it, and Undo takes it back");

  // Right-click, as OhMyGame's: on a node, what can be done with it, where Duplicate puts a copy beside it, which the
  // desktop shell's Edit › Undo (`omg-edit`) takes off and Redo puts back; on the board, what Add does, Undo and Redo.
  const nodeCount = () => boardOf().board!.nodes.length;
  const counted = nodeCount();
  await note.click({ button: "right", position: { x: 20, y: 10 } });
  await page.locator("[role=menuitem]:has-text('Delete')").waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-node-menu.png") });
  await page.click("[role=menuitem]:has-text('Duplicate')");
  for (let tries = 0; tries < 50 && nodeCount() !== counted + 1; tries++) await page.waitForTimeout(100);
  if (nodeCount() !== counted + 1) throw new Error("Duplicate didn't put a copy on the board");
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await page.evaluate(`dispatchEvent(new CustomEvent("omg-edit", { cancelable: true, detail: "undo" }))`);
  for (let tries = 0; tries < 50 && nodeCount() !== counted; tries++) await page.waitForTimeout(100);
  if (nodeCount() !== counted) throw new Error("Edit › Undo didn't take the copy off");
  await page.keyboard.press("ControlOrMeta+Shift+Z");
  for (let tries = 0; tries < 50 && nodeCount() !== counted + 1; tries++) await page.waitForTimeout(100);
  if (nodeCount() !== counted + 1) throw new Error("Redo didn't put the copy back");
  await page.locator(".react-flow__pane").click({ button: "right", position: { x: 400, y: 20 } });
  await page.locator("[role=menuitem]:has-text('Upload')").waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-board-menu.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-board-menu-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.click("[role=menuitem]:has-text('Undo')");
  for (let tries = 0; tries < 50 && nodeCount() !== counted; tries++) await page.waitForTimeout(100);
  if (nodeCount() !== counted) throw new Error("The board menu's Undo didn't take the copy off");
  await page.waitForFunction(`document.querySelectorAll(".react-flow__node-text").length === 1`);
  step("Canvas: right-click on a node offers Duplicate, which Edit › Undo takes back and ⇧⌘Z redoes; on the board, Add's nodes, Upload, Undo and Redo (light, dark)");

  // ⌘C then at once ⌘V; Copy, then Paste where the board was right-clicked; Undo takes the copies off.
  await note.locator(".canvas-node-label").click();
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ControlOrMeta+v");
  await until(() => nodeCount() === counted + 1, "⌘V right after ⌘C didn't paste");
  await note.click({ button: "right", position: { x: 20, y: 10 } });
  await page.click("[role=menuitem]:has-text('Copy')");
  await page.locator(".react-flow__pane").click({ button: "right", position: { x: 400, y: 20 } });
  await page.click("[role=menuitem]:has-text('Paste')");
  await until(() => nodeCount() === counted + 2, "Paste didn't put the copy on the board");
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await until(() => nodeCount() === counted, "Undo didn't take the pasted copies off");
  await page.waitForFunction(`document.querySelectorAll(".react-flow__node-text").length === 1`);
  // Two nodes chosen together are grouped; Ungroup takes the group away and leaves them.
  await note.locator(".canvas-node-label").click();
  await image.locator(".canvas-node-label").click({ modifiers: ["Shift"] });
  await image.locator(".canvas-node-label").click({ button: "right" });
  await page.click("[role=menuitem]:has-text('Group')");
  await until(() => boardOf().board!.nodes.some((node) => node.type === "group"), "Group didn't make a group");
  await page.locator(".react-flow__node-group").waitFor();
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await page.screenshot({ path: path.join(out, "canvas-group.png") });
  await page.locator(".react-flow__node-group").click({ button: "right", position: { x: 8, y: 8 } });
  await page.click("[role=menuitem]:has-text('Ungroup')");
  await until(() => !boardOf().board!.nodes.some((node) => node.type === "group") && nodeCount() === counted, "Ungroup didn't take the group away and leave its nodes");
  step("Canvas: Copy and Paste (and ⌘V) put copies on the board; two nodes chosen together are grouped, and Ungroup leaves them");

  // Sized by its corner: letting go saves the size, and Undo puts the old one back.
  const noteNode = () => boardOf().board!.nodes.find((node) => node.data.text !== undefined)! as { width?: number; height?: number };
  await note.locator(".canvas-node-label").click();
  const corner = (await note.locator(".react-flow__resize-control.handle.bottom.right").boundingBox())!;
  await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
  await page.mouse.down();
  await page.mouse.move(corner.x + 120, corner.y + 80, { steps: 8 });
  await page.mouse.up();
  for (let tries = 0; tries < 50 && !noteNode().width; tries++) await page.waitForTimeout(100);
  const grown = noteNode();
  if (!grown.width || grown.width < 300 || !grown.height || grown.height < 180) throw new Error(`The note's new size wasn't saved: ${JSON.stringify(grown)}`);
  await page.screenshot({ path: path.join(out, "canvas-resize-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-resize-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  for (let tries = 0; tries < 50 && noteNode().width; tries++) await page.waitForTimeout(100);
  if (noteNode().width) throw new Error("Undo didn't take the note's size back");
  step("Canvas: a selected node is sized by its corner, saved on letting go, and Undo takes it back");

  omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "document", title: "Design", markdown: "# Slime Hop\n\n- Jump on slimes\n- **Three** lives", position: { x: after.x + 320, y: after.y - 60 } }] })], second);
  const design = page.locator(".react-flow__node-document");
  await design.locator("h3:has-text('Slime Hop')").waitFor();
  await design.locator("strong:has-text('Three')").waitFor();
  await page.click(".canvas-toolbar button[aria-label=Zoom]");
  await page.click("[role=menuitem]:has-text('Fit')");
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, "canvas-document-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-document-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  step("Canvas: a document node shows its Markdown");

  // Written in place: the Pencil opens its Markdown, leaving saves the file, an agent's change waits while it is
  // being written, Undo takes it back, and the title is renamed in its label.
  const designId = () => boardOf().board!.nodes.find((node) => node.data.documentId !== undefined)!.data.documentId as string;
  const designFile = () => path.join(second, ".ohmygame/canvas/documents", `${designId()}.md`);
  const designText = () => readFileSync(designFile(), "utf8");
  await design.locator(".canvas-node-label").click();
  await design.locator("button[aria-label='Edit Markdown']").click();
  const markdown = design.locator("textarea.canvas-document-editor");
  await markdown.fill("# Slime Hop\n\n- Jump on slimes\n- **Five** lives");
  writeFileSync(designFile(), "# Slime Hop\n\nAn agent's version");
  await page.waitForTimeout(800);
  if ((await markdown.inputValue()) !== "# Slime Hop\n\n- Jump on slimes\n- **Five** lives") throw new Error("An agent's change interrupted the document being written");
  await page.screenshot({ path: path.join(out, "canvas-document-edit-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-document-edit-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await until(() => designText().includes("**Five** lives"), "The document's Markdown wasn't saved");
  await design.locator("strong:has-text('Five')").waitFor();
  await page.keyboard.press("ControlOrMeta+z");
  await until(() => designText() === "# Slime Hop\n\nAn agent's version", "Undo didn't bring the document back");
  await design.locator("p:has-text(\"An agent's version\")").waitFor();
  await design.locator(".canvas-node-label").click();
  await design.locator("input[aria-label='Document title']").fill("Slime Hop design");
  await page.keyboard.press("Enter");
  const designTitle = () => JSON.parse(readFileSync(path.join(second, ".ohmygame/canvas/index.json"), "utf8")).documents[0].title as string;
  await until(() => designTitle() === "Slime Hop design", "The document's title wasn't saved");
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await design.locator(".canvas-node-label span:has-text('Slime Hop design')").waitFor();
  step("Canvas: a document is written and renamed in place, saved on leaving, waits for the writer, and Undo takes it back");

  // A table an agent made: a cell written in place (Enter saves and goes down), a row added, a column removed, Undo.
  omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "table", title: "Enemies", columns: ["Name", { title: "HP", type: "number" }], rows: [["Slime", 3], ["Bat", 2]], position: { x: after.x + 320, y: after.y + 380 } }] })], second);
  const tableNode = page.locator(".react-flow__node-table");
  await tableNode.locator("td:has-text('Slime')").waitFor();
  const tableId = () => boardOf().board!.nodes.find((node) => node.data.tableId !== undefined)!.data.tableId as string;
  const tableFile = () => JSON.parse(readFileSync(path.join(second, ".ohmygame/canvas/tables", `${tableId()}.json`), "utf8")) as { columns: { id: string; title: string }[]; rows: { cells: Record<string, unknown> }[] };
  const cells = () => {
    const table = tableFile();
    return table.rows.map((row) => table.columns.map((column) => row.cells[column.id] ?? ""));
  };
  await page.click(".canvas-toolbar button[aria-label=Zoom]");
  await page.click("[role=menuitem]:has-text('Fit')");
  await page.waitForTimeout(400);
  await tableNode.locator(".canvas-node-label").click();
  await tableNode.locator("td:has-text('3')").click();
  await tableNode.locator("td input").fill("5");
  await page.keyboard.press("Enter");
  await until(() => JSON.stringify(cells()) === JSON.stringify([["Slime", 5], ["Bat", 2]]), "The cell wasn't saved as a number");
  // Enter went on to the cell below.
  if ((await tableNode.locator("td input").inputValue()) !== "2") throw new Error("Enter didn't move to the cell below");
  await page.keyboard.press("Escape");
  await tableNode.locator("button:has-text('Row')").click();
  await until(() => cells().length === 3, "The new row wasn't saved");
  await tableNode.locator("td:has-text('Bat')").click();
  await tableNode.locator("button:has-text('Remove column')").click();
  await until(() => JSON.stringify(cells()) === JSON.stringify([[5], [2], [""]]), "The column wasn't removed");
  // Cells copied from a spreadsheet fill from the chosen one, adding the column they need.
  await tableNode.locator("td:has-text('2')").click();
  await page.evaluate(`(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "7\\t\\"big\\nslow\\"\\n8\\tsmall\\n");
    document.querySelector(".react-flow__node-table td input").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  })()`);
  await until(() => JSON.stringify(cells()) === JSON.stringify([[5, ""], [7, "big\nslow"], [8, "small"]]), "The pasted cells weren't saved");
  const exported = page.waitForEvent("download");
  await tableNode.locator("button:has-text('Export CSV')").click();
  const csv = readFileSync((await (await exported).path())!, "utf8");
  if (!csv.includes('7,"big\nslow"\r\n8,small')) throw new Error(`Export CSV gave ${JSON.stringify(csv)}`);
  await page.screenshot({ path: path.join(out, "canvas-table-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-table-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await until(() => JSON.stringify(cells()) === JSON.stringify([["Slime", 5], ["Bat", 2], ["", ""]]), "Undo didn't bring the column back");
  await tableNode.locator("td:has-text('Slime')").waitFor();
  // Off the board again, for the steps that count nodes.
  omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "remove", id: boardOf().board!.nodes.find((node) => node.data.tableId !== undefined)!.id }] })], second);
  await tableNode.waitFor({ state: "detached" });
  step("Canvas: a table's cells are written in place; rows and columns are added and removed, cells pasted from a spreadsheet fill in, it exports as CSV, and Undo takes it back");

  const from = (await note.locator(".react-flow__handle.source").boundingBox())!;
  const to = (await image.locator(".react-flow__handle.target").boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.locator(".react-flow__edge").first().waitFor();
  // A line is what a node reads: the image's prompt now comes from the note.
  const reads = () => boardOf().board!.nodes.find((node) => node.data.assetId)!.data.promptSource as { nodeId: string } | undefined;
  for (let tries = 0; tries < 50 && !reads(); tries++) await page.waitForTimeout(100);
  if (!reads()) throw new Error("The line wasn't saved");
  await page.screenshot({ path: path.join(out, "canvas.png") });
  step("Canvas: connecting the note to the image saves the line");

  await note.locator(".canvas-node-label").click();
  await page.keyboard.press("Backspace");
  await note.waitFor({ state: "detached" });
  for (let tries = 0; tries < 50 && boardOf().board!.nodes.length !== 2; tries++) await page.waitForTimeout(100);
  const left = boardOf().board!;
  if (left.nodes.length !== 2 || reads()) throw new Error(`After removing, the board has ${left.nodes.length} nodes and the image still reads the note`);
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  await note.waitFor();
  for (let tries = 0; tries < 50 && !reads(); tries++) await page.waitForTimeout(100);
  if (boardOf().board!.nodes.length !== 3 || !reads()) throw new Error("Undo didn't bring the note and its line back");
  step("Canvas: removing a node removes it and its line from the file; Undo puts both back");

  // As OhMyGame's: a port's + offers the nodes that can read the image, added beside it and connected; a double-click on
  // the empty board offers every kind of node there.
  const imageId = boardOf().board!.nodes.find((node) => node.data.assetId)!.id;
  const imageNode = page.locator(`.react-flow__node[data-id="${imageId}"]`);
  await imageNode.hover();
  await imageNode.locator(".canvas-port.source").click();
  const portMenu = page.locator(".ui-popover-menu:has-text('Use this node to create')");
  await portMenu.waitFor();
  const offered = (await portMenu.locator("[role=menuitem]").allInnerTexts()).join(", ");
  if (offered !== "Text, Document, Image, Video, 3D model") throw new Error(`The image's port offers ${offered}`);
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `canvas-port-${scheme}.png`) });
  }
  await portMenu.locator("[role=menuitem]:has-text('Video')").click();
  const video = () => boardOf().board!.nodes.find((node) => node.id.startsWith("video-"));
  for (let tries = 0; tries < 50 && !video(); tries++) await page.waitForTimeout(100);
  const references = video()?.data.references as { nodeId: string }[] | undefined;
  if (references?.[0]?.nodeId !== imageId) throw new Error("The video from the port doesn't read the image");
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  for (let tries = 0; tries < 50 && video(); tries++) await page.waitForTimeout(100);
  const board = (await page.locator(".react-flow__pane").boundingBox())!;
  await page.mouse.dblclick(board.x + board.width - 200, board.y + board.height - 220);
  const addMenu = page.locator(".ui-popover-menu:has-text('Add node')");
  if ((await addMenu.locator("[role=menuitem]").allInnerTexts()).join(", ") !== "Text, Document, Table, Image, Video, Audio, 3D model") throw new Error("Double-click doesn't offer every kind of node");
  await page.screenshot({ path: path.join(out, "canvas-add-node.png") });
  await addMenu.locator("[role=menuitem]:has-text('Audio')").click();
  const audio = () => boardOf().board!.nodes.find((node) => node.id.startsWith("audio-"));
  for (let tries = 0; tries < 50 && !audio(); tries++) await page.waitForTimeout(100);
  if (!audio()) throw new Error("The double-click menu added no audio node");
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  for (let tries = 0; tries < 50 && audio(); tries++) await page.waitForTimeout(100);
  if (boardOf().board!.nodes.length !== 3) throw new Error("Undo didn't take the added nodes off");
  step("Canvas: a port's + adds a node connected to it, a double-click on the board adds any kind of node there, and Undo takes them off (dark, light)");

  // Run selected: a second image reads the first; picked together, the first runs, then the second with its picture.
  const slime = boardOf().board!.nodes.find((node) => node.data.assetId)!;
  omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "image", id: "squashed", title: "Squashed", position: { x: slime.position.x + 320, y: slime.position.y }, data: { prompt: "the slime, squashed", model: { provider: "codex-cli", id: "codex-image" } } }, { op: "connect", from: slime.id, to: "squashed" }] })], second);
  const squashed = page.locator(".react-flow__node").filter({ hasText: "Squashed" });
  await squashed.waitFor();
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await image.locator(".canvas-media-node-label").click();
  await squashed.locator(".canvas-media-node-label").click({ modifiers: ["ControlOrMeta"] });
  await page.locator(".canvas-batch-button:has-text('Run 2')").waitFor();
  await page.screenshot({ path: path.join(out, "canvas-batch.png") });
  await page.click(".canvas-batch-button");
  await page.locator("[role=dialog]:has-text('Run 2 nodes?')").waitFor();
  await page.click("[role=dialog] button:has-text('Run')");
  await squashed.locator("img").waitFor({ timeout: 20_000 });
  // From a node on: it and what reads it.
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await image.locator(".canvas-media-node-label").click({ button: "right" });
  await page.click("[role=menuitem]:has-text('Run from here')");
  await page.locator("[role=dialog]:has-text('Run 2 nodes?')").waitFor();
  await page.click("[role=dialog] button:has-text('Cancel')");
  // A third version (the fake Codex draws the same picture again, so it shows as the second's file).
  await image.locator(".canvas-node-versions small:has-text('/3')").waitFor({ timeout: 20_000 });
  await page.getByRole("tab", { name: "Game", exact: true }).click();
  step("Canvas: Run selected asks once for both, then runs the image and the one reading it; Run from here offers the same two");

  // Files onto the canvas: a Markdown file dropped where the pointer is, a picture picked from Add → Upload.
  await page.click("[role=tab]:has-text('Canvas')");
  const nodesBefore = boardOf().board!.nodes.length;
  const pane = await page.locator(".react-flow__pane").boundingBox();
  // A string: these scripts have no DOM types.
  const drop = await page.evaluateHandle(`(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["# Level one\\nThree slimes."], "level-one.md", { type: "text/markdown" }));
    return transfer;
  })()`);
  const at = { clientX: pane!.x + 120, clientY: pane!.y + 120 };
  await page.dispatchEvent(".canvas-surface", "dragover", { dataTransfer: drop, ...at });
  await page.locator(".canvas-file-drop-overlay:has-text('Drop files')").waitFor();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "canvas-drop-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.dispatchEvent(".canvas-surface", "drop", { dataTransfer: drop, ...at });
  await page.locator(".react-flow__node:has-text('Three slimes.')").waitFor();
  await page.click(".canvas-toolbar button[aria-label=Add]");
  const chooser = page.waitForEvent("filechooser");
  await page.click("[role=menuitem]:has-text('Upload')");
  await writePicture(path.join(work, "crate.png"), { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4).fill(200) });
  await (await chooser).setFiles(path.join(work, "crate.png"));
  await page.locator(".react-flow__node:has-text('crate')").waitFor();
  if (boardOf().board!.nodes.length !== nodesBefore + 2) throw new Error("The files didn't become two nodes");
  if (!existsSync(path.join(work, "my-game-2/.ohmygame/media/imported/crate.png"))) throw new Error("The picture wasn't copied into the project");
  await page.screenshot({ path: path.join(out, "canvas-import.png") });
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  await page.locator(".react-flow__node:has-text('crate')").waitFor({ state: "detached" });
  await page.getByRole("tab", { name: "Game", exact: true }).click();
  step("Canvas: a dropped Markdown file becomes a document where it was dropped, Upload adds a picture, and Undo takes it off");

  // Any other file is a file node: its name, kind, size and a way to it in the file browser.
  await page.click("[role=tab]:has-text('Canvas')");
  await page.click(".canvas-toolbar button[aria-label=Add]");
  const pdfChooser = page.waitForEvent("filechooser");
  await page.click("[role=menuitem]:has-text('Upload')");
  writeFileSync(path.join(work, "manual.pdf"), "%PDF-1.7 manual");
  await (await pdfChooser).setFiles(path.join(work, "manual.pdf"));
  const fileNode = page.locator(".react-flow__node-file:has-text('manual.pdf')");
  await fileNode.locator("text=15 B").waitFor();
  await fileNode.locator("small:text-is('PDF')").waitFor();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `canvas-file-${scheme}.png`) });
  }
  await fileNode.locator(`button:has-text('${process.platform === "darwin" ? "Show in Finder" : "Show in folder"}')`).click();
  for (let wait = 0; !existsSync(path.join(work, "revealed.txt")) && wait < 50; wait++) await page.waitForTimeout(100);
  if (!readFileSync(path.join(work, "revealed.txt"), "utf8").includes(".ohmygame/media/files/manual.pdf")) throw new Error("Show in Finder didn't show the file node's file");
  rmSync(path.join(work, "revealed.txt"));
  await page.locator(".canvas-toolbar button[aria-label=Undo]").click();
  await fileNode.waitFor({ state: "detached" });
  step("Canvas: another kind of file becomes a file node with its kind and size, and Show in Finder shows it");

  // Boards from the board menu, as OhMyGame's: a new one opens empty, is renamed and moved up, then deleted.
  const boardNames = () => (JSON.parse(readFileSync(path.join(second, ".ohmygame/canvas/index.json"), "utf8")).boards as { name: string }[]).map((board) => board.name);
  const options = async (name: string, item: string) => {
    await page.click(".canvas-board-button");
    await page.click(`[aria-label='Board options: ${name}']`);
    await page.click(`[role=menuitem]:has-text('${item}')`);
  };
  await page.click(".canvas-board-button");
  await page.click("[role=menuitem]:has-text('New board')");
  await page.fill("input[aria-label=Name]", "Levels");
  await page.keyboard.press("Enter");
  await page.locator(".canvas-board-button:has-text('Levels')").waitFor();
  await page.locator("text=This board is empty.").waitFor();
  await options("Levels", "Rename");
  await page.fill("input[aria-label=Name]", "Stages");
  await page.keyboard.press("Enter");
  await page.locator(".canvas-board-button:has-text('Stages')").waitFor();
  await options("Stages", "Move up");
  await until(() => boardNames().join() === "Stages,Untitled", `The boards are ${boardNames().join()}, not Stages,Untitled`);
  await page.click(".canvas-board-button");
  await page.click(`[aria-label='Board options: Stages']`);
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `canvas-board-options-${scheme}.png`) });
  }
  await page.click("[role=menuitem]:has-text('Delete board')");
  await page.click(".ui-dialog button:has-text('Delete')");
  await page.locator(".canvas-board-button:has-text('Untitled')").waitFor();
  await image.waitFor();
  if (boardNames().join() !== "Untitled") throw new Error(`Deleting left the boards ${boardNames().join()}`);
  step("Canvas: the board menu makes a board, renames, moves and deletes it");

  // The chat carries the open board and what is selected on it, as a chip the message keeps; the agent is told.
  await page.locator(".composer-context:has-text('Untitled')").waitFor();
  await image.locator(".canvas-node-label").click();
  await page.locator(".composer-context:has-text('Untitled (1 selected)')").waitFor();
  await page.fill(".dock-area-left textarea.prompt-editor", "make this one bigger");
  await page.keyboard.press("Enter");
  await page.locator(".user-message-context:has-text('Untitled (1 selected)')").waitFor();
  await page.locator(".assistant-message:has-text('The person has canvas board \"Untitled\"')").waitFor();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `chat-canvas-context-${scheme}.png`) });
  }
  await page.click(".composer-context button");
  await page.locator(".composer-context").waitFor({ state: "detached" });
  // Clicking the node still selected brings it back.
  await image.locator(".canvas-node-label").click();
  await page.locator(".composer-context:has-text('Untitled (1 selected)')").waitFor();
  await page.click(".composer-context button");
  await page.locator(".composer-context").waitFor({ state: "detached" });
  await page.locator(".react-flow__pane").click({ position: { x: 400, y: 20 } });
  await page.locator(".composer-context:has-text('Untitled')").waitFor();
  // And so does choosing the nodes it was taken off with again.
  await image.locator(".canvas-node-label").click();
  await page.locator(".composer-context:has-text('Untitled (1 selected)')").waitFor();
  await page.getByRole("tab", { name: "Game", exact: true }).click();
  await page.locator(".composer-context").waitFor({ state: "detached" });
  step("Chat: the open canvas board and its selected nodes go with a message as a chip; × takes it off until the selection changes or a node is clicked; closing the canvas drops it");

  // A sound beside the generated pictures, so there are kinds to pick between.
  writeFileSync(path.join(work, "my-game-2/jump.wav"), "RIFF");
  await openPanel(page, "Assets");
  await page.waitForSelector(".assets-toolbar [role=tab]:has-text('Audio')");
  await page.click(".assets-toolbar [role=tab]:has-text('Audio')");
  if ((await page.locator(".assets .ui-media-preview").count()) !== 1) throw new Error("Audio shows other kinds too");
  await page.click(".assets-toolbar [role=tab]:has-text('All')");
  await page.fill(".assets-search input", "no such asset");
  await page.waitForSelector(".assets :text('No assets match')");
  await page.fill(".assets-search input", "jump");
  await page.click("text=jump.wav", { button: "right" });
  await page.click(`[role=menuitem]:has-text('${process.platform === "darwin" ? "Show in Finder" : "Show in folder"}')`);
  for (let wait = 0; !existsSync(path.join(work, "revealed.txt")) && wait < 50; wait++) await page.waitForTimeout(100);
  if (!readFileSync(path.join(work, "revealed.txt"), "utf8").includes("my-game-2")) throw new Error("Show in Finder didn't show the file");
  await page.screenshot({ path: path.join(out, "assets-filtered.png") });
  step("Assets: the kinds and the search narrow the list; Show in Finder shows the file");

  await page.fill(".assets-search input", "crate");
  await page.click("text=crate.png", { button: "right" });
  await page.click("[role=menuitem]:has-text('Set as icon')");
  await page.waitForSelector(".project-rail img[src*='crate.png']");
  if (JSON.parse(readFileSync(path.join(work, "my-game-2/ohmygame.json"), "utf8")).icon !== ".ohmygame/media/imported/crate.png") throw new Error("The icon isn't in ohmygame.json");
  await page.waitForSelector(".assets .ui-media-badge:has-text('Icon')");
  await page.click("text=crate.png", { button: "right" });
  await page.click("[role=menuitem]:has-text('Remove icon')");
  await page.waitForSelector(".project-rail img[src*='crate.png']", { state: "detached" });
  step("Assets: Set as icon puts the picture in the project rail; Remove icon takes it out");

  // A generated picture opens in the viewer with what made it; the search reads prompts too.
  await page.fill(".assets-search input", "slow1500");
  await page.locator(".assets .ui-media").first().click();
  await page.waitForSelector(".ui-dialog .asset-facts:has-text('slime, slow1500')");
  await page.getByRole("button", { name: "Image tools" }).waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "asset-details.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "asset-details-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.keyboard.press("Escape");
  step("Assets: a picture opens in the viewer (crop, grid, tools) with its prompt, size, time and path; the search reads prompts (light, dark)");

  // Renamed and deleted from its menu; the delete can be undone.
  await page.fill(".assets-search input", "crate");
  await page.click("text=crate.png", { button: "right" });
  await page.click("[role=menuitem]:has-text('Rename')");
  await page.fill(".ui-dialog input", "box.png");
  await page.keyboard.press("Enter");
  await page.fill(".assets-search input", "box");
  await page.waitForSelector(".assets .ui-media:has-text('box.png')");
  if (!existsSync(path.join(work, "my-game-2/.ohmygame/media/imported/box.png"))) throw new Error("Rename didn't rename the file");
  await page.click("text=box.png", { button: "right" });
  await page.click("[role=menuitem]:has-text('Delete')");
  await page.click(".ui-dialog button:has-text('Delete')");
  await page.waitForSelector(".assets :text('No assets match')");
  await page.click(".ui-toast button:has-text('Undo')");
  await page.waitForSelector(".assets .ui-media:has-text('box.png')");
  await page.fill(".assets-search input", "");
  step("Assets: a file is renamed and deleted from its menu, and Undo brings it back");

  // A plugin with its own project panel saves credited assets into the project; Assets stays the project's own (no source tabs).
  const stock = path.join(work, "stock-plugin");
  mkdirSync(path.join(stock, "ui"), { recursive: true });
  const colors = [[213, 120, 79], [90, 160, 110], [80, 120, 200]];
  for (const [index, [r, g, b]] of colors.entries())
    await writePicture(path.join(stock, `${index}.png`), { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4).map((_, at) => { const pixel = at >> 2; const inside = pixel % 16 > 3 && pixel % 16 < 12 && pixel > 48 && pixel < 208; return at % 4 === 3 ? (inside ? 255 : 0) : [r, g, b][at % 4]!; }) });
  writeFileSync(path.join(stock, "omg-plugin.json"), JSON.stringify({ name: "stock", displayName: "Stock", version: "0.1.0", description: "Pictures", entries: "entries.mjs", pages: [{ id: "browse", place: "project", file: "ui/panel.html", title: "Stock", area: "right" }] }));
  writeFileSync(
    path.join(stock, "entries.mjs"),
    `import fs from "node:fs";
    const NAMES = ["Ember crate", "Moss gem", "Tide orb"];
    const picture = (index) => fs.readFileSync(new URL(index + ".png", import.meta.url));
    export default [
      { name: "add", summary: "Add picture", risk: "write", scope: "project", input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        run: async (input, host) => {
          const name = NAMES[Number(input.id)].toLowerCase().replace(" ", "-") + ".png";
          const file = await host.save(name, picture(input.id), { credit: { source: "Stock", author: "Ada", license: "CC BY 4.0", url: "https://example.com/" + input.id } });
          return { text: "Added " + name, files: [file] };
        } },
    ];\n`,
  );
  writeFileSync(
    path.join(stock, "ui", "panel.html"),
    `<!doctype html><button id="add">Add Moss gem</button><div id="done"></div><script>
      const waiting = new Map();
      addEventListener("message", (e) => { const d = e.data; if (d && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); } });
      document.getElementById("add").onclick = () => {
        waiting.set(1, (reply) => { document.getElementById("done").textContent = reply.result?.text ?? reply.message; });
        parent.postMessage({ omg: "call", id: 1, entry: "stock_add", input: { id: "1" } }, "*");
      };
    </script>`,
  );
  omg(["plugin", "add", stock, "--yes"]);
  if (await page.locator(".assets [role=tab]:has-text('This project')").count()) throw new Error("Assets still has source tabs");
  await openPanel(page, "Stock");
  const stockFrame = page.frameLocator("iframe.plugin-panel[title=stock]");
  await stockFrame.locator("#add").click();
  await stockFrame.locator("#done:has-text('Added moss-gem.png')").waitFor();
  await openPanel(page, "Assets");
  await page.waitForSelector(".assets .ui-media:has-text('moss-gem.png')");
  if (!readFileSync(path.join(work, "my-game-2/CREDITS.md"), "utf8").includes("`.ohmygame/media/plugins/stock/moss-gem.png`: moss-gem.png by Ada, CC BY 4.0")) throw new Error("The credit isn't in CREDITS.md");
  omg(["plugin", "remove", "stock", "--yes"]);
  step("Assets: stays project-only (no source tabs); a plugin panel saves a credited asset into project media and CREDITS.md");

  // A video to trim: the playtest's recording (WebM), copied into the game.
  const recordings = execFileSync("find", [work, "-name", "recording.webm", "-path", "*/.ohmygame/*"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  if (!recordings.length) throw new Error("No playtest recording to trim");
  copyFileSync(recordings[0]!, path.join(work, "my-game-2/clip.webm"));
  // Its tile shows its first frame.
  await page.waitForSelector(".assets .ui-media:has-text('clip.webm') video");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "assets-video.png") });
  await page.click(".assets .ui-media:has-text('clip.webm')");
  await page.waitForSelector(".ui-dialog .video-trimmer-frames img");
  await page.focus(".ui-dialog .video-trimmer-handle.is-start");
  await page.keyboard.press("ArrowRight");
  await page.waitForSelector(".ui-dialog .video-trimmer-summary:has-text('Keep 0:01.0')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "video-trim.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "video-trim-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: "Save as new video" }).click();
  await page.waitForSelector("text=Saved clip (trimmed).webm", { timeout: 60_000 });
  const trimmed = readFileSync(path.join(work, "my-game-2/clip (trimmed).webm"));
  if (trimmed.readUInt32BE(0) !== 0x1a45dfa3) throw new Error("The trimmed video isn't WebM");
  if (existsSync(path.join(work, "home", "uploads")) && readdirSync(path.join(work, "home", "uploads")).length) throw new Error("The trimmed video's upload was left behind");
  step("Assets: a video opens where it can be trimmed; the kept part is encoded in the page and saved beside it as WebM (light, dark)");

  // The code panel plays and trims a video in place.
  await openPanel(page, "Code");
  await page.fill(".file-filter input", "clip.webm");
  await page.click(".file-tree-node:has-text('clip.webm')");
  await page.waitForSelector(".workspace-media-preview .video-trimmer-frames img");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "video-trim-code.png") });
  await page.fill(".file-filter input", "");
  // A video node on the canvas: its trim button, and the kept part as a node beside it.
  omg(["canvas", "import", "clip.webm"], path.join(work, "my-game-2"));
  await openPanel(page, "Canvas");
  await page.waitForSelector(".canvas-node-trim");
  const videos = await page.locator(".canvas-media-node video").count();
  await page.click(".canvas-node-trim");
  await page.waitForSelector(".ui-dialog .video-trimmer-frames img");
  await page.focus(".ui-dialog .video-trimmer-handle.is-end");
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "Save as new video" }).click();
  await page.waitForFunction(`document.querySelectorAll(".canvas-media-node video").length === ${videos + 1}`, undefined, { timeout: 60_000 });
  if (!existsSync(path.join(work, "my-game-2/clip (trimmed) 2.webm"))) throw new Error("The canvas's trim wasn't saved beside the video");
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(out, "video-trim-canvas.png") });
  // A phone has no WebCodecs over the network, but here it does: the dialog fits.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click(".dock-tab-button:has-text('Assets')");
  await page.click(".assets .ui-media:has-text('clip.webm')");
  await page.waitForSelector(".ui-dialog .video-trimmer-frames img");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "video-trim-phone.png") });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.waitForSelector(".dock-tab");
  step("Code and canvas: a video trims in the code panel, and a video node's trim button puts the kept part beside it (light, phone)");

  {
    // A sprite sheet on the canvas: four colored quarters.
    const data = new Uint8Array(96 * 64 * 4);
    const colors = [[230, 80, 70], [80, 200, 120], [70, 120, 230], [240, 200, 60]];
    for (let y = 0; y < 64; y++) for (let x = 0; x < 96; x++) data.set([...colors[(y < 32 ? 0 : 2) + (x < 48 ? 0 : 1)]!, 255], (y * 96 + x) * 4);
    await writePicture(path.join(work, "my-game-2/sheet.png"), { width: 96, height: 64, data });
    omg(["canvas", "import", "sheet.png"], path.join(work, "my-game-2"));
    await openPanel(page, "Canvas");
    const sheetNode = page.locator(".canvas-media-node", { has: page.locator("img[src*='sheet.png']") });
    await sheetNode.waitFor();
    const pictures = async () => page.locator(".canvas-media-node img").count();
    const before = await pictures();
    const openSheet = async () => {
      await sheetNode.locator("button[aria-label^='Open']").click();
      await page.waitForSelector(".ui-dialog .image-viewer-size:has-text('96 × 64')");
    };
    const imageTool = async (name: string) => {
      await page.getByRole("button", { name: "Image tools" }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    };
    await openSheet();
    await imageTool("Crop");
    const box = (await page.locator(".ui-dialog .image-crop").boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 4 });
    await page.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.75, { steps: 4 });
    await page.mouse.up();
    await page.waitForSelector(".ui-dialog .image-viewer-size:has-text('48 × 32')");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "image-crop.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "image-crop-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("button", { name: "Apply crop" }).click();
    await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 1}`, undefined, { timeout: 30_000 });
    const crop = readFileSync(path.join(work, "my-game-2/sheet-crop.png"));
    if (crop.readUInt32BE(16) !== 48 || crop.readUInt32BE(20) !== 32) throw new Error(`The crop is ${crop.readUInt32BE(16)}×${crop.readUInt32BE(20)}, not 48×32`);

    await openSheet();
    await imageTool("Grid split");
    await page.waitForSelector(".ui-dialog .image-grid-lines line", { state: "attached" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "image-grid.png") });
    await page.getByRole("button", { name: "Split into 4" }).click();
    await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 5}`, undefined, { timeout: 30_000 });
    for (const piece of [1, 2, 3, 4]) if (readFileSync(path.join(work, `my-game-2/sheet-${piece}.png`)).readUInt32BE(16) !== 48) throw new Error(`Piece ${piece} isn't 48 wide`);
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(out, "image-grid-canvas.png") });

    // At a phone's width: the node is opened first, as the canvas fits the window again when it changes size.
    await openSheet();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "image-viewer-phone.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });

    // Tools for a picture, in the viewer and on the node's menu: a blue sprite on magenta loses the magenta.
    const sprite = new Uint8Array(32 * 32 * 4);
    for (let pixel = 0; pixel < 32 * 32; pixel++) sprite.set(pixel % 32 >= 8 && pixel % 32 < 24 && pixel >= 256 && pixel < 768 ? [30, 60, 220, 255] : [255, 0, 255, 255], pixel * 4);
    await writePicture(path.join(work, "my-game-2/sprite.png"), { width: 32, height: 32, data: sprite });
    omg(["canvas", "import", "sprite.png"], path.join(work, "my-game-2"));
    const spriteNode = page.locator(".canvas-media-node", { has: page.locator("img[src*='sprite.png']") }).first();
    await spriteNode.waitFor();
    await spriteNode.locator("button[aria-label^='Open']").click();
    await imageTool("Remove background");
    await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 7}`, undefined, { timeout: 30_000 });
    if (!existsSync(path.join(work, "my-game-2/sprite-cutout.png"))) throw new Error("Remove background wrote no sprite-cutout.png");
    await spriteNode.click({ button: "right" });
    await page.click("[role=menuitem]:has-text('Remove background')");
    await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 8}`, undefined, { timeout: 30_000 });
    step("Canvas: a picture opens full size, copies and downloads; a crop, a grid split and Remove background (in the viewer and on the node menu) are saved beside it as PNGs and nodes (light, dark, phone)");

    // The viewer runs the region tools when the connected engine has them.
    if (omg(["image", "--help"]).includes("image erase")) {
      await spriteNode.locator("button[aria-label^='Open']").click();
      await imageTool("Erase object");
      const apply = page.getByRole("button", { name: "Erase object", exact: true });
      if (await apply.isEnabled()) throw new Error("Erase is enabled without a selection");
      const area = (await page.locator(".ui-dialog .image-region").boundingBox())!;
      await page.getByRole("radio", { name: "Rectangle" }).click();
      await page.mouse.move(area.x + area.width / 8, area.y + area.height / 8);
      await page.mouse.down();
      await page.mouse.move(area.x + area.width * 7 / 8, area.y + area.height * 7 / 8);
      await page.mouse.up();
      await page.getByRole("radio", { name: "Eraser" }).click();
      await page.mouse.click(area.x + area.width / 3, area.y + area.height / 3);
      await page.getByRole("button", { name: "Undo last stroke" }).click();
      await page.screenshot({ path: path.join(out, "image-region.png") });
      await apply.click();
      await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 9}`);
      const second = path.join(work, "my-game-2");
      if (!existsSync(path.join(second, "sprite-erased.png"))) throw new Error("Erase did not save a new copy");
      await spriteNode.locator("button[aria-label^='Open']").click();
      await imageTool("Split into layers");
      await page.getByRole("button", { name: "Split into layers" }).click();
      await page.waitForFunction(`document.querySelectorAll(".canvas-media-node img").length === ${before + 11}`);
      for (const suffix of ["layer-1", "background"]) if (!existsSync(path.join(second, `sprite-${suffix}.png`))) throw new Error(`Missing ${suffix} layer`);
      step("Canvas: selecting, undoing, erasing and separating a sprite add new pictures beside their sources");
    }
  }

  {
    // The Design panel: the canvas's documents, read with an outline, made the main design, quoted, sent and edited.
    const second = path.join(work, "my-game-2");
    const waitUntil = async (done: () => boolean | Promise<boolean>, message: string) => {
      for (let tries = 0; tries < 50; tries++) {
        if (await done()) return;
        await page.waitForTimeout(100);
      }
      throw new Error(message);
    };
    omg(["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "document", title: "Meteor Run", markdown: "# Meteor Run\n\n## Goal\n\nDodge the rocks.\n\n## Controls\n\nArrows move the ship.\n\n### Power-ups\n\nStars give a shield." }] })], second);
    const meteor = (JSON.parse(readFileSync(path.join(second, ".ohmygame/canvas/index.json"), "utf8")) as { documents: { id: string; title: string }[] }).documents.find((each) => each.title === "Meteor Run")!.id;
    await openPanel(page, "Design");
    await page.click(".design-doc-picker");
    await page.click("[role^=menuitem]:has-text('Meteor Run')");
    await page.waitForSelector(".design-doc-outline-item:has-text('Power-ups')");
    const outline = await page.locator(".design-doc-outline-item").allInnerTexts();
    if (outline.join() !== "Goal,Controls,Power-ups") throw new Error(`The outline is ${outline.join(", ")}, not the document's three sections`);
    await page.click("button[aria-label='Document options'] >> visible=true");
    await page.click("[role^=menuitem]:has-text('Set as main design document')");
    await waitUntil(() => JSON.parse(readFileSync(path.join(second, ".ohmygame/canvas/index.json"), "utf8")).mainDocumentId === meteor, "Meteor Run didn't become the main design document");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `design-read-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    // Text picked in it goes into the box as a quote; the whole document goes with the message as a chip.
    await page.evaluate(`(() => {
      const paragraph = [...document.querySelectorAll(".design-doc-text p")].find((each) => each.textContent === "Dodge the rocks.");
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      paragraph.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    })()`);
    await page.click(".text-pick");
    const box = page.locator(".dock-area-left textarea[aria-label=Message]");
    await waitUntil(async () => (await box.inputValue()).startsWith("> Dodge the rocks.\n\n"), "The picked text wasn't quoted in the box");
    await page.click("button[aria-label='Document options'] >> visible=true");
    await page.click("[role^=menuitem]:has-text('Reference in chat')");
    await page.locator(".dock-area-left .composer-context:has-text('Meteor Run')").waitFor();
    await box.press("End");
    await box.pressSequentially("tighten this");
    await box.press("Enter");
    await page.locator(".user-message-context:has-text('Meteor Run')").waitFor();
    await page.locator(".assistant-message:has-text('The person sent the canvas document \"Meteor Run\"')").waitFor();
    await page.locator(".assistant-message:has-text('main design document is \"Meteor Run\"')").waitFor();
    if (await page.locator(".composer-context:has-text('Meteor Run')").count()) throw new Error("The document stayed for the next message");
    // Text picked in the chat is quoted into the box too.
    await page.evaluate(`(() => {
      const reply = [...document.querySelectorAll(".dock-area-left .assistant-message p")].find((each) => each.textContent.startsWith("You said: "));
      const range = document.createRange();
      range.selectNodeContents(reply);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      reply.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    })()`);
    await page.click(".timeline .text-pick");
    await waitUntil(async () => (await box.inputValue()).startsWith("> You said: "), "Text picked in the chat wasn't quoted in the box");
    // @ lists the project's plugins and Skills; Enter writes the one chosen.
    await box.fill("");
    await box.pressSequentially("@");
    await page.locator("#chat-commands .composer-context-menu-section:has-text('Skills')").waitFor();
    await box.press("Enter");
    await waitUntil(async () => /^@[\w-]+ $/.test(await box.inputValue()), "Picking from the @ menu didn't write the name");
    await box.fill("");
    // Edited as Markdown, beside the page; saved to the canvas's file once typing pauses.
    await page.click("[role=radio]:has-text('Split') >> visible=true");
    await page.fill(".design-doc-source", "# Meteor Run\n\n## Goal\n\nDodge the rocks. Grab the stars.");
    await waitUntil(() => readFileSync(path.join(second, `.ohmygame/canvas/documents/${meteor}.md`), "utf8").endsWith("Grab the stars."), "The edit wasn't saved");
    await page.waitForSelector(".design-doc-text p:has-text('Grab the stars.')");
    await page.screenshot({ path: path.join(out, "design-split.png") });
    // Changed elsewhere (an agent) while the person writes: their save doesn't go over it; they pick which to keep.
    const meteorText = () => readFileSync(path.join(second, `.ohmygame/canvas/documents/${meteor}.md`), "utf8");
    await page.click(".design-doc-source");
    omg(["canvas", "document", meteor, "--markdown", "# Meteor Run\n\nThe agent's version."], second);
    await page.press(".design-doc-source", "ControlOrMeta+End");
    await page.keyboard.type(" Fast.");
    await page.locator(".design-doc-notice:has-text('changed elsewhere')").waitFor();
    if (!meteorText().includes("The agent's version.")) throw new Error("The person's save went over the other change");
    await page.screenshot({ path: path.join(out, "design-conflict.png") });
    await page.click(".design-doc-notice button:has-text('Keep mine')");
    await waitUntil(() => meteorText().endsWith("Grab the stars. Fast."), "Keep mine didn't save the person's text");
    await page.locator(".design-doc-notice").waitFor({ state: "detached" });
    // A picture from the assets goes in where the cursor was, and shows in the page.
    await page.click("button[aria-label='Insert picture'] >> visible=true");
    await page.locator(".ui-dialog:has-text('Insert picture') button:has-text('sheet.png')").first().click();
    await waitUntil(() => /!\[sheet\]\([^)]*sheet\.png\)/.test(meteorText()), "The picture wasn't put in the document");
    await page.locator(".design-doc-text img[src*='sheet.png']").waitFor();
    // A web link's right-click opens it in the project's Browser panel.
    const linked = `${omg(["preview"], second)}?linked`;
    await page.fill(".design-doc-source", `# Meteor Run\n\n## Goal\n\nDodge the rocks. Grab the stars.\n\nPlay [the game](${linked}).`);
    await page.locator(`.design-doc-text a[href='${linked}']`).click({ button: "right" });
    await page.click("[role=menuitem]:has-text('Open in the Browser panel')");
    await page.locator(".browser-address").waitFor();
    await waitUntil(async () => (await page.locator(".browser-address").inputValue()).endsWith("?linked"), "The link didn't open in the Browser panel");
    await openPanel(page, "Design");
    await page.click("[role=radio]:has-text('Read') >> visible=true");
    // On the canvas: the main design document is marked; a picture's right-click asks for a style Skill.
    await openPanel(page, "Canvas");
    await page.locator(".canvas-document-node:has-text('Meteor Run') .canvas-document-main").waitFor();
    await page.locator(".canvas-media-node", { has: page.locator("img[src*='sprite-cutout.png']") }).first().locator("img").click({ button: "right" });
    await page.click("[role=menuitem]:has-text('Save style as Skill')");
    await page.locator(".dock-area-left .composer-context:has-text('Save style as Skill')").waitFor();
    await page.locator(".dock-area-left .composer-context:has-text('(1 selected)')").waitFor();
    await page.screenshot({ path: path.join(out, "canvas-style-skill.png") });
    await page.click(".dock-area-left button[aria-label^='Remove Save style as Skill']");
    await openPanel(page, "Design");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('.dock-tab-label:text-is("Design") >> visible=true');
    await page.waitForSelector(".design-doc-text p:has-text('Grab the stars.') >> visible=true");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "design-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    step("Design: the canvas's documents read with an outline, one made the main design (marked on the canvas), quoted and sent whole, edited beside the page without writing over a change made meanwhile, a picture put in, a link opened in the Browser panel; a picture's style asked for as a Skill (light, dark, phone)");
  }

  await openPanel(page, "Code");
  await page.fill(".file-filter input", "jump");
  await page.waitForSelector(".file-tree-node:has-text('jump.wav')");
  if (await page.locator(".file-tree-node:has-text('index.html')").count()) throw new Error("The filter keeps files that don't match");
  await page.fill(".file-filter input", "");
  await page.click(".file-tree-node:has-text('index.html')");
  await page.waitForSelector(".workspace-code code:has-text('<title>')");
  // Coloured once the highlighter answers, as OhMyGame's: markup's tags, a script's keywords.
  await page.waitForSelector(".workspace-code code .token.tag");
  await page.screenshot({ path: path.join(out, "code.png") });
  const script = (await page.locator(".file-tree-node:has-text('.js')").allInnerTexts()).map((name) => name.trim()).find((name) => name.endsWith(".js"));
  if (!script) throw new Error("The project has no script to look at");
  await page.click(`.file-tree-node:has-text('${script}')`);
  await page.waitForSelector(".workspace-code code .token.keyword");
  await page.screenshot({ path: path.join(out, "code-script.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "code-script-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  // On a phone the file takes the panel; with no right-click, its header has the file's actions.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('.dock-tab-label:text-is("Code") >> visible=true');
  await page.waitForSelector(".file-content-header .file-content-path:text-is('" + script + "') >> visible=true");
  await page.waitForSelector(".workspace-code code .token.keyword >> visible=true");
  await page.click(`button[aria-label='More for ${script}'] >> visible=true`);
  await page.waitForSelector("[role=menuitem]:has-text('Rename')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "code-phone.png") });
  await page.keyboard.press("Escape");
  await page.click("button[aria-label='Back to files'] >> visible=true");
  await page.waitForSelector(".file-tree >> visible=true");
  await page.setViewportSize({ width: 1440, height: 900 });
  step("Code: the tree filters by name; a picked file shows with line numbers and its language's colours (light, dark); on a phone it takes the panel and its header has the file's actions");

  // As OhMyGame's: the More button (and right-click) makes files, right-click renames and deletes; deleting can be undone.
  await page.click(".file-explorer-filter button[aria-label='More file actions']");
  await page.click("[role=menuitem]:has-text('New file')");
  await page.fill(".ui-dialog input[aria-label='Name']", "notes.txt");
  await page.click(".ui-dialog button:has-text('Save')");
  await page.waitForSelector(".file-tree-node-selected:has-text('notes.txt')");
  if (!existsSync(path.join(second, "notes.txt"))) throw new Error("New file didn't make the file");
  await page.click(".file-tree-node:has-text('notes.txt')", { button: "right" });
  await page.waitForSelector("[role=menuitem]:has-text('Rename')");
  await page.waitForTimeout(300); // placed at the pointer a frame later
  await page.screenshot({ path: path.join(out, "code-menu.png") });
  await page.click("[role=menuitem]:has-text('Rename')");
  await page.fill(".ui-dialog input[aria-label='Name']", "game.js");
  await page.click(".ui-dialog button:has-text('Save')");
  await page.waitForSelector(".ui-field-error:has-text('already there')");
  await page.fill(".ui-dialog input[aria-label='Name']", "todo.txt");
  await page.click(".ui-dialog button:has-text('Save')");
  await page.waitForSelector(".file-tree-node-selected:has-text('todo.txt')");
  if (!existsSync(path.join(second, "todo.txt")) || existsSync(path.join(second, "notes.txt"))) throw new Error(`Rename didn't rename the file: ${JSON.stringify(readdirSync(second))}`);
  await page.click(".file-tree-node:has-text('todo.txt')", { button: "right" });
  await page.click("[role=menuitem]:has-text('Delete')");
  await page.waitForSelector(".ui-dialog :text('can be restored from Recently deleted for 7 days')");
  await page.click(".ui-dialog button:has-text('Delete')");
  await page.waitForSelector(".ui-toast:has-text('Deleted todo.txt')");
  await page.waitForSelector(".file-tree-node:has-text('todo.txt')", { state: "detached" });
  if (existsSync(path.join(second, "todo.txt"))) throw new Error("Delete left the file");
  await page.click(".ui-toast button:has-text('Undo')");
  await page.waitForSelector(".file-tree-node:has-text('todo.txt')");
  if (!existsSync(path.join(second, "todo.txt"))) throw new Error("Undo didn't bring the file back");
  await page.click(".file-tree-node:has-text('todo.txt')", { button: "right" });
  await page.click("[role=menuitem]:has-text('Delete')");
  await page.click(".ui-dialog button:has-text('Delete')");
  await page.waitForSelector(".file-tree-node:has-text('todo.txt')", { state: "detached" });
  await page.click(".file-explorer-filter button[aria-label='More file actions']");
  await page.click("[role=menuitem]:has-text('Recently deleted')");
  await page.waitForSelector(".recently-deleted :text('todo.txt')");
  await page.screenshot({ path: path.join(out, "code-deleted.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "code-deleted-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.click(".recently-deleted button:has-text('Restore')");
  await page.waitForSelector(".recently-deleted", { state: "detached" }).catch(() => {});
  await page.waitForSelector(".file-tree-node:has-text('todo.txt')");
  await page.keyboard.press("Escape");
  if (process.platform === "darwin") {
    await page.click(".file-tree-node:has-text('todo.txt')");
    rmSync(path.join(work, "revealed.txt"), { force: true });
    await page.click("button[aria-label='Open with']");
    await page.click("[role=menuitem]:has-text('Open in VS Code')");
    for (let wait = 0; !existsSync(path.join(work, "revealed.txt")) && wait < 50; wait++) await page.waitForTimeout(100);
    const opened = readFileSync(path.join(work, "revealed.txt"), "utf8").trim();
    if (opened !== `-a Visual Studio Code ${path.join(realpathSync(second), "todo.txt")}`) throw new Error(`Open in VS Code didn't open the file in it: ${opened}`);
    rmSync(path.join(work, "revealed.txt"));
  }
  step("Code: New file, Rename (refusing a name that's taken), Delete with Undo, Recently deleted's Restore, Open in VS Code (light, dark)");

  // In a Git repository, as OhMyGame's: Files | Changes, what changed since the last commit marked in the tree and compared.
  const gitHere = (...args: string[]) => execFileSync("git", ["-c", "user.name=Flows", "-c", "user.email=flows@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: second, stdio: "pipe" });
  gitHere("init", "-q");
  gitHere("add", "-A");
  gitHere("commit", "-qm", "start");
  writeFileSync(path.join(second, "game.js"), `${readFileSync(path.join(second, "game.js"), "utf8")}// Faster on the bend\n`);
  writeFileSync(path.join(second, "levels.json"), '{ "levels": 3 }\n');
  await page.click(".file-explorer-filter button[aria-label='Refresh files']");
  await page.waitForSelector(".file-explorer-views button:has-text('Changes') .git-change-count:text-is('2')");
  await page.waitForSelector(".file-tree-node .file-tree-git-modified:text-is('game.js')");
  await page.waitForSelector(".file-tree-node .file-tree-git-added:text-is('levels.json')");
  await page.click(".file-explorer-views button:has-text('Changes')");
  await page.click(".git-change-row:has-text('game.js')");
  await page.waitForSelector(".git-diff-content .turn-change-line-added:has-text('Faster on the bend')");
  await page.waitForSelector(".file-content-header .git-diff-base:text-is('Since the last commit')");
  await page.screenshot({ path: path.join(out, "code-changes.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "code-changes-dark.png") });
  // On a phone the comparison takes the panel, with a way back to the list.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForSelector(".git-diff-content .turn-change-line-added:has-text('Faster on the bend') >> visible=true");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "code-changes-phone-dark.png") });
  await page.click(".file-content-header button.file-content-back >> visible=true");
  await page.waitForSelector(".git-change-row:has-text('levels.json') >> visible=true");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: "light" });
  if (execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: second }).toString()) throw new Error("Looking at the changes staged something");
  await page.click(".file-explorer-views button:has-text('Files')");
  step("Code: in a Git repository, Changes lists what changed since the last commit and compares it; the tree marks changed and new files (light, dark, phone)");

  // A plugin with a panel: it calls its own entry through the page, the entries it uses (asking before it spends), and nothing else.
  const notes = path.join(work, "notes-plugin");
  mkdirSync(path.join(notes, "ui"), { recursive: true });
  writeFileSync(path.join(notes, "omg-plugin.json"), JSON.stringify({ name: "notes", version: "0.1.0", description: "A panel for the web flows", entries: "./entries.mjs", pages: [{ id: "panel", place: "project", title: "Notes", file: "./ui/panel.html" }, { id: "board", place: "sidebar", title: "Notes board", file: "./ui/board.html" }, { id: "options", place: "settings", title: "Notes", file: "./ui/options.html" }, { id: "today", place: "home", title: "Today's notes", file: "./ui/board.html" }], templates: "./starts", uses: ["test_echo", "test_slow", "ai_answer"], secrets: { token: { about: "A test token", hosts: ["example.com"] } } }));
  mkdirSync(path.join(notes, "starts", "notebook"), { recursive: true });
  writeFileSync(path.join(notes, "starts", "notebook", "template.json"), JSON.stringify({ title: "Notebook", description: "A page of notes to start from" }));
  writeFileSync(path.join(notes, "starts", "notebook", "index.html"), "<title>New game</title><p>Notes</p>");
  writeFileSync(path.join(notes, "entries.mjs"), `export default [{ name: "say", summary: "Say hello from the project", risk: "read", scope: "project", run: async (_, host) => "Hello from " + host.project.split("/").pop() }, { name: "hello", summary: "Say hello anywhere", risk: "read", scope: "global", run: async () => "Hello from the notes plugin" }, { name: "wave", summary: "Wave, slowly", risk: "read", scope: "global", run: async (_, host) => { host.progress("Waving", 0.5); await new Promise((done) => setTimeout(done, 2500)); return "Waved from the notes plugin"; } }, { name: "dot", summary: "Draw a dot into the project", risk: "write", scope: "project", run: async (_, host) => { await host.write("notes/dot.png", Buffer.from("${PIXEL}", "base64")); return "Drew notes/dot.png"; } }];`);
  writeFileSync(
    path.join(notes, "ui", "panel.html"),
    `<!doctype html><html><head><script type="module" src="/_ohmygame/ui/1/index.js"></script></head><body><p id=own></p><p id=other></p><p id=used></p><p id=later></p><p id=lib></p><p id=kept></p><p id=heard></p><button id=spend>Spend</button><p id=spent></p><button id=ask>Ask</button><p id=answer></p><omg-image id=dot ratio="1"></omg-image><p id=nofile></p><input id=note aria-label=Note><script>
      let asked = 0; const waiting = new Map();
      addEventListener("message", (event) => { const reply = event.data; const done = waiting.get(reply?.id); if (!done) return; waiting.delete(reply.id); done(reply); });
      const call = (entry, input = {}) => new Promise((resolve) => { const id = ++asked; waiting.set(id, resolve); parent.postMessage({ omg: "call", id, entry, input }, "*"); });
      // Its own script, by its address next to the page; a value kept and read back; what it shows, for agents; and the
      // jobs that finish in the project, its own drawing below among them.
      const lib = document.createElement("script"); lib.type = "module"; lib.src = "lib.js"; document.head.append(lib);
      { const id = ++asked; waiting.set(id, () => { const again = ++asked; waiting.set(again, (reply) => (kept.textContent = "kept " + reply.result.value)); parent.postMessage({ omg: "store", id: again, key: "last" }, "*"); }); parent.postMessage({ omg: "store", id, key: "last", value: "a note" }, "*"); }
      parent.postMessage({ omg: "state", summary: "Writing a note", state: { lines: 1 } }, "*");
      addEventListener("message", (event) => { if (event.data?.omg === "event" && event.data.data.entry === "notes_dot") heard.textContent = "heard " + event.data.data.files.join(","); });
      parent.postMessage({ omg: "subscribe", events: ["job.finished"] }, "*");
      // A picture the plugin drew into the project, read back through the page; a file that isn't there is said.
      call("notes_dot").then(() => dot.setAttribute("file", "notes/dot.png"));
      { const id = ++asked; waiting.set(id, (reply) => (nofile.textContent = reply.message)); parent.postMessage({ omg: "file", id, path: "notes/none.png" }, "*"); }
      call("notes_say").then((reply) => (own.textContent = reply.result.text));
      call("project_files").then((reply) => (other.textContent = reply.message));
      call("test_echo", { message: "hi" }).then((reply) => (used.textContent = reply.result ? "used: " + reply.result.text : reply.message));
      { const id = ++asked; waiting.set(id, (reply) => (later.textContent = reply.message)); parent.postMessage({ omg: "someday", id }, "*"); }
      ask.onclick = () => call("ai_answer", { prompt: "name a level" }).then((reply) => (answer.textContent = reply.result ? reply.result.text : reply.message));
      spend.onclick = () => { const id = ++asked; waiting.set(id, (reply) => (spent.textContent = reply.result ? reply.result.text : reply.message)); parent.postMessage({ omg: "call", id, entry: "test_slow", input: { ms: 1 } }, "*"); };
      document.body.style.color = getComputedStyle(document.documentElement).getPropertyValue("--color-text");
    </script></body></html>`,
  );
  writeFileSync(path.join(notes, "ui", "lib.js"), 'document.getElementById("lib").textContent = "lib.js loaded";\n');
  // Its other pages: a whole page, a Settings section and a Home card, each calling an entry that needs no project.
  writeFileSync(
    path.join(notes, "ui", "board.html"),
    `<!doctype html><html><head></head><body style="margin:0;padding:16px;font:14px var(--font-sans);color:var(--color-text);background:var(--color-surface)"><p id=said></p><script>
      addEventListener("message", (event) => (said.textContent = event.data.result ? event.data.result.text : event.data.message));
      parent.postMessage({ omg: "call", id: 1, entry: "notes_hello", input: {} }, "*");
    </script></body></html>`,
  );
  // Its Settings section is built from OhMyGame's page components, which the page asks for as OhMyGame's pages do.
  writeFileSync(
    path.join(notes, "ui", "options.html"),
    `<!doctype html><html><head><link rel="stylesheet" href="/_ohmygame/plugin-ui.css" /><script type="module" src="/_ohmygame/ui/1/index.js"></script></head><body>
      <omg-page>
        <omg-section heading="Notebook" description="Where new notes go.">
          <omg-input label="Title" value="Level ideas"></omg-input>
          <omg-select label="Sort by" value="new"><option value="new">Newest first</option><option value="old">Oldest first</option></omg-select>
          <omg-switch label="Keep notes in the project" checked></omg-switch>
          <omg-stack direction="row" wrap><omg-command-button variant="primary" command="notes_wave">Wave</omg-command-button><omg-button>Cancel</omg-button></omg-stack>
          <omg-status id="said">Not yet</omg-status>
        </omg-section>
        <omg-section heading="Recent"><omg-empty heading="No notes yet" description="Notes you keep show here."></omg-empty></omg-section>
      </omg-page>
      <script>addEventListener("omg-command-result", (event) => (said.textContent = event.detail.result.text));</script>
    </body></html>`,
  );
  // Added on the plugins page: what it reaches and keeps first, then its key, which only the engine sees.
  const back = page.url();
  await page.click(".project-rail .sidebar-brand");
  await page.click(".sidebar a[href='/plugins']");
  // Discover: the plugins that come with OhMyGame and those in the index, in OhMyGame's groups; one not installed opens over the page.
  await page.waitForSelector(".plugins-rail-item:has-text('Engines & platforms')");
  // Each with OhMyGame's icon; the one-colour ones on a plate, so they show on dark too.
  await page.waitForSelector(".plugin-card:has-text('ElevenLabs') img.plugin-icon-image");
  if (await page.locator(".plugin-card .plugin-monogram").count()) throw new Error("A plugin in Discover has no icon");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugins-icons-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  // AI models opens to what they make; Image has the ones that make pictures, and nothing that only makes sound.
  // The group lists each once: fal under Gateways only.
  await page.click(".plugins-rail-item:has-text('AI models')");
  await page.waitForSelector(".plugins-section[aria-label='Model gateways'] .plugin-card-name:text-is('fal')");
  if ((await page.locator(".plugin-card-name:text-is('fal')").count()) !== 1) throw new Error("AI models lists fal more than once");
  await page.click(".plugins-rail-sections .plugins-rail-item:has-text('Image')");
  await page.waitForSelector(".plugins-section[aria-label=Image] .plugin-card:has-text('OpenAI') img.plugin-icon-image");
  if (await page.isVisible(".plugin-card:has-text('ElevenLabs')")) throw new Error("Image lists ElevenLabs");
  // A kind lists the gateways too, after the companies' own.
  const names = await page.locator(".plugins-section[aria-label=Image] .plugin-card-name").allTextContents();
  if (names.indexOf("fal") < names.indexOf("OpenAI")) throw new Error(`Image lists a gateway first: ${names.join(", ")}`);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugins-models-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.click(".plugins-rail-item:has-text('All')");
  await page.click(".plugin-card:has-text('Godot')");
  await page.waitForSelector(".discover-dialog :text('Run these programs')");
  await page.screenshot({ path: path.join(out, "plugins-discover.png") });
  await page.keyboard.press("Escape");
  // Installed starts with what is part of OhMyGame: the agents and the model services, which nothing removes.
  await page.click("[role=tab]:has-text('Installed')");
  await page.click(".installed-plugin-row:has-text('OpenCode')");
  await page.waitForSelector(".plugin-store-adds :text('OpenCode in chats.')");
  if (await page.isVisible(".plugin-head-actions button[aria-label^='More actions']")) throw new Error("OpenCode, part of OhMyGame, can be removed");
  // Add is a menu, as OhMyGame's: Create with AI, or from GitHub or this computer.
  await page.click(".plugins-toolbar button:has-text('Add')");
  await page.waitForSelector("[role=menuitem]:has-text('Create with AI')");
  await page.click("[role=menuitem]:has-text('From GitHub or this computer')");
  await page.fill(".ui-dialog input", notes);
  await page.click(".ui-dialog button:has-text('Continue')");
  await page.waitForSelector(".ui-dialog :text('example.com')");
  await page.waitForSelector(".ui-dialog :text('Its code runs on this computer')");
  await page.waitForSelector(".ui-dialog dd:has-text('Notebook')");
  await page.waitForSelector(".ui-dialog dd:has-text('omg test slow')");
  await page.screenshot({ path: path.join(out, "plugin-add.png") });
  await page.click(".ui-dialog button:has-text('Install')");
  await page.waitForURL(/\/plugins\/notes$/);
  await page.waitForSelector(".plugin-key-label:has-text('token') .plugin-key-badge:not(.is-set)");
  await page.fill("input[type=password]", "secret-123");
  await page.click("form.plugin-key button:has-text('Save')");
  await page.waitForSelector(".plugin-key-label:has-text('token') .plugin-key-badge.is-set");
  if (!omg(["plugin", "config", "notes", "token"]).includes("token is set")) throw new Error("The key wasn't kept");
  if ((await page.content()).includes("secret-123")) throw new Error("The page shows the key");
  await page.click(".plugin-main [role=tab]:has-text('About')");
  await page.waitForSelector(".plugin-store-adds :text('Notebook')");
  await page.screenshot({ path: path.join(out, "plugins.png") });
  // From the plugin index: its card beside those that come with Next; the dialog names its repository and what it
  // reaches, and installs the archive the index signed.
  await page.click("[role=tab]:has-text('Discover')");
  await page.click(".plugin-card:has-text('Tints sprites')");
  await page.waitForSelector(".discover-dialog a:has-text('ada/tint-plugin')");
  await page.waitForSelector(".discover-dialog :text('api.tint.test')");
  await page.waitForSelector(".discover-dialog code:has-text('omg project files')");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugins-index-${scheme}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "plugins-index-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click(".discover-dialog button:has-text('Install')");
  await page.waitForSelector(".discover-dialog .plugin-installed-pill:has-text('Installed')");
  await page.waitForSelector(".discover-dialog .plugin-side dd:has-text('ada/tint')");
  await page.keyboard.press("Escape");
  if (!pluginIndex.requests.some((request) => request.startsWith("/plugins/mirror/ada/tint/"))) throw new Error("ada/tint didn't come from the index's mirror");
  omg(["plugin", "remove", "tint", "--yes"]);
  step("Plugins: Discover groups what comes with Next; Add shows a plugin's keys, the commands it uses and its templates first, installs, and takes its key, which the page doesn't show again");
  await page.goto(back);
  await openPanel(page, "Notes");
  const panel = page.frameLocator("iframe.plugin-panel");
  await panel.locator("#own:has-text('Hello from my-game-2')").waitFor();
  await panel.locator("#lib:has-text('lib.js loaded')").waitFor();
  await panel.locator("#kept:has-text('kept a note')").waitFor();
  await panel.locator("#heard:has-text('heard notes/dot.png')").waitFor();
  if (omg(["panels"], path.join(work, "my-game-2")) !== "Notes (notes/panel): Writing a note\n  state: {\"lines\":1}") throw new Error(`omg panels says ${omg(["panels"], path.join(work, "my-game-2"))}`);
  await panel.locator(`#other:has-text("The notes page: project_files isn't in the plugin's")`).waitFor();
  await panel.locator("#used:has-text('used:')").waitFor();
  // A request a later OhMyGame may answer gets an error here, so the page doesn't wait for good.
  await panel.locator("#later:has-text(\"This OhMyGame doesn't answer someday from plugin pages\")").waitFor();
  // It reads the project's files: OhMyGame's picture shows one, by its path in the project.
  await panel.locator("#dot img[src^='blob:']").waitFor();
  await panel.locator("#dot .frame.loaded").waitFor();
  await panel.locator("#nofile:has-text('There is no file notes/none.png in the project')").waitFor();
  // A used entry that spends: the person says yes over the page first.
  await panel.locator("#spend").click();
  await page.waitForSelector(".ui-dialog :text('notes wants to spend credits')");
  await page.waitForSelector(".ui-dialog :text('omg test slow')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "plugin-panel-spend.png") });
  await page.click(".ui-dialog button:has-text('Cancel')");
  await panel.locator("#spent:has-text('The person said no')").waitFor();
  await panel.locator("#spend").click();
  await page.click(".ui-dialog button:has-text('Allow')");
  await panel.locator("#spent:has-text('Done after 1 ms')").waitFor();
  // Its first use of the person's AI asks, once.
  await panel.locator("#ask").click();
  await page.waitForSelector(".ui-dialog :text('Let notes use your AI?')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "plugin-panel-ai.png") });
  await page.click(".ui-dialog button:has-text('Allow')");
  await panel.locator("#answer:has-text('Fake answer: name a level')").waitFor();
  await panel.locator("#answer").evaluate((element) => (element.textContent = ""));
  await panel.locator("#ask").click();
  await panel.locator("#answer:has-text('Fake answer: name a level')").waitFor();
  if (await page.isVisible(".ui-dialog")) throw new Error("Using the AI asked again");
  if (!omg(["plugin", "ai", "notes"]).includes("may use your AI")) throw new Error("Allowing the AI wasn't kept");
  await page.screenshot({ path: path.join(out, "plugin-panel.png") });
  // The desktop shell's Edit › Undo (`omg-edit`) undoes typing in the panel's own field.
  await panel.locator("#note").pressSequentially("abc");
  await page.evaluate(`dispatchEvent(new CustomEvent("omg-edit", { cancelable: true, detail: "undo" }))`);
  for (let tries = 0; tries < 20 && (await panel.locator("#note").inputValue()) === "abc"; tries++) await page.waitForTimeout(100);
  if ((await panel.locator("#note").inputValue()) === "abc") throw new Error("Edit › Undo didn't reach the panel's field");
  // Its page in Plugins: Settings has the switch, on, beside its key.
  const fromPanel = page.url();
  await page.goto(new URL("/plugins/notes", fromPanel).href);
  await page.click(".plugin-main [role=tab]:has-text('Settings')");
  await page.waitForSelector(".plugin-settings [role=switch][aria-checked=true]");
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugin-settings-ai-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.click(".plugin-settings [role=switch]");
  await page.waitForSelector(".plugin-settings [role=switch][aria-checked=false]");
  if (!omg(["plugin", "ai", "notes"]).includes("asks before")) throw new Error("Turning the AI off wasn't kept");
  await page.goto(fromPanel);
  step("Plugins: a plugin's panel opens from +, loads its own files, keeps values, says what it shows (omg panels) and hears jobs finish; runs its own entry in the project and the entries it uses, asks before one spends and once before it uses the person's AI, can't call others, and shows the project's pictures; Edit › Undo undoes typing in it; its page's Settings turn the AI off again");
  // Working on a plugin: `omg plugin new` with a panel, linked with `omg plugin dev`; saving its page shows it anew.
  omg(["plugin", "new", "tinter", "--page"]);
  omg(["plugin", "dev", "tinter", "--yes"]);
  await openPanel(page, "Tinter");
  const tinter = page.frameLocator("iframe.plugin-panel[title=tinter]");
  // The page's components are defined (the status has its role) before the button is clicked.
  await tinter.locator("#said[role=status]").waitFor();
  // The button inside: the element is as wide as the section.
  await tinter.getByRole("button", { name: "Say hello" }).click();
  await tinter.locator("#said:has-text('Hello, Ada!')").waitFor();
  // Its script, saved again with the page as it was, comes in a new frame, which shows the greeting it kept.
  const tinterScript = path.join(work, "tinter", "pages", "panel.js");
  writeFileSync(tinterScript, `${readFileSync(tinterScript, "utf8")}document.body.dataset.saved = "again";\n`);
  await tinter.locator("body[data-saved=again] #said:has-text('Hello, Ada!')").waitFor();
  if (!omg(["panels"], path.join(work, "my-game-2")).includes("Tinter (tinter/panel): Hello, Ada!")) throw new Error(`omg panels says ${omg(["panels"], path.join(work, "my-game-2"))}`);
  const tinterPage = path.join(work, "tinter", "pages", "panel.html");
  // `omg plugin shot`: the page drawn as OhMyGame shows it, light and dark, with what went wrong on it. Run in a
  // project, the pictures go in the project and its calls run there.
  const shot = JSON.parse(omg(["plugin", "shot", "tinter", "--width", "420", "--json"], path.join(work, "first"))).result.data;
  if (shot.files.length !== 2 || !shot.files.every((file: string) => file.startsWith(path.join(realpathSync(path.join(work, "first")), ".ohmygame", "shots")) && existsSync(file)) || shot.problems.length)
    throw new Error(`omg plugin shot: ${JSON.stringify(shot)}`);
  writeFileSync(tinterPage, readFileSync(tinterPage, "utf8").replace("<body>", "<body data-broken>").replace("</body>", `<script>parent.postMessage({ omg: "call", id: "x", entry: "openai_image" }, "*"); missing();</script></body>`));
  await tinter.locator("body[data-broken]").waitFor();
  const broken = JSON.parse(omg(["plugin", "shot", "tinter", "--appearance", "dark", "--json"])).result.data;
  if (broken.files.length !== 1 || !broken.problems.some((line: string) => line.includes("missing is not defined")) || !broken.problems.some((line: string) => line.includes("openai_image failed")))
    throw new Error(`omg plugin shot on a broken page: ${JSON.stringify(broken)}`);
  omg(["plugin", "remove", "tinter", "--yes"]);
  step("Plugins: a plugin made with omg plugin new and linked with omg plugin dev shows its panel, which keeps its greeting, says it for agents and shows anew when its script is saved; omg plugin shot draws it light and dark and reports its script errors and refused calls");
  // A plugin project, from Plugins › Mine's Create with AI: its own page opens as a first-class Dock panel in front
  // (auto-linked out of the box), beside the Plugin overview panel where its command runs from a schema form, Stop
  // using / Use toggles dev linking, Check passes, and Publish asks to sign in to GitHub first.
  const beforePluginProject = page.url();
  await page.goto(new URL("/plugins", page.url()).href);
  await page.click("[role=tab]:has-text('Mine')");
  // No plugin of this person's yet: Mine says so, with Create with AI.
  await page.click("main button:has-text('Create with AI')");
  await page.frameLocator(".plugin-preview-frame iframe.plugin-panel").locator("#said[role=status]").waitFor();
  await page.screenshot({ path: path.join(out, "plugin-project-new.png") });
  await openPanel(page, "Plugin");
  await page.waitForSelector(".plugin-builder .plugin-head h1");
  await page.waitForSelector(".plugin-builder :text('In use')");
  await page.click(".plugin-builder button:has-text('Stop using')");
  await page.waitForSelector(".plugin-builder :text('Not in use')");
  await page.click(".plugin-builder button:has-text('Use')");
  await page.waitForSelector(".plugin-builder :text('In use')");
  await page.click(".plugin-builder-command button:has-text('Try')");
  await page.fill(".plugin-builder-form input", "Ada");
  await page.click(".plugin-builder-form button:has-text('Run')");
  await page.waitForSelector(".plugin-builder-answer :text('Hello, Ada!')");
  await page.click(".plugin-builder button:has-text('Check')");
  await page.waitForSelector(".plugin-builder :text('Check passed')");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugin-project-${scheme}.png`) });
  }
  await page.click(".plugin-builder-pages button:has-text('Open panel')");
  await page.waitForSelector("[role=tab][aria-selected=true]:has-text('My Plugin')");
  await page.frameLocator(".plugin-preview-frame iframe.plugin-panel").locator("#said[role=status]").waitFor();
  await openPanel(page, "Plugin");
  await page.click(".plugin-builder button:has-text('Publish')");
  await page.waitForSelector(".ui-dialog :text('Sign in with GitHub')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "plugin-project-publish.png") });
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "plugin-project-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  const pluginName = JSON.parse(omg(["plugin", "list", "--json"])).result.data.plugins.find((each: { dev?: boolean }) => each.dev).name as string;
  omg(["plugin", "remove", pluginName, "--yes"]);
  await page.goto(beforePluginProject);
  step("A plugin project from Plugins › Mine opens on its first-class Dock page preview beside the Plugin panel: auto-linked, its command runs from a form, Stop using / Use toggles linking, Check passes, and Publish asks to sign in (dark, light, phone)");

  {
    // Mine, as OhMyGame's: the plugin project just made (showing its manifest title & description even while unlinked),
    // and Create with AI. Try it: a plugin's request goes into a new chat's box in the project picked, not sent.
    await page.goto(new URL("/plugins", page.url()).href);
    await page.click("[role=tab]:has-text('Mine')");
    await page.waitForSelector(".plugins-mine .plugin-card:has-text('My Plugin'):has-text('What My Plugin does')");
    await page.waitForSelector(".plugins-mine button:has-text('Create with AI')");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `plugins-mine-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    omg(["plugin", "add", path.join(root, "plugins", "pixel-sprites"), "--yes"]);
    const tried = "Find pixel sprites for a sword, a shield and a potion and add them to the project.";
    await page.goto(new URL("/plugins/pixel-sprites", page.url()).href);
    await page.waitForSelector(`.plugin-prompt:has-text('${tried}')`);
    // What it adds besides its commands: its panel, with where it shows.
    await page.waitForSelector(".plugin-store-adds li:has-text('Panel'):has-text('Add it with + in a project')");
    await page.click(".plugin-head-actions button:has-text('Try now')");
    await page.waitForSelector(".ui-dialog .plugin-try-project:has-text('second')");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `plugin-try-${scheme}.png`) });
    }
    await page.click(".ui-dialog .plugin-try-project:has-text('second')");
    await page.waitForURL(/\/p\/my-game-2$/);
    const box = page.locator(".dock-area-left textarea[aria-label=Message]");
    for (let tries = 0; tries < 50 && (await box.inputValue()) !== tried; tries++) await page.waitForTimeout(100);
    if ((await box.inputValue()) !== tried) throw new Error(`The box has "${await box.inputValue()}", not the plugin's request`);
    if (await page.locator(".dock-area-left .assistant-message").count()) throw new Error("Try it didn't open a new chat");
    await page.screenshot({ path: path.join(out, "plugin-try-project.png") });
    await box.fill("");
    {
      // New project: one made and opened with the request in its box; it has no design document yet, so the Design
      // panel offers to have one written.
      await page.goto(new URL("/plugins/pixel-sprites", page.url()).href);
      await page.click(".plugin-head-actions button:has-text('Try now')");
      await page.click(".ui-dialog button:has-text('New project')");
      await page.waitForURL(/\/p\/[^/?]+\?/);
      const made = decodeURIComponent(new URL(page.url()).pathname.split("/").pop()!);
      if (made === "my-game-2") throw new Error("New project opened an existing project");
      const fresh = page.locator(".dock-area-left textarea[aria-label=Message]");
      for (let tries = 0; tries < 50 && (await fresh.inputValue()) !== tried; tries++) await page.waitForTimeout(100);
      if ((await fresh.inputValue()) !== tried) throw new Error(`The new project's box has "${await fresh.inputValue()}", not the plugin's request`);
      await fresh.fill("");
      // The last layout used was the plugin project's: a game doesn't take it.
      const tabs = await page.locator(".dock-area-center [role=tab]").allInnerTexts();
      if (tabs.map((each) => each.trim()).join() !== "Game,Canvas") throw new Error(`The new game opened with ${tabs.join(", ") || "no panels"}, not Game and Canvas`);
      await openPanel(page, "Design");
      await page.waitForSelector("button:has-text('Ask the agent to write one') >> visible=true");
      for (const scheme of ["dark", "light"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(out, `design-empty-${scheme}.png`) });
      }
      const listed = JSON.parse(omg(["project", "list", "--json"])) as { result: { data: { projects: { root: string }[] } } };
      omg(["project", "forget", listed.result.data.projects.find((each) => each.root.endsWith(`/${made}`))!.root]);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(new URL("/plugins/pixel-sprites", page.url()).href);
    await page.waitForSelector(`.plugin-prompt:has-text('${tried}') >> visible=true`);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "plugin-try-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    omg(["plugin", "remove", "pixel-sprites", "--yes"]);
    await page.goto(beforePluginProject);
    step("Plugins: Mine lists the plugin project with Create with AI; a plugin lists the panel and asset source it adds; Try it puts a plugin's request in a new chat's box in the project picked or a new one, whose Design panel offers to have a document written (light, dark, phone)");
  }
  {
    // An agent that can't answer yet (here Claude Code signed out; Pi without a model shows the same notice): the
    // box says what to do above it and keeps what was typed; signing in (seen on coming back to the window) lets it go.
    const before = page.url();
    // A project of its own, so the chats later steps use stay as they are; its chat is Claude Code's.
    omg(["new", "signed-out", "--kind", "web"]);
    omg(["config", "set", "chat.agent", "claude", "--yes"]);
    await page.goto(new URL("/p/signed-out", page.url()).href);
    const box = page.locator(".dock-area-left textarea[aria-label=Message]");
    const sendButton = page.locator(".dock-area-left .send-button");
    // Claude Code signs out: the turn says how to sign in, once, and the box shows its command.
    writeFileSync(path.join(work, "claude-signed-out"), "");
    await box.fill("hello there");
    await sendButton.click();
    await page.waitForSelector(".chat-agent-setup:has-text('claude auth login')").catch(async (cause: unknown) => {
      await page.screenshot({ path: path.join(out, "agent-setup-failed.png") });
      throw new Error(`No sign-in notice; the chat says: ${(await page.locator(".dock-area-left").innerText()).slice(-600)}`, { cause });
    });
    // The turn ends on one card saying so, which points at the notice above the box; not Claude Code's own words.
    const notes = await page.locator(".dock-area-left .agent-error-card").allInnerTexts();
    if (notes.filter((note) => note.includes("The agent isn't signed in")).length !== 1 || (await page.locator(".dock-area-left :text('Please run /login')").count())) throw new Error(`The signed-out turn said: ${notes.join(" | ")}`);
    await box.fill("hello again");
    if (await sendButton.isEnabled()) throw new Error("Signed-out Claude Code can still send");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `agent-setup-signed-out-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "agent-setup-signed-out-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    // Signed in in a terminal: coming back to the window asks again (a signed-out answer is kept 5 seconds).
    rmSync(path.join(work, "claude-signed-out"));
    await page.waitForTimeout(5500);
    await page.evaluate("dispatchEvent(new Event('focus'))");
    await page.waitForSelector(".chat-agent-setup", { state: "detached" });
    if ((await box.inputValue()) !== "hello again" || !(await sendButton.isEnabled())) throw new Error("After signing in the box lost its words or can't send");
    await box.fill("");
    omg(["config", "unset", "chat.agent", "--yes"]);
    await page.goto(before);
    omg(["project", "forget", path.join(work, "signed-out")]);
    step("An agent that can't answer yet: signed-out Claude Code says what to do above the box, which keeps the words and sends once signed in (light, dark, phone)");
  }
  {
    // A project's folder deleted while it is open: coming back to the window, the page says so once, with the path,
    // and removing it from the list goes back to Projects.
    const before = page.url();
    omg(["new", "deleted", "--kind", "web"]);
    await page.goto(new URL("/p/deleted", page.url()).href);
    await page.waitForSelector(".dock-area-left textarea[aria-label=Message]");
    rmSync(path.join(work, "deleted"), { recursive: true });
    await page.evaluate("dispatchEvent(new Event('focus'))");
    await page.waitForSelector(".ui-empty:has-text(\"This project's folder is gone\")");
    // Also nothing else, such as a toast from a panel's reload that failed as the folder went.
    await page.waitForTimeout(1000);
    if (!(await page.locator(".project-gone-path").innerText()).endsWith("deleted") || (await page.locator(":text('No such folder')").count()))
      throw new Error(`The gone project's page doesn't say it once, with its path: ${String(await page.evaluate("document.body.innerText")).slice(-500)}`);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `project-folder-gone-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "project-folder-gone-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.click("button:has-text('Remove from list')");
    await page.waitForURL(/\/projects$/);
    if (JSON.parse(omg(["project", "list", "--json"])).result.data.projects.some((each: { name: string }) => each.name === "deleted")) throw new Error("Remove from list left the project listed");
    await page.goto(before);
    step("A project's folder deleted while open: one notice with its path; Remove from list goes back to Projects (light, dark, phone)");
  }
  {
    // The keyboard alone: Tab goes round each main page, every stop has a name and shows that it has focus (on itself,
    // a box holding it, or a part of it such as a card's cover). A dialog opened from a menu gives focus back on closing.
    const before = page.url();
    const RING = `(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const ring = (node) => { const s = getComputedStyle(node); return (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none"; };
      let shown = ring(el) || [...el.querySelectorAll("*")].some(ring);
      for (let up = el.parentElement, i = 0; !shown && up && i < 3; up = up.parentElement, i++) shown = up.matches(":focus-within") && ring(up);
      return { where: el.tagName.toLowerCase() + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/ +/)[0] : ""), shown };
    })()`;
    const problems: string[] = [];
    const routes = ["/", "/projects", "/p/my-game", "/plugins", "/skills", "/community", ...["general", "appearance", "agents", "providers", "search", "mcp", "network", "account", "about"].map((section) => `/settings/${section}`)];
    for (const route of routes) {
      await page.goto(new URL(route, page.url()).href);
      // The project page's rail may be hidden (it was on a phone): there only the page's own controls take Tab.
      // Settings shows its own sections instead of the sidebar.
      await page.waitForSelector("nav.sidebar, nav.settings-nav", { state: "attached" });
      await page.waitForTimeout(800);
      const seen = new Set<string>();
      for (let presses = 0; presses < 150; presses++) {
        await page.keyboard.press("Tab");
        const stop = (await page.evaluate(RING)) as { where: string; shown: boolean } | null;
        // The game's own page takes the keyboard from here.
        if (!stop || stop.where.startsWith("iframe")) break;
        const head = ((await page.locator(":focus").first().ariaSnapshot({ timeout: 2000 }).catch(() => "")).split("\n")[0] ?? "").trim();
        if (seen.has(head + stop.where)) break;
        seen.add(head + stop.where);
        // A name with a colon in it is quoted whole: - 'button "Name: more"':
        if (!/^- '?[\w-]+ "[^"]+"/.test(head) && !/^- (textbox|combobox|searchbox|slider|checkbox|switch|radio)\b/.test(head)) problems.push(`${route}: ${stop.where} has no name (${head})`);
        if (!stop.shown) problems.push(`${route}: ${stop.where} (${head}) shows no focus`);
      }
      if (seen.size < 5) problems.push(`${route}: Tab reached only ${seen.size} places`);
    }
    if (problems.length) throw new Error(`Keyboard: ${problems.join("; ")}`);
    // From a card's menu by keyboard: Rename opens with its name selected; Escape gives focus back to the card's button.
    await page.goto(new URL("/projects", page.url()).href);
    const actions = page.locator(".project-card:has-text('Untitled Project') .project-card-actions button").first();
    await actions.focus();
    await page.keyboard.press("Enter");
    await page.locator("[role=menuitem]:has-text('Project settings')").focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector(".ui-dialog input:focus");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".ui-dialog", { state: "detached" });
    // Given back as the dialog's effects end, just after it leaves the page.
    await page
      .waitForFunction("document.activeElement?.matches('.project-card-actions button') && document.activeElement.closest('.project-card')?.innerText.includes('Untitled Project')", undefined, { timeout: 2000 })
      .catch(async () => {
        throw new Error(`Closing Rename didn't give focus back to the card's menu button, but to ${String(await page.evaluate("document.activeElement?.outerHTML.slice(0, 200)"))}`);
      });
    await page.goto(before);
    step("Keyboard: Tab reaches every main page's controls, each named and showing focus; a dialog from a menu gives focus back");
  }
  // A TapTap Maker game: the TapTap Maker panel's steps (Maker's fake CLI where prepare puts the real one, signed in),
  // connecting, the preview in Maker Runtime's window; the Game tab says it runs there and opens the panel.
  const beforeMaker = page.url();
  omg(["plugin", "add", path.join(root, "plugins", "taptap-maker"), "--yes"]);
  const makerCli = path.join(work, "home", "plugin-data", "taptap-maker", "tools", "node_modules", "@taptap", "maker");
  mkdirSync(path.join(makerCli, "bin"), { recursive: true });
  writeFileSync(path.join(makerCli, "package.json"), JSON.stringify({ name: "@taptap/maker", version: "0.0.39", type: "module" }));
  writeFileSync(path.join(makerCli, "bin", "taptap-maker"), readFileSync(path.join(root, "test/fixtures/fake-maker.mjs")));
  mkdirSync(path.join(work, "home", "plugin-data", "taptap-maker", "python", "bin"), { recursive: true });
  writeFileSync(path.join(work, "home", "plugin-data", "taptap-maker", "python", "bin", "python"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(env.FAKE_MAKER_STATE!, { recursive: true });
  writeFileSync(path.join(env.FAKE_MAKER_STATE!, "signed-in"), "");
  omg(["new", "lantern", "--kind", "general"]);
  await page.goto(new URL("/p/lantern", page.url()).href);
  await openPanel(page, "TapTap Maker");
  const makerPanel = page.frameLocator("iframe.plugin-panel[title=taptap-maker]");
  await makerPanel.locator("omg-step[state=current]:has-text('Create or connect a Maker project')").waitFor();
  await makerPanel.locator("omg-select option:has-text('Lantern')").first().waitFor({ state: "attached" });
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await makerPanel.locator("omg-step[state=current]").waitFor();
    await page.screenshot({ path: path.join(out, `maker-setup-${scheme}.png`) });
  }
  await makerPanel.locator("omg-button[data-key=connect]").click();
  await makerPanel.locator("omg-badge:has-text('Stopped')").waitFor();
  await makerPanel.locator("omg-button[data-key=start]").click();
  await makerPanel.locator("omg-badge:has-text('Running')").waitFor();
  await makerPanel.locator("omg-button[data-key=logs]").click();
  await makerPanel.locator("omg-log:has-text('main.lua loaded')").waitFor();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await makerPanel.locator("omg-badge:has-text('Running')").waitFor();
    await page.screenshot({ path: path.join(out, `maker-panel-${scheme}.png`) });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("tab", { name: "TapTap Maker", exact: true }).click();
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(out, "maker-panel-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  // Opened again, it is a Maker game: the Game tab says where it runs.
  await page.reload();
  await openPanel(page, "Game");
  await page.waitForSelector(".viewer-pane :text('Runs in its own window')");
  if (await page.locator("header button:has-text('Publish')").count()) throw new Error("A TapTap Maker game offers Next's Publish");
  await page.screenshot({ path: path.join(out, "maker-game.png") });
  await page.click(".viewer-pane button:has-text('Open TapTap Maker')");
  await page.frameLocator("iframe.plugin-panel[title=taptap-maker]").locator("omg-badge:has-text('Running')").waitFor();
  omg(["taptap-maker", "preview", "stop"], path.join(work, "lantern"));
  omg(["plugin", "remove", "taptap-maker", "--yes"]);
  await page.goto(beforeMaker);
  step("TapTap Maker: its panel goes through its steps to connect a Maker project, then starts the game in Maker Runtime and shows its logs; the Game tab says it runs there and opens the panel (dark, light, phone)");
  // Its other pages show where they say: in the sidebar, in Settings and on Home.
  await page.click(".project-rail .sidebar-brand");
  await page.click(".sidebar a:has-text('Notes board')");
  await page.waitForURL(/\/plugin\/notes\/board$/);
  await page.frameLocator(".plugin-page-whole iframe.plugin-panel").locator("#said:has-text('Hello from the notes plugin')").waitFor();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `plugin-sidebar-page-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(out, "plugin-sidebar-page-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.click(".sidebar a[href='/']");
  await page.frameLocator(".home-plugin-card iframe.plugin-panel").locator("#said:has-text('Hello from the notes plugin')").waitFor();
  await page.locator(".home-plugin h2:has-text(\"Today's notes\")").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(out, "plugin-home-card.png") });
  await page.goto(new URL("/settings/general", page.url()).href);
  await page.click(".settings-nav-item:has-text('Notes')");
  await page.waitForURL(/\/settings\/plugin:notes:options$/);
  const kit = page.frameLocator(".plugin-settings-page iframe.plugin-panel");
  await kit.locator("omg-command-button").click();
  // What the entry says while it runs shows beside the button.
  await kit.locator("omg-command-button [part=progress]:has-text('Waving')").waitFor();
  await kit.locator("#said:has-text('Waved from the notes plugin')").waitFor();
  // The page draws its frame again for another appearance (it is keyed by it): a click before the new one is there lands
  // in the old frame as it goes, and its result never shows. The page is light here.
  let drawn: "light" | "dark" = "light";
  for (const scheme of ["light", "dark"] as const) {
    const before = await page.locator(".plugin-settings-page iframe.plugin-panel").elementHandle();
    await page.emulateMedia({ colorScheme: scheme });
    if (scheme !== drawn) await page.waitForFunction((frame) => !frame?.isConnected, before);
    drawn = scheme;
    await kit.locator("omg-empty").waitFor();
    await kit.locator("omg-command-button").click();
    await kit.locator("#said:has-text('Waved from the notes plugin')").waitFor();
    await kit.locator("omg-command-button:not([busy])").waitFor();
    await page.screenshot({ path: path.join(out, `plugin-settings-page-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(back);
  step("Plugins: its pages show where its manifest puts them: a whole page in the sidebar, a Settings section (built from OhMyGame's page components, a command button running its entry and showing its progress), a Home card");

  // The sidebar as kept: Community hidden from its own menu; in Settings shown again, Notes board dragged to the top
  // and Projects moved down by keyboard. It stays after a reload, and Reset puts the usual order back.
  const sidebarIds = async () => (await Promise.all((await page.locator(".sidebar [data-sidebar-entry]").all()).map((link) => link.getAttribute("data-sidebar-entry")))).join(",");
  await page.click(".project-rail .sidebar-brand");
  await page.click(".sidebar a[href='/community']", { button: "right" });
  await page.click(".ui-popover-menu >> text=Hide from sidebar");
  await page.locator(".sidebar a[href='/community']").waitFor({ state: "detached" });
  if (omg(["config", "get", "ui.sidebar"]) !== "home,projects,-community,skills,plugins,plugin:notes:board") throw new Error(`Hiding kept ${omg(["config", "get", "ui.sidebar"])}`);
  await page.click(".sidebar [data-sidebar-entry=home]", { button: "right" });
  await page.click(".ui-popover-menu >> text=Customize sidebar");
  await page.waitForURL(/\/settings\/appearance$/);
  const order = page.locator(".sidebar-order");
  await order.locator("[role=switch][aria-label='Show Community in the sidebar'][aria-checked=false]").click();
  await order.locator("[role=switch][aria-label='Show Community in the sidebar'][aria-checked=true]").waitFor();
  await order.locator(".sidebar-order-row:has-text('Notes board')").dragTo(order.locator(".sidebar-order-row:has-text('Home')"));
  await order.locator(".sidebar-order-row").first().filter({ hasText: "Notes board" }).waitFor();
  await order.locator(".sidebar-order-row:has-text('Projects')").focus();
  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction(`[...document.querySelectorAll(".sidebar-order-row strong")].map((row) => row.textContent).join("|") === "Notes board|Home|Community|Projects|Skills|Plugins"`);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await order.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `sidebar-order-${scheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(new URL("/", page.url()).href);
  await page.reload();
  await page.locator(".sidebar [data-sidebar-entry='plugin:notes:board']").waitFor();
  if ((await sidebarIds()) !== "plugin:notes:board,home,community,projects,skills,plugins") throw new Error(`The sidebar shows ${await sidebarIds()}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(out, "sidebar-order-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(new URL("/settings/appearance", page.url()).href);
  await page.click(".settings-group:has(.sidebar-order) button:has-text('Reset')");
  await page.locator(".settings-group:has(.sidebar-order) button:has-text('Reset')").waitFor({ state: "detached" });
  await page.goto(new URL("/", page.url()).href);
  await page.locator(".sidebar [data-sidebar-entry='plugin:notes:board']").waitFor();
  if ((await sidebarIds()) !== "home,projects,community,skills,plugins,plugin:notes:board") throw new Error(`Reset left ${await sidebarIds()}`);
  // Quick access, as OhMyGame's: its menu picks how many projects it lists, its heading folds it; both stay.
  const quick = page.locator(".sidebar-recent");
  const listed = () => quick.locator(".sidebar-project-list > *").count();
  const quickCount = await listed();
  await quick.hover();
  await quick.locator("button[aria-label='Quick access options']").click();
  await page.screenshot({ path: path.join(out, "quick-access-menu.png") });
  await page.click(".ui-popover-menu >> text=5 projects");
  if (quickCount > 5) await page.waitForFunction("document.querySelectorAll('.sidebar-recent .sidebar-project-list > *').length === 5");
  await quick.locator("button.sidebar-label-fold").click();
  await quick.locator(".sidebar-project-list").waitFor({ state: "detached" });
  await page.reload();
  await page.locator(".sidebar-recent.is-folded button.sidebar-label-fold[aria-expanded=false]").waitFor();
  // Home's templates, read anew after the reload, fill their two rows once their shapes have shown.
  await page.waitForFunction("document.querySelectorAll('.home-examples .example-card:not(.example-card-skeleton)').length === 8", undefined, { timeout: 5000 }).catch(async () => {
    throw new Error(`Home shows ${await page.locator(".home-examples .example-card:not(.example-card-skeleton)").count()} templates after a reload`);
  });
  await page.screenshot({ path: path.join(out, "quick-access-folded.png") });
  await page.click(".sidebar-recent button.sidebar-label-fold");
  await quick.hover();
  await quick.locator("button[aria-label='Quick access options']").click();
  await page.click(`.ui-popover-menu >> text=/^All/`);
  await page.waitForFunction(`document.querySelectorAll('.sidebar-recent .sidebar-project-list > *').length === ${quickCount}`);
  await page.goto(back);
  // Project rail: hovering an icon opens its right-side conversation popover; pinning and vertical pointer drag reorder persist across reloads.
  await page.waitForSelector(".project-rail .sidebar-app.is-active");
  const railLinks = page.locator(".project-rail [data-project-root]");
  if ((await railLinks.count()) >= 2) {
    const secondIcon = railLinks.nth(1);
    const secondName = (await secondIcon.getAttribute("aria-label"))!;
    await secondIcon.hover();
    await page.locator(`.rail-project-popover .rail-popover-title:text-is(${JSON.stringify(secondName)})`).waitFor();
    await page.locator(".rail-project-popover .rail-popover-pin").click();
    await page.locator(".project-rail .sidebar-project-divider").waitFor();
    if ((await railLinks.first().getAttribute("aria-label")) !== secondName) throw new Error(`Pin didn't move ${secondName} to the top of the rail`);
    await page.reload();
    await page.locator(".project-rail .sidebar-project-divider").waitFor();
    if ((await railLinks.first().getAttribute("aria-label")) !== secondName) throw new Error(`Pinned project ${secondName} didn't stay after reload`);
    // Drag the second item above the pinned first item to auto-pin and reorder it first, then clean up both pins.
    const fromBox = (await railLinks.nth(1).boundingBox())!;
    const toBox = (await railLinks.first().boundingBox())!;
    const draggedName = (await railLinks.nth(1).getAttribute("aria-label"))!;
    await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + 4, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(`document.querySelector('.project-rail [data-project-root]')?.getAttribute('aria-label') === ${JSON.stringify(draggedName)}`);
    for (const pinnedName of [draggedName, secondName]) {
      await page.locator(`.project-rail .sidebar-app[aria-label=${JSON.stringify(pinnedName)}]`).click({ button: "right" });
      await page.click(".ui-popover-menu [role=menuitem]:has-text('Unpin')");
    }
    await page.locator(".project-rail .sidebar-project-divider").waitFor({ state: "detached" });
  }
  step("Sidebar: an entry hides from its menu; Settings shows it again and orders them by dragging or Alt+arrows; kept after a reload, and Reset puts them back; Quick access folds and lists as many projects as picked; project rail hover chats, pinning and vertical drag reorder persist (dark, light, phone)");

  // Skills, from the fake market: Discover lists dash and the collection Arcade kit; dash goes in for every project,
  // the collection into this project; Installed shows a Skill's SKILL.md and files. A chat saves a Skill, which its
  // row makes one for every project and opens on the Skills page, where Remove takes it out.
  const here = decodeURIComponent(new URL(back).pathname.split("/").pop()!);
  const hereRoot = realpathSync(path.join(work, here));
  const hereTitle = (JSON.parse(readFileSync(path.join(hereRoot, "ohmygame.json"), "utf8")).title as string | undefined) ?? here;
  const shoot = async (name: string) => {
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${name}-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${name}-phone.png`) });
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  await page.click(".project-rail .sidebar-brand");
  await page.click(".sidebar a[href='/skills']");
  await page.locator(".skills-card:has-text('Arcade kit'):has-text('2 Skills')").waitFor();
  await page.locator(".skills-card:has-text('dash')").waitFor();
  await shoot("skills-discover");
  await page.click(".skills-card:has-text('dash')");
  await page.locator("[role=dialog] :text('Adds a quick dash with a short cooldown.')").first().waitFor();
  await page.click("[role=dialog] button:has-text('Install')");
  await page.click(".ui-popover-menu >> text=All projects");
  await page.locator(".skill-page h1:has-text('dash')").waitFor();
  if (!existsSync(path.join(work, "home/skills/dash/SKILL.md"))) throw new Error("dash didn't install for every project");
  await page.click(".skill-page [role=tab]:has-text('Files')");
  await page.locator(".skill-page :text('SKILL.md')").first().waitFor();
  await page.click(".skill-page [role=tab]:has-text('About')");
  await page.locator(".skill-page :text('Adds a quick dash with a short cooldown.')").first().waitFor();
  await shoot("skills-installed");
  await page.click("[role=tab]:has-text('Discover')");
  await page.click(".skills-card:has-text('Arcade kit')");
  await page.click("[role=dialog] button:has-text('Install collection')");
  await page.click(`.ui-popover-menu >> text=${hereTitle}`);
  await page.locator(".skill-page h1:has-text('juice')").waitFor();
  for (const name of ["juice", "feel"]) if (!existsSync(path.join(hereRoot, ".agents/skills", name, "SKILL.md"))) throw new Error(`The collection didn't put ${name} in ${here}`);
  await page.locator(`.installed-plugin-name:has-text('feel')`).first().waitFor();
  // Add is a menu, as OhMyGame's: from GitHub, from this computer, or Make with AI, a chat asking for one in the
  // project picked.
  await page.click(".skills-toolbar button:has-text('Add')");
  await page.click("[role=menuitem]:has-text('From GitHub')");
  await page.locator(".ui-dialog input[placeholder='https://github.com/owner/repo']").waitFor();
  await page.keyboard.press("Escape");
  await page.click(".skills-toolbar button:has-text('Add')");
  await page.click("[role=menuitem]:has-text('Make with AI')");
  await page.click(`.plugin-try-project:has-text('${hereTitle}')`);
  await page.locator(".composer-context:has-text('Make a Skill')").waitFor();
  await page.locator("textarea[aria-label=Message][placeholder='What should the Skill teach the agent?']").waitFor();
  // A new chat starts on its agent's model chosen last, named before its menu opens.
  const remembered = String(await page.evaluate(`(() => { const last = JSON.parse(localStorage.getItem("ohmygame:model-recents") ?? "[]").find((entry) => entry.agent === "fake"); const list = JSON.parse(localStorage.getItem("ohmygame:agent-models") ?? "{}")[last?.agent] ?? []; return list.find((model) => model.id === last?.id)?.title ?? ""; })()`));
  if (!remembered || !(await page.locator(".model-selector-name").innerText()).includes(remembered)) throw new Error(`A new chat didn't start on the agent's model chosen last (${remembered})`);
  step("Skills: Discover lists the market's Skills and collections; one installs for every project, a collection (with what it links to) into a project; Installed shows a Skill's SKILL.md and files; Add offers GitHub, this computer and Make with AI, which opens a chat asking for one (dark, light, phone)");

  await page.goto(back);
  await page.fill(field, "/");
  await page.click("#chat-commands [role=option]:has-text('/save-skill')");
  await page.locator(`textarea[aria-label=Message][placeholder='Add what matters, or just send']`).waitFor();
  await page.press(field, "Enter");
  await page.locator(".chat-skill-saved:has-text('Saved the Skill level-tips')").waitFor();
  if (!existsSync(path.join(hereRoot, ".agents/skills/level-tips/SKILL.md"))) throw new Error("Saving didn't leave level-tips in the project");
  await page.locator(".chat-skill-saved").scrollIntoViewIfNeeded();
  await shoot("chat-skill-saved");
  await page.click(".chat-skill-saved button:has-text('Use in all projects')");
  await page.locator(".chat-skill-saved:has-text('level-tips is for all projects now')").waitFor();
  if (!existsSync(path.join(work, "home/skills/level-tips/SKILL.md")) || existsSync(path.join(hereRoot, ".agents/skills/level-tips"))) throw new Error("level-tips didn't move to every project");
  await page.click(".chat-skill-saved button:has-text('View')");
  await page.waitForURL(/\/skills\?/);
  await page.locator(".skill-page h1:has-text('level-tips')").waitFor();
  await page.click("[aria-label='More for level-tips']");
  await page.click(".ui-popover-menu >> text=Remove");
  await page.click("[role=dialog] button:has-text('Remove')");
  await page.locator(".installed-plugin-name:has-text('level-tips')").waitFor({ state: "detached" });
  if (existsSync(path.join(work, "home/skills/level-tips"))) throw new Error("Remove left level-tips");
  await page.goto(back);
  step("Skills: Save as Skill in a chat saves one in the project; its row makes it one for all projects and opens it on the Skills page, where Remove takes it out (dark, light, phone)");

  const slow = spawn(omgBinary, ["test", "slow", "8000"], { cwd: work, env, stdio: "ignore" });
  await page.click(".project-rail .sidebar-brand");
  await page.click(".sidebar a[href='/projects']");
  await page.waitForSelector("text=1 generating", { timeout: 5000 });
  await page.screenshot({ path: path.join(out, "generating.png") });
  await page.waitForSelector("text=1 generating", { state: "detached", timeout: 15_000 });
  slow.kill();
  step("a paid job shows as generating, then goes");

  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    // Colours ease into the new scheme (ui/tokens.css): shoot after.
    await page.waitForTimeout(300);
    await page.click(".sidebar-account");
    await page.click("[role=menuitem]:has-text('Sign in')");
    await page.waitForSelector("text=Continue with GitHub");
    await page.screenshot({ path: path.join(out, `sign-in-${scheme}.png`) });
    await page.fill("input[type=email]", "pat@example.com");
    await page.click("button:has-text('Send code')");
    await page.fill(".sign-in-email input", "000000");
    await page.click("form button:has-text('Sign in')");
    await page.waitForSelector("text=That code is wrong or has expired.");
    if (!(await page.isEnabled("form button:has-text('Sign in')"))) throw new Error("Sign in stays disabled after a wrong code");
    await page.screenshot({ path: path.join(out, `sign-in-code-${scheme}.png`) });
    await page.fill(".sign-in-email input", "123456");
    await page.click("form button:has-text('Sign in')");
    await page.click(".sidebar-account:has-text('Pat Example')");
    await page.waitForSelector("[role=menuitem]:has-text('About OhMyGame')");
    await page.screenshot({ path: path.join(out, `signed-in-${scheme}.png`) });
    if (omg(["account", "status"]) !== "Signed in as Pat Example (pat@example.com).") throw new Error("The engine isn't signed in");
    // As OhMyGame: signing out is on the Account page, which the menu opens.
    await page.click("[role=menuitem]:has-text('Account')");
    await page.waitForURL(/\/settings\/account$/);
    await page.waitForSelector("text=pat@example.com");
    await page.click("button:has-text('Sign out')");
    await page.waitForSelector(".settings-account-head button:has-text('Sign in')");
    if (!omg(["account", "status"]).startsWith("Not signed in")) throw new Error("The engine is still signed in");
    await page.click(".settings-nav-back");
    await page.waitForSelector(".sidebar-account:has-text('Sign in')");
  }
  step("signing in by emailed code from the sidebar, a wrong code first, then out again (dark and light)");

  // Settings, from the account menu: a default model, then the language.
  await page.click(".sidebar-account");
  await page.click("[role=menuitem]:has-text('Settings')");
  await page.waitForURL(/\/settings$/);
  await page.click(".settings-nav-item:has-text('Providers')");
  await page.waitForURL(/\/settings\/providers$/);
  await page.click("[role=combobox][aria-label=Image]");
  // Each model with its provider's mark, as OhMyGame's.
  await page.locator("[role=option]:has-text('Codex Image'):not(:has-text('Automatic')) img.provider-mark").waitFor();
  await page.click("[role=option]:has-text('Codex Image'):not(:has-text('Automatic'))");
  for (let tries = 0; tries < 50 && !omg(["config", "get", "gen.image"]).includes("codex/codex-image"); tries++) await page.waitForTimeout(100);
  if (omg(["config", "get", "gen.image"]) !== "codex/codex-image") throw new Error("The default image model wasn't saved");
  await page.screenshot({ path: path.join(out, "settings.png") });
  await page.click("[role=combobox][aria-label=Image]");
  await page.click("[role=option]:has-text('Automatic')");
  for (let tries = 0; tries < 50 && omg(["config", "list"]).includes("gen.image = codex"); tries++) await page.waitForTimeout(100);
  step("Settings: the account menu opens them; Providers is a section of its own, where a default model is picked and put back to Automatic");
  // Providers: one list; connecting one only takes its key, which never shows again; it moves to Added and back.
  // OhMyGame's own models lead it, waiting for a sign-in.
  await page.waitForSelector(".settings-catalogue .settings-provider-row:has-text('DeepSeek')");
  await page.waitForSelector("section[aria-label=OhMyGame] .settings-provider-row:has-text('no API key needed') button:has-text('Sign in')");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `providers-${scheme}.png`), fullPage: true });
  }
  await page.click("[role=tab]:has-text('3D')");
  await page.waitForSelector(".settings-provider-row:has-text('Meshy')");
  if (await page.isVisible(".settings-provider-row:has-text('DeepSeek')")) throw new Error("The 3D filter still shows DeepSeek");
  await page.click("[role=tab]:has-text('All')");
  // Connect opens the provider's page: its key, its models once the key is set, and the way back.
  await page.click("button[aria-label='Connect DeepSeek']");
  await page.waitForURL("**/settings/providers/deepseek");
  await page.waitForSelector(".settings-detail-head h1:has-text('DeepSeek')");
  await page.waitForSelector(".provider-models[aria-label=Language] :text('once the key is set')");
  await page.fill(".settings-provider-detail input[type=password]", "sk-flow-123");
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, "providers-key.png") });
  await page.click(".settings-provider-detail button:has-text('Save')");
  await page.waitForSelector(".settings-provider-detail .settings-key-state:text-is('set')");
  if (!/^deepseek\s+set\b/m.test(omg(["provider", "list"]))) throw new Error("The DeepSeek key wasn't kept");
  if ((await page.content()).includes("sk-flow-123")) throw new Error("The page shows the key");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `provider-page-${scheme}.png`), fullPage: true });
  }
  const settingsSize = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "providers-phone.png") });
  await page.setViewportSize(settingsSize);
  await page.click(".settings-detail-head button[aria-label=Providers]");
  await page.waitForSelector("section[aria-label=Added] .settings-provider-row:has-text('DeepSeek')");
  await page.click("button[aria-label='Manage DeepSeek']");
  await page.click(".settings-provider-detail button:has-text('Clear')");
  await page.waitForSelector(".settings-provider-detail input[type=password]");
  if (!/^deepseek\s+not set\b/m.test(omg(["provider", "list"]))) throw new Error("The DeepSeek key wasn't removed");
  await page.click(".settings-detail-head button[aria-label=Providers]");
  await page.waitForSelector("button[aria-label='Connect DeepSeek']");
  step("Settings → Providers: filtered by kind; Connect opens the provider's page, where its key is set, which moves it to Added, and cleared (dark, light, phone)");

  {
    // Agents: only the ones here, then where more come from; one not installed isn't listed.
    await page.click(".settings-nav-item:has-text('Agents')");
    await page.waitForSelector("section[aria-label='On this computer'] .settings-agent-row:has-text('OpenCode')");
    if (await page.isVisible(".settings-agent-row:has-text('Antigravity CLI')")) throw new Error("Settings lists Antigravity CLI, which isn't installed");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `agents-${scheme}.png`), fullPage: true });
    }
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "agents-phone.png"), fullPage: true });
    await page.setViewportSize(size);
    // The agents that come with Next are plugins too: Discover lists them under Agents, as part of OhMyGame.
    await page.click("section[aria-label='On this computer'] .settings-row:has-text('More agents') button:has-text('Plugins')");
    await page.click(".plugins-rail-item:has-text('Agents')");
    await page.waitForSelector(".plugins-section[aria-label=Agents] .plugin-card:has-text('Antigravity CLI')");
    await page.goBack();
    await page.click(".settings-nav-item:has-text('Providers')");
    await page.waitForSelector(".settings-catalogue");
  }
  step("Settings → Agents: only the agents here, then Plugins for more, where Discover lists the ones that come with Next under Agents (dark, light, phone)");
  // A custom provider: a model on this computer, which needs no key, named with its models.
  await page.click(".settings-catalogue-head button:has-text('Custom')");
  await page.fill(".ui-dialog input >> nth=0", "Local Llama");
  await page.fill(".ui-dialog input >> nth=1", "http://127.0.0.1:11434/v1");
  await page.fill(".ui-dialog input >> nth=3", "llama-4, qwen-4");
  await page.waitForTimeout(400);
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `providers-custom-${scheme}.png`) });
  }
  await page.click(".ui-dialog button:has-text('Add')");
  await page.waitForSelector("section[aria-label=Added] .settings-provider-row:has-text('Local Llama'):has-text('Custom')");
  if (!/^local-llama\s+not set\s+Local Llama \(added: http:\/\/127\.0\.0\.1:11434\/v1\): language$/m.test(omg(["provider", "list"]))) throw new Error(`omg provider list doesn't list Local Llama:\n${omg(["provider", "list"])}`);
  await page.click("button[aria-label='Manage Local Llama']");
  await page.waitForSelector(".settings-provider-detail :text('http://127.0.0.1:11434/v1')");
  await page.waitForSelector(".provider-models[aria-label=Language] :text('llama-4')");
  await page.click(".settings-provider-detail button:has-text('Remove provider')");
  await page.waitForSelector(".settings-provider-row:has-text('Local Llama')", { state: "detached" });
  step("Settings → Providers: Custom adds a provider by its address and models, listed under Added, and removes it (dark, light)");

  // MCP connections, as OhMyGame's: by command with a variable kept as a secret, turned off and on, edited, deleted.
  await page.click(".settings-nav-item:has-text('MCP connections')");
  await page.waitForSelector(".settings-row:has-text('No connections yet')");
  await page.click(".settings-group-actions button:has-text('Add connection')");
  await page.click(".ui-dialog [role=radio]:has-text('Local command'), .ui-dialog button:has-text('Local command')");
  await page.fill(".ui-dialog .mcp-form input >> nth=0", "files");
  await page.fill(".ui-dialog .mcp-form input >> nth=1", "npx -y files-server .");
  await page.fill(".ui-dialog .mcp-form textarea", "FILES_TOKEN=flow-secret-7");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(out, `mcp-add-${scheme}.png`) });
  }
  await page.click(".ui-dialog button:has-text('Save')");
  await page.waitForSelector(".settings-row:has-text('files'):has-text('npx -y files-server .'):has-text('FILES_TOKEN saved')");
  if (!/^files {2}on {2}npx -y files-server \. {2}\(FILES_TOKEN set\)$/m.test(omg(["mcp-server", "list"]))) throw new Error(`omg mcp-server list doesn't list files:\n${omg(["mcp-server", "list"])}`);
  if ((await page.content()).includes("flow-secret-7")) throw new Error("The page shows the variable's value");
  await page.click("button[role=switch][aria-label='Use files']");
  for (let wait = 0; !/^files {2}off /m.test(omg(["mcp-server", "list"])) && wait < 30; wait++) await page.waitForTimeout(100);
  if (!/^files {2}off /m.test(omg(["mcp-server", "list"]))) throw new Error("The switch didn't turn files off");
  await page.click("button[role=switch][aria-label='Use files']");
  await page.click("button[aria-label='Edit files']");
  await page.waitForFunction('document.querySelector(".ui-dialog .mcp-form textarea")?.value === "FILES_TOKEN"');
  await page.fill(".ui-dialog .mcp-form input", "npx -y files-server ./game");
  await page.click(".ui-dialog button:has-text('Save')");
  await page.waitForSelector(".settings-row:has-text('npx -y files-server ./game')");
  if (!/^files {2}on {2}npx -y files-server \.\/game {2}\(FILES_TOKEN set\)$/m.test(omg(["mcp-server", "list"]))) throw new Error("Editing lost the variable or the switch");
  await page.screenshot({ path: path.join(out, "mcp.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "mcp-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "mcp-phone.png") });
  await page.setViewportSize(settingsSize);
  await page.click("button[aria-label='Delete files']");
  await page.click(".ui-dialog button:has-text('Delete')");
  await page.waitForSelector(".settings-row:has-text('No connections yet')");
  step("Settings → MCP connections: adds a server by command, its variable kept as a secret; turned off and on, edited keeping the value, deleted (dark, light, phone)");

  {
    // Settings → MCP Server: an outside client that called is listed; the commands connect Claude Code, Codex and others.
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } },
    ];
    execFileSync(omgBinary, ["mcp"], { cwd: work, env, input: lines.map((line) => JSON.stringify(line)).join("\n") + "\n", encoding: "utf8" });
    await page.click(".settings-nav-item:has-text('External agents')");
    await page.waitForSelector(".settings-row:has-text('Claude Code'):has-text('1 tool call')");
    await page.waitForSelector(".ui-code-block:has-text('omg setup claude')");
    await page.waitForSelector(".ui-code-block:has-text('omg setup codex')");
    await page.click("button:has-text('Other MCP clients (manual setup)')");
    if (!(await page.locator(".ui-code-block:has-text('OMG_HOME=')").count())) throw new Error("A home other than the default isn't given to other clients");
    await page.screenshot({ path: path.join(out, "mcp-server.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "mcp-server-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "mcp-server-phone.png") });
    await page.setViewportSize(settingsSize);
    // Off: manual MCP setup goes, and the engine refuses outside calls.
    await page.click("[role=switch][aria-label='MCP Server']");
    await page.waitForSelector("button:has-text('Other MCP clients (manual setup)')", { state: "detached" });
    if (omg(["config", "get", "mcp.server"]).trim() !== "off") throw new Error("The switch didn't turn mcp.server off");
    const refused = execFileSync(omgBinary, ["mcp"], { cwd: work, env, input: lines.map((line) => JSON.stringify(line)).join("\n") + "\n", encoding: "utf8" });
    if (!refused.includes("turned off on this computer")) throw new Error("With the server off, an outside call went through");
    await page.click("[role=switch][aria-label='MCP Server']");
    await page.waitForSelector("button:has-text('Other MCP clients (manual setup)')");
    step("Settings → External agents: quick CLI & Skill setup, collapsible manual MCP config, recent clients; off refuses MCP calls (light, dark, phone)");
  }

  {
    // Web search, as OhMyGame's: who answers, falling back, optional keys; a custom MCP server by its address and token.
    await page.click(".settings-nav-item:has-text('Web search')");
    await page.locator(".settings-row:has-text('Use fallback provider')").waitFor();
    await page.locator(".settings-row:has-text('Exa API key'):has-text('Optional')").waitFor();
    await page.locator(".settings-row:has-text('Parallel API key')").waitFor();
    await page.screenshot({ path: path.join(out, "search.png") });
    await page.click("label:has-text('Custom MCP')");
    const endpointRow = page.locator(".settings-row:has-text('Endpoint')");
    await endpointRow.locator("button:has-text('Set')").click();
    await endpointRow.locator("input").fill("https://search.example.com/mcp");
    await endpointRow.locator("button:has-text('Save')").click();
    await endpointRow.locator("text=https://search.example.com/mcp").waitFor();
    const tokenRow = page.locator(".settings-row:has-text('Bearer token')");
    await tokenRow.locator("button:has-text('Set')").click();
    if ((await tokenRow.locator("input").getAttribute("type")) !== "password") throw new Error("The search token is typed in the clear");
    await tokenRow.locator("input").fill("team-token-7");
    await tokenRow.locator("button:has-text('Save')").click();
    await tokenRow.locator("text=Saved").waitFor();
    if (omg(["config", "get", "search.provider"]) !== "custom" || omg(["config", "get", "search.customUrl"]) !== "https://search.example.com/mcp") throw new Error("The custom search server wasn't saved");
    if (!omg(["search-key"]).includes("custom  set") || (await page.content()).includes("team-token-7")) throw new Error("The search token wasn't kept as a secret");
    if (await page.locator(".settings-row:has-text('Use fallback provider')").count()) throw new Error("Fallback shows for a custom server");
    await page.screenshot({ path: path.join(out, "search-custom.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "search-custom-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "search-phone.png") });
    await page.setViewportSize(settingsSize);
    await page.click("label:has-text('Auto')");
    await page.locator(".settings-row:has-text('Use fallback provider')").waitFor();
    await page.click("[role=switch][aria-label='Web search']");
    await page.locator(".settings-row:has-text('Use fallback provider')").waitFor({ state: "detached" });
    if (omg(["config", "get", "search.enabled"]) !== "off") throw new Error("Turning web search off didn't set search.enabled");
    await page.click("[role=switch][aria-label='Web search']");
    await page.locator(".settings-row:has-text('Use fallback provider')").waitFor();
    omg(["search-key", "custom", "", "--yes"]);
    omg(["config", "unset", "search.customUrl", "--yes"]);
    step("Settings → Web search: Auto with fallback and optional keys; a custom MCP server's address and token (kept secret); off hides the rest (light, dark, phone)");
  }
  {
    await page.click(".settings-nav-item:has-text('General')");

    // General, as OhMyGame's: where the app opens and the send key stay in this browser; where new projects go and
    // keeping a Mac awake are the engine's (`projects.folder`, `power.keepAwake`).
    await page.click("[role=combobox][aria-label='Open to']");
    await page.click("[role=option]:has-text('Last project')");
    await page.click("[role=radiogroup][aria-label='Send messages with'] [role=radio]:has-text('+ Enter')");
    await page.waitForSelector(".settings-row:has-text('Enter starts a new line')");
    const made = path.join(work, "made");
    await page.click(".settings-row:has-text('Project location') button:has-text('Set')");
    await page.fill("input[aria-label='Project location']", made);
    await page.click(".settings-row:has-text('Project location') button:has-text('Save')");
    await page.waitForSelector(`.settings-row:has-text('${made}')`);
    if (omg(["config", "get", "projects.folder"]) !== made) throw new Error("Project location isn't projects.folder");
    if (process.platform === "darwin") {
      await page.click("button[role=switch][aria-label='Keep the computer awake']");
      for (let wait = 0; omg(["config", "list"]).match(/^power\.keepAwake = (\S+)/m)?.[1] !== "off" && wait < 50; wait++) await page.waitForTimeout(100);
      if (omg(["config", "get", "power.keepAwake"]) !== "off") throw new Error("Keep the computer awake didn't turn off");
      await page.click("button[role=switch][aria-label='Keep the computer awake']");
    }
    // Clearing old file history by itself asks when it starts or gets shorter; turning it off doesn't.
    await page.click("[role=combobox][aria-label='Clear old file history automatically']");
    await page.click("[role=option]:has-text('30 days')");
    await page.locator(".ui-dialog:has-text('Clear file history older than 30 days automatically?')").waitFor();
    await page.screenshot({ path: path.join(out, "history-auto-confirm.png") });
    await page.click(".ui-dialog button:has-text('Turn on')");
    for (let wait = 0; omg(["config", "list"]).match(/^files\.historyDays = (\S+)/m)?.[1] !== "30" && wait < 50; wait++) await page.waitForTimeout(100);
    if (omg(["config", "get", "files.historyDays"]) !== "30") throw new Error("Clearing file history automatically didn't set files.historyDays");
    await page.click("[role=combobox][aria-label='Clear old file history automatically']");
    await page.click("[role=option]:has-text('Off')");
    for (let wait = 0; /^files\.historyDays = 30/m.test(omg(["config", "list"])) && wait < 50; wait++) await page.waitForTimeout(100);
    if (await page.locator(".ui-dialog").count()) throw new Error("Turning automatic clearing off asked");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `general-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "general-phone.png"), fullPage: true });
    await page.setViewportSize(settingsSize);
    // Opened at Home, the app goes to the last project; there Enter breaks the line and ⌘/Ctrl+Enter sends.
    await page.goto(new URL("/", page.url()).href);
    await page.waitForURL(/\/p\/[^/]+$/);
    const composerBox = page.locator(".composer textarea >> visible=true").first();
    await composerBox.fill("one line");
    await composerBox.press("Enter");
    if ((await composerBox.inputValue()) !== "one line\n") throw new Error(`Enter sent the message or did nothing: ${JSON.stringify(await composerBox.inputValue())}`);
    await composerBox.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await page.waitForSelector(".user-message:has-text('one line') >> visible=true");
    // A new project is offered the folder Settings names.
    await page.goto(new URL("/projects", page.url()).href);
    await page.click("button:has-text('New project')");
    await page.click("[role=menuitem]:has-text('ZIP or folder')");
    const offered = await page.getByRole("textbox", { name: "Folder" }).inputValue();
    if (path.dirname(offered) !== made) throw new Error(`New project offers ${offered}, not a folder in ${made}`);
    await page.keyboard.press("Escape");
    await page.goto(new URL("/settings/general", page.url()).href);
    await page.click("[role=combobox][aria-label='Open to']");
    await page.click("[role=option]:has-text('Home')");
    await page.click("[role=radiogroup][aria-label='Send messages with'] [role=radio]:has-text('Enter') >> nth=0");
    await page.click(".settings-row:has-text('Project location') button:has-text('Clear')");
    await page.waitForSelector(".settings-row:has-text('Beside the newest project')");
    step("Settings → General: Open to the last project and ⌘/Ctrl+Enter to send, kept in the browser; Project location is projects.folder, where a new project is offered; Keep the computer awake turns off and on; automatic file history clearing asks before it starts (light, dark, phone)");
  }

  {
    // A run's end notifies (and sounds) when the person isn't in that project, as OhMyGame's; the browser's
    // notifications are recorded here instead of shown.
    await page.context().grantPermissions(["notifications"]);
    await page.evaluate(`(() => {
      const made = [];
      window.__notes = made;
      window.Notification = class {
        static permission = "granted";
        static requestPermission = async () => "granted";
        constructor(title, options) { made.push({ title, body: options && options.body }); }
        close() {}
      };
    })()`);
    // The section reads the permission as it opens.
    await page.click(".settings-nav-item:has-text('Appearance')");
    await page.click(".settings-nav-item:has-text('General')");
    const notifySwitch = page.locator("button[role=switch][aria-label='Notify when a run ends']");
    if ((await notifySwitch.getAttribute("aria-checked")) !== "true") await notifySwitch.click();
    await page.click("button[role=switch][aria-label='Sound']");
    omg(["chat", "send", "a run while you're away"], path.join(work, "my-game-2"));
    await page.waitForFunction("window.__notes.length > 0", undefined, { timeout: 10_000 });
    const alerts = (await page.evaluate("window.__notes")) as { title: string; body: string }[];
    if (alerts[0]!.title !== "second" || alerts[0]!.body !== "Finished") throw new Error(`The run's notification says ${JSON.stringify(alerts)}`);
    await page.click("button[role=switch][aria-label='Sound']");
    // The chat's font, as OhMyGame's: default or serif.
    await page.click(".settings-nav-item:has-text('Appearance')");
    await page.click("[role=radiogroup][aria-label='Chat font'] [role=radio]:has-text('Serif')");
    await page.waitForSelector("html[data-chat-font=serif] .font-sample.is-serif");
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `chat-font-${scheme}.png`), fullPage: true });
    }
    await page.emulateMedia({ colorScheme: "light" });
    await page.click("[role=radiogroup][aria-label='Chat font'] [role=radio]:has-text('Default')");
    await page.waitForSelector("html:not([data-chat-font])");
    await page.click(".settings-nav-item:has-text('General')");
    step("Settings: a run that ends in another project notifies with its name, the sound on and off again; Appearance sets the chat in a serif and back (light, dark)");
  }

  {
    // Chinese: picked in Settings, kept for the next visit; a browser in Chinese starts in it.
    await page.click("[role=combobox][aria-label=Language]");
    await page.click("[role=option]:has-text('简体中文')");
    await page.waitForSelector("html[lang=zh-CN] .settings-nav-back:has-text('返回应用')");
    // Kept by the engine for every window on this computer: another browser, in English, opens in Chinese too.
    const elsewhere = await browser.newPage({ locale: "en-US" });
    await elsewhere.context().addCookies(await page.context().cookies());
    await elsewhere.goto(new URL("/", page.url()).href);
    await elsewhere.waitForSelector("html[lang=zh-CN] .sidebar-account");
    await page.waitForSelector(".settings-nav-item:has-text('服务商')");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `zh-settings-${scheme}.png`) });
    }
    await page.goto(new URL("/p/my-game-2", page.url()).href);
    await page.waitForSelector("[role=tab]:has-text('画布')");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `zh-project-${scheme}.png`) });
    }
    await page.click(".project-rail .sidebar-brand");
    await page.waitForSelector("text=新建项目");
    await page.screenshot({ path: path.join(out, "zh-projects.png") });
    const opened = new URL(page.url()).pathname;
    await page.click(".sidebar-account");
    await page.waitForSelector("[role=menuitem]:has-text('设置')");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "zh-account-menu.png") });
    await page.click("[role=menuitem]:has-text('设置')");
    await page.click("[role=combobox][aria-label=语言]");
    await page.click("[role=option]:has-text('跟随系统')");
    // Back to app: the page Settings was opened from.
    await page.click(".settings-nav-back");
    await page.waitForURL((url) => !url.pathname.startsWith("/settings"));
    if (new URL(page.url()).pathname !== opened) throw new Error(`Back to app went to ${page.url()}, not ${opened}`);
    await page.waitForSelector("html[lang=en] .sidebar-account:has-text('Sign in')");
    // And follows when it changes, while open.
    await elsewhere.waitForSelector("html[lang=en] .sidebar-account:has-text('Sign in')");
    await elsewhere.close();
    const chinese = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "zh-CN", isMobile: true, hasTouch: true });
    await chinese.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
    await chinese.waitForSelector("html[lang=zh-CN]");
    await chinese.screenshot({ path: path.join(out, "zh-phone.png") });
    await chinese.close();
    step("Chinese: Settings switch the language and back to the system's, in every window on this computer; a browser in Chinese starts in it (dark, light, phone)");
  }

  {
    // A project's menu: rename it, duplicate it, take the copy off the list (its folder stays).
    omg(["new", path.join(work, "third")]);
    await page.goto(new URL("/", page.url()).href);
    const menuOf = async (name: string) => {
      await page.hover(`.project-card:has([aria-label='Project actions for ${name}'])`);
      await page.click(`[aria-label='Project actions for ${name}']`);
    };
    await menuOf("third");
    await page.click("[role=menuitem]:has-text('Project settings')");
    await page.fill(".ui-dialog input", "renamed");
    await page.click(".ui-dialog button:has-text('Save')");
    await page.waitForSelector(".project-card-name:text-is('renamed')");
    if (!existsSync(path.join(work, "third", "ohmygame.json")) || JSON.parse(readFileSync(path.join(work, "third", "ohmygame.json"), "utf8")).title !== "renamed") throw new Error("Rename didn't update ohmygame.json in place");
    // Open folder opens the project's folder itself, on the computer running the engine.
    rmSync(path.join(work, "revealed.txt"), { force: true });
    await menuOf("renamed");
    await page.click("[role=menuitem]:has-text('Open folder')");
    for (let wait = 0; !existsSync(path.join(work, "revealed.txt")) && wait < 50; wait++) await page.waitForTimeout(100);
    if (readFileSync(path.join(work, "revealed.txt"), "utf8").trim().split(/\s+/).at(-1) !== realpathSync(path.join(work, "third"))) throw new Error(`Open folder opened ${readFileSync(path.join(work, "revealed.txt"), "utf8")}`);
    await menuOf("renamed");
    await page.click("[role=menuitem]:has-text('Duplicate')");
    await page.waitForURL(/\/p\/third%20copy$/);
    if (!existsSync(path.join(work, "third copy", "index.html"))) throw new Error("Duplicate made no copy");
    await page.goto(new URL("/", page.url()).href);
    await menuOf("renamed copy");
    await page.click("[role=menuitem]:has-text('Remove from OhMyGame')");
    await page.click(".ui-dialog button:has-text('Remove')");
    await page.waitForSelector(".project-card-name:text-is('renamed copy')", { state: "detached" });
    if (!existsSync(path.join(work, "third copy", "index.html"))) throw new Error("Removing from the list touched the folder");
    step("Projects: rename, open the folder, duplicate and remove from OhMyGame from a card's menu");
  }

  {
    // Publish is a menu, as OhMyGame's: the web build downloads as a ZIP that plays from its index.html; to the
    // community says it needs signing in, and its dialog asks right there.
    mkdirSync(path.join(work, "my-game-2", "assets"), { recursive: true });
    await writePicture(path.join(work, "my-game-2", "assets", "title.png"), { width: 64, height: 36, data: new Uint8Array(64 * 36 * 4).map((_, index) => [213, 120, 79, 255][index % 4]!) });
    await page.goto(new URL("/p/my-game-2", page.url()).href);
    await page.click("header button:has-text('Publish')");
    await page.waitForSelector("[role=menuitem]:has-text('Publish to the OhMyGame community'):has-text('Sign in to publish')");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `publish-menu-${scheme}.png`) });
    }
    const [download] = await Promise.all([page.waitForEvent("download"), page.click("[role=menuitem]:has-text('Export web build')")]);
    if (download.suggestedFilename() !== "second-web.zip") throw new Error(`The web build downloads as ${download.suggestedFilename()}`);
    const webZip = path.join(work, "second-web.zip");
    await download.saveAs(webZip);
    const listed = execFileSync("unzip", ["-l", webZip], { encoding: "utf8" });
    if (!/\sindex\.html\n/.test(listed) || listed.includes("ohmygame.json")) throw new Error(`The web build holds:\n${listed}`);
    rmSync(webZip);
    step("Publish is a menu: Export web build downloads the game as it goes online; to the community says to sign in first (dark, light)");
    await page.click("header button:has-text('Publish')");
    await page.click("[role=menuitem]:has-text('Publish to the OhMyGame community')");
    await page.waitForSelector("text=Sign in to publish games.");
    await page.fill("input[type=email]", "pat@example.com");
    await page.click("button:has-text('Send code')");
    await page.fill(".sign-in-email input", "123456");
    await page.click("form button:has-text('Sign in')");
    await page.waitForSelector("text=It goes to OhMyGame's community, where anyone can find and play it.");
    // The playtest's last screenshot is the cover until one is chosen.
    await page.waitForFunction('document.querySelector(".publish-cover-preview img")?.naturalWidth > 0');
    if (!(await page.isChecked(".publish-cover-automatic [role=switch]"))) throw new Error("The playtest's cover isn't automatic");
    await page.fill(".publish-dialog textarea", "Race the clock around one bend.");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      // Colours ease into the new scheme (ui/tokens.css): shoot after.
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `share-preview-${scheme}.png`) });
    }
    // Replace picks one of the project's pictures; Automatic goes back off.
    await page.click(".publish-cover-preview");
    await page.click(".ui-dialog:has-text('Choose cover') button:has-text('title.png')");
    await page.waitForFunction('document.querySelector(".publish-cover-preview img")?.src.includes("title.png")');
    if (await page.isChecked(".publish-cover-automatic [role=switch]")) throw new Error("A chosen cover still says automatic");
    await page.click(".publish-dialog .ui-dialog-footer button:has-text('Publish')");
    await page.waitForSelector("[aria-label='QR code of the link']");
    await page.waitForSelector("text=Published successfully");
    if ((await page.inputValue(".publication-link-field input")) !== "ohmygame.example/g/game-1") throw new Error("The link isn't shown");
    if (!cloud.games.get("game-1")?.deployments[0]?.includes("__ohmygame/cover.webp")) throw new Error("The upload has no cover");
    // As OhMyGame's Publish: the first upload is in the community, with its description.
    if (!cloud.games.get("game-1")?.listed) throw new Error("Publishing didn't list the game");
    if (cloud.games.get("game-1")?.description !== "Race the clock around one bend.") throw new Error("The description didn't go up");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      // Colours ease into the new scheme (ui/tokens.css): shoot after.
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `share-done-${scheme}.png`) });
    }
    // The page's name: checked as it is typed, then saved.
    await page.click("button[aria-label='Change page name']");
    await page.fill(".publication-link-field input", "admin");
    await page.waitForSelector("text=This name is reserved.");
    await page.fill(".publication-link-field input", "second-run");
    await page.waitForSelector(".publication-copy-status:text-is('Available')");
    await page.screenshot({ path: path.join(out, "share-name.png") });
    await page.click("button[aria-label='Save name']");
    await page.waitForFunction('document.querySelector(".publication-link-field input")?.value === "ohmygame.example/g/second-run"');
    if (cloud.games.get("game-1")?.name !== "second-run") throw new Error("The page's name didn't change");
    // Publish update goes back to the form, the details kept.
    await page.click(".publication-secondary-actions button:has-text('Publish update')");
    if ((await page.inputValue(".publish-dialog textarea")) !== "Race the clock around one bend.") throw new Error("The description wasn't kept");
    await page.click(".publish-dialog .ui-dialog-footer button:has-text('Publish update')");
    await page.waitForSelector("text=Published successfully");
    const versions = cloud.games.get("game-1")?.deployments.length;
    if (versions !== 2) throw new Error(`Sharing again made ${versions} versions, not 2`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".publish-dialog", { state: "detached" });
    step("Publish signs in where it is, takes a description and a chosen cover, lists the game with a link, QR code and cover, renames its page and publishes an update (dark and light)");
  }

  {
    // The media picker: the icon from another project (copied in), the canvas's From assets, and pictures for the chat.
    mkdirSync(path.join(work, "first", "art"), { recursive: true });
    await writePicture(path.join(work, "first", "art", "hero.png"), { width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).map((_, index) => [79, 160, 120, 255][index % 4]!) });
    await page.click(".project-title-name button.project-name");
    await page.click("[role=menuitem]:has-text('Project settings')");
    await page.locator(".project-settings-icon").getByRole("button", { name: "Choose a picture" }).click();
    const picker = page.locator(".ui-dialog:has-text('Choose an icon')");
    await picker.locator("button:has-text('title.png')").waitFor();
    await picker.locator("[role=combobox][aria-label=Project]").click();
    await page.getByRole("option", { name: "first", exact: true }).click();
    await picker.locator("button:has-text('hero.png')").waitFor();
    if (await picker.locator("button:has-text('title.png')").count()) throw new Error("Another project's picker still lists this one's pictures");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `media-picker-${scheme}.png`) });
    }
    await picker.locator("button:has-text('hero.png')").click();
    await picker.waitFor({ state: "detached" });
    const iconOf = () => (JSON.parse(omg(["project", "icon", "--json"], second)).result.data as { icon?: string }).icon;
    for (let tries = 0; iconOf() !== ".ohmygame/media/imported/hero.png"; tries++) {
      if (tries > 20) throw new Error(`The icon is ${iconOf()}, not the copied hero.png`);
      await page.waitForTimeout(100);
    }
    if (!existsSync(path.join(work, "first", "art", "hero.png"))) throw new Error("Copying moved the other project's picture");
    await page.keyboard.press("Escape");
    await page.locator(".ui-dialog:has-text('Project settings')").waitFor({ state: "detached" });
    // Canvas → + → From assets: several at once, this project's files placed where they are.
    await page.click("[role=tab]:has-text('Canvas')");
    const pickedBefore = boardOf().board?.nodes.length ?? 0;
    await page.click(".canvas-toolbar button[aria-label=Add]");
    await page.click("[role=menuitem]:has-text('From assets')");
    const fromAssets = page.locator(".ui-dialog:has-text('From assets')");
    await fromAssets.locator("button:has-text('title.png')").click();
    await fromAssets.locator("button:has-text('hero.png')").click();
    await fromAssets.locator(".media-picker-count:has-text('2 of 20 picked')").waitFor();
    await page.screenshot({ path: path.join(out, "media-picker-multiple.png") });
    await fromAssets.locator("button:has-text('Add 2')").click();
    await fromAssets.waitFor({ state: "detached" });
    for (let tries = 0; (boardOf().board?.nodes.length ?? 0) !== pickedBefore + 2; tries++) {
      if (tries > 30) throw new Error("From assets didn't put two pictures on the canvas");
      await page.waitForTimeout(100);
    }
    const placed = boardOf().board!.nodes.slice(-2).map((node) => node.title).sort();
    if (placed.join() !== "hero,title") throw new Error(`From assets placed ${placed.join(", ")}`);
    if (existsSync(path.join(second, ".ohmygame", "media", "imported", "title.png"))) throw new Error("A picture already in the project was copied");
    // The chat's + → From assets: a project picture goes with the message as one from this computer would.
    await page.click(".composer-attach-button");
    await page.click("[role=menuitem]:has-text('From assets')");
    const attach = page.locator(".ui-dialog:has-text('Add pictures')");
    await attach.locator("button:has-text('title.png')").click();
    await attach.locator("button:has-text('Add 1')").click();
    await page.waitForSelector(".composer-image img");
    await page.locator(".composer-image button").first().click();
    await page.waitForSelector(".composer-image", { state: "detached" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click(".dock-tab-button:has-text('Chat')");
    await page.click(".composer-attach-button");
    await page.click("[role=menuitem]:has-text('From assets')");
    await page.locator(".ui-dialog:has-text('Add pictures') button:has-text('title.png')").waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "media-picker-phone.png") });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });
    step("Media picker: the icon from another project is copied in; the canvas's From assets places several; the chat attaches a project picture (dark, light, phone)");
  }

  {
    // Change icon: one of the default icons on a background takes the picture's place, in the sidebar and on the card.
    // Read while the engine writes it, the file can be half there: that counts as not yet.
    const symbolOf = (): { icon?: string; symbol?: { icon?: string; tone?: number } } => {
      try {
        return JSON.parse(readFileSync(path.join(second, "ohmygame.json"), "utf8"));
      } catch {
        return { icon: "(being written)" };
      }
    };
    const waitFor = async (check: () => boolean, what: string) => {
      for (let tries = 0; !check(); tries++) {
        if (tries > 30) throw new Error(what);
        await page.waitForTimeout(100);
      }
    };
    await page.click(".project-title-name button.project-name");
    await page.click("[role=menuitem]:has-text('Project settings')");
    const dialog = page.locator(".ui-dialog:has-text('Project settings')");
    const icons = dialog.getByRole("radiogroup", { name: "Default icons" });
    if ((await icons.getByRole("radio").count()) !== 12) throw new Error("The collapsed library hasn't 12 icons");
    await dialog.getByRole("button", { name: "More icons" }).click();
    if ((await icons.getByRole("radio").count()) !== 24) throw new Error("The library hasn't 24 icons");
    if (await icons.locator("[aria-checked=true]").count()) throw new Error("A library icon is checked while the project has a picture");
    await icons.getByRole("radio", { name: "Rocket" }).click();
    await waitFor(() => symbolOf().symbol?.icon === "rocket" && !symbolOf().icon, `The icon is ${JSON.stringify(symbolOf())}, not the rocket`);
    await dialog.getByRole("radio", { name: "Background 4" }).click();
    await waitFor(() => symbolOf().symbol?.tone === 3, `The background is ${symbolOf().symbol?.tone}, not 3`);
    await icons.locator("[aria-checked=true][aria-label=Rocket]").waitFor();
    await page.locator(".sidebar-app-cover .project-cover-placeholder[style*='bg-3']").first().waitFor();
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `project-icon-${scheme}.png`) });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "project-icon-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await dialog.getByRole("button", { name: "Reset" }).click();
    await waitFor(() => !symbolOf().symbol && !symbolOf().icon, "Reset left the icon");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
  }
  step("Project menu → Change icon: a default icon and background replace the picture in the sidebar; Reset goes back (dark, light, phone)");

  // Settings › Account: who is signed in, their subscription and usage; what they shared is on their community page.
  await page.goto(new URL("/settings/account", page.url()).href);
  // The subscription: current plan, included quota left, last 30 days, and latest requests; View plans lists monthly tiers.
  await page.waitForSelector("section[aria-label=Subscription] .settings-row:has-text('Plus'):has-text('$20 / month')");
  await page.waitForSelector("section[aria-label=Subscription] .settings-row:has-text('$25.50 of $30.00 left'):has-text('15%')");
  await page.waitForSelector("section[aria-label='Usage (last 30 days)'] .settings-row:has-text('Last 30 days'):has-text('2 requests'):has-text('$0.04')");
  await page.waitForSelector("section[aria-label='Usage (last 30 days)'] .settings-row:has-text('gpt-5.1'):has-text('1,200 in, 300 out'):has-text('$0.0042')");
  await page.click("section[aria-label=Subscription] button:has-text('View plans')");
  const plansDialog = page.locator(".ui-dialog:has-text('OhMyGame plans')");
  await plansDialog.locator("text=Current plan").waitFor();
  await plansDialog.locator("text=Pro").waitFor();
  if ((await plansDialog.locator("a:has-text('Open full plans page')").getAttribute("href")) !== "https://account.ohmygame.ai/plans")
    throw new Error("Plans dialog doesn't link to the account dashboard plans page");
  await page.keyboard.press("Escape");
  await plansDialog.waitFor({ state: "detached" });
  await page.locator("section[aria-label='Account']").scrollIntoViewIfNeeded();
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `settings-account-${scheme}.png`) });
  }
  if (await page.locator("section[aria-label='Shared games']").count()) throw new Error("Settings › Account still lists shared games");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, "settings-account-phone.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  step("Settings: the account, subscription, plans dialog, and usage (dark, light, phone)");

  {
    // Token usage: a turn now, and an older chat's turns over the year, added up in the browser's time zone.
    omg(["chat", "send", "count please"], path.join(work, "first"));
    const usageChat = path.join(work, "lantern", ".ohmygame", "chats");
    mkdirSync(usageChat, { recursive: true });
    const daysAgo = (days: number, minutes = 0) => new Date(Date.now() - days * 86_400_000 + minutes * 60_000).toISOString();
    const usageLines: unknown[] = [{ meta: { version: 1, id: "usagedemo", agent: "fake", title: "Earlier", createdAt: daysAgo(200), model: "fake-large" } }];
    for (const [index, days] of [1, 2, 3, 12, 40, 41, 90, 200].entries()) {
      usageLines.push({ item: { id: `u${index}`, at: daysAgo(days), kind: "user", text: "more" } });
      usageLines.push({ item: { id: `t${index}`, at: daysAgo(days, 6), kind: "usage", usage: { input: 2000 * (index + 1), output: 900, cacheRead: 40_000, cacheWrite: 1000 } } });
    }
    writeFileSync(path.join(usageChat, "usagedemo.jsonl"), usageLines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    await page.click(".settings-nav-item:has-text('Usage')");
    await page.waitForURL(/\/settings\/usage$/);
    const usage = page.locator("section[aria-label='Token usage']");
    // Five of the fake agent's, and the turn a chat had with OpenCode (the fake ACP agent reports every turn), twice:
    // in that chat and in its branch.
    await usage.locator(".ui-stat:has-text('Total tokens'):has-text('7 turns')").waitFor();
    if ((await usage.locator(".usage-heatmap .usage-heatmap-cell").count()) !== 53 * 7) throw new Error("The heatmap isn't a year of days");
    if ((await usage.locator(".usage-heatmap .usage-heatmap-cell:not(.is-level-0)").count()) !== 9) throw new Error("The heatmap doesn't mark the nine days with usage");
    await usage.locator("text=Current streak 4 days").waitFor();
    await page.waitForSelector("section[aria-label='By model'] .usage-row:has-text('fake-large'):has-text('Fake agent')");
    await page.waitForSelector("section[aria-label='By project'] .usage-row:has-text('lantern')");
    await page.waitForSelector("section[aria-label='By project'] .usage-row:has-text('first')");
    await usage.getByRole("radio", { name: "All time" }).click();
    await usage.locator(".ui-stat:has-text('Total tokens'):has-text('11 turns')").waitFor();
    await page.locator("section[aria-label='By project']").scrollIntoViewIfNeeded();
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `settings-usage-${scheme}.png`) });
    }
    // On a phone the heatmap scrolls, starting at today; the rows keep the name and the figures.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("section[aria-label='By model']").scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    if (!(await page.evaluate('(() => { const map = document.querySelector(".usage-heatmap"); return map.scrollWidth > map.clientWidth && map.scrollLeft + map.clientWidth >= map.scrollWidth - 1; })()'))) throw new Error("On a phone the heatmap doesn't start at today");
    await page.screenshot({ path: path.join(out, "settings-usage-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    step("Settings → Usage: token usage from every project's chats, a year's heatmap with the streak, by model and project; the period changes the totals (dark, light, phone)");
  }
  // Signed in, OhMyGame's models are there for Pi with no key: the relay's chat ones, through the engine's gateway.
  await page.click(".settings-nav-item:has-text('Providers')");
  await page.waitForSelector("section[aria-label=OhMyGame] .settings-provider-row:has-text('Plus · 2 models · $25.50 left'):has-text('Manage')");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `providers-ohmygame-${scheme}.png`) });
  }
  if (!omg(["provider", "list"]).startsWith("OhMyGame's models from your account: gpt-5.1, claude-sonnet-4-5")) throw new Error(`omg provider list: ${omg(["provider", "list"]).split("\n")[0]}`);
  step("Settings → Providers: signed in, OhMyGame's models are connected with no key (dark, light)");

  {
    // Community: the listed games from the cloud, with likes; a card opens the game's page here, where it plays.
    const coverOf = async (name: string, colour: number[]) => {
      const file = path.join(work, `${name}.png`);
      await writePicture(file, { width: 160, height: 90, data: new Uint8Array(160 * 90 * 4).map((_, index) => [...colour, 255][index % 4]!) });
      return readFileSync(file);
    };
    cloud.others.push(
      { id: "game-41", title: "Slime Hop", author: "Sam Rivera", views: 12_400, likes: 1_240, cover: await coverOf("slime", [96, 186, 120]) },
      { id: "game-42", title: "Meteor Run", author: "Ada", views: 980, likes: 41, cover: await coverOf("meteor", [64, 72, 160]) },
      { id: "game-43", title: "Tiny Dungeon", author: "Kim", views: 15, likes: 0 },
    );
    await page.click(".settings-nav-back");
    await page.click(".sidebar a:has-text('Community')");
    await page.waitForURL(/\/community$/);
    const slimeCard = page.locator(".community-card:has-text('Slime Hop')");
    await slimeCard.locator(".community-like:has-text('1.2K')").waitFor();
    if (await slimeCard.locator("text=12.4K").count()) throw new Error("A card shows views");
    await page.waitForFunction("[...document.querySelectorAll('.community-card img.community-card-cover')].filter((image) => image.complete && image.naturalWidth > 0).length === 2");
    await page.locator(".community-card:has-text('Tiny Dungeon') .community-card-cover.is-empty").waitFor();
    // OhMyGame's filters: a sort, the time, and a search over games and makers.
    await page.click(".community-filters button:has-text('Most liked')");
    const titles = () => page.locator(".community-card-title").allTextContents();
    if ((await titles()).slice(0, 2).join() !== "Slime Hop,Meteor Run") throw new Error(`Most liked isn't by likes: ${await titles()}`);
    // Most viewed sorts by the views the cards don't show.
    await page.click(".community-filters button:has-text('Most viewed')");
    await page.waitForFunction(`[...document.querySelectorAll(".community-card-title")].map((title) => title.textContent).slice(0, 3).join() === "Slime Hop,Meteor Run,Tiny Dungeon"`);
    await page.fill(".community-filters input[type=search]", "kim");
    await page.waitForFunction("document.querySelectorAll('.community-card').length === 1");
    await page.fill(".community-filters input[type=search]", "nothing like it");
    await page.click(".community-state button:has-text('Clear filters')");
    await page.locator(".community-card:has-text('Slime Hop')").waitFor();
    await page.click(".community-filters button:has-text('Latest listed')");
    // The heart likes the game from its card, and again takes it back.
    const meteorLike = page.locator(".community-card:has-text('Meteor Run') .community-like");
    await meteorLike.click();
    await page.locator(".community-card:has-text('Meteor Run') .community-like.is-liked:has-text('42')").waitFor();
    if (!cloud.liked.has("game-42")) throw new Error("The heart didn't like the game");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `community-${scheme}.png`) });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "community-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    await meteorLike.click();
    await page.locator(".community-card:has-text('Meteor Run') .community-like:not(.is-liked):has-text('41')").waitFor();
    if (cloud.liked.has("game-42")) throw new Error("The heart didn't take the like back");
    // A card opens the game's page: it plays here, under its title, maker and likes.
    await slimeCard.locator("a.community-card-open").click();
    await page.waitForURL(/\/community\/game-41$/);
    // As OhMyGame's: the controller's dots cover the player while the game loads, then scatter to show it.
    await page.locator(".community-loader:not([hidden]) canvas").waitFor();
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(out, "community-loading.png") });
    await page.locator(".community-game-title h1:has-text('Slime Hop')").waitFor();
    await page.frameLocator(".community-player iframe").locator("body:has-text('Slime Hop')").waitFor();
    await page.locator(".community-loader").waitFor({ state: "hidden" });
    await page.locator(".community-game-description:has-text('Slime Hop, a game by Sam Rivera')").waitFor();
    await page.locator(".community-game-actions .community-views:has-text('12.4K')").waitFor();
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `community-game-${scheme}.png`) });
    }
    // A comment, written as the account and deleted again.
    await page.locator(".community-comments-note:has-text('No comments yet')").waitFor();
    await page.fill(".community-comment-form textarea", "Great jumps");
    await page.click(".community-comment-form button:has-text('Post')");
    await page.locator(".community-comment:has-text('Great jumps')").waitFor();
    await page.locator(".community-comments-count:has-text('1')").waitFor();
    if (cloud.comments.get("game-41")?.[0]?.body !== "Great jumps") throw new Error("The comment didn't reach the cloud");
    await page.screenshot({ path: path.join(out, "community-comments.png") });
    await page.locator(".community-comment:has-text('Great jumps')").hover();
    await page.click(".community-comment-delete");
    await page.locator(".community-comments-note:has-text('No comments yet')").waitFor();
    if (cloud.comments.get("game-41")?.length) throw new Error("The comment wasn't deleted");
    // In a new window (a tab, in a browser): the page stops its copy until it plays here again.
    const [tab] = await Promise.all([page.waitForEvent("popup"), page.click("button[aria-label='Play in a new window']")]);
    await tab.close();
    await page.locator(".community-player-away:has-text('Playing in its own window')").waitFor();
    await page.click(".community-player-away button:has-text('Play here')");
    await page.frameLocator(".community-player iframe").locator("body:has-text('Slime Hop')").waitFor();
    await page.locator(".community-loader").waitFor({ state: "hidden" });
    // The maker's name opens their page.
    await page.click(".community-game-byline a.community-creator");
    await page.waitForURL(/\/community\/creators\/author-0$/);
    await page.locator(".community-profile h1:has-text('Sam Rivera')").waitFor();
    await page.locator(".community-card:has-text('Slime Hop')").waitFor();
    await page.screenshot({ path: path.join(out, "community-creator.png") });
    await page.click(".community-back");
    await page.waitForURL(/\/community$/);
    // My games: the account's own page, shared from here and elsewhere, each with its menu: edit, open project, unpublish.
    cloud.games.set("game-9", { id: "game-9", title: "Elsewhere", deployments: [Buffer.from("x")], listed: true, updatedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    await page.click(".community-filters button:has-text('My games')");
    await page.waitForURL(/\/community\/creators\/user-1$/);
    const card = (title: string) => page.locator(".community-card").filter({ has: page.locator(".community-card-title", { hasText: new RegExp(`^${title}$`) }) });
    await card("Elsewhere").waitFor();
    await card("second").locator("button[aria-label='More game actions']").click();
    await page.locator("[role=menuitem]:has-text('Open project')").waitFor();
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `community-my-games-${scheme}.png`) });
    }
    await page.keyboard.press("Escape");
    await card("Elsewhere").locator("button[aria-label='More game actions']").click();
    if (await page.locator("[role=menuitem]:has-text('Open project')").count()) throw new Error("A game shared elsewhere offers Open project");
    await page.click("[role=menuitem]:has-text('Edit game')");
    const editor = page.locator(".ui-dialog:has-text('Edit game')");
    await editor.getByLabel("Name").fill("Elsewhere Too");
    await editor.getByLabel("Description").fill("Shared from another computer.");
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "community-edit-game.png") });
    await editor.locator("button:has-text('Save')").click();
    await editor.waitFor({ state: "detached" });
    await card("Elsewhere Too").waitFor();
    if (cloud.games.get("game-9")?.title !== "Elsewhere Too" || cloud.games.get("game-9")?.description !== "Shared from another computer.") throw new Error("Edit game didn't reach the cloud");
    // One's own game's page: the link to share, and the same menu; Unpublish goes back to My games without it.
    await card("Elsewhere Too").locator(".community-card-open").click();
    await page.waitForURL(/\/community\/game-9$/);
    await page.click(".community-game-actions button[aria-label='Share']");
    await page.locator(".ui-dialog .share-qr svg, .ui-dialog .share-qr canvas").first().waitFor();
    await page.click(".ui-dialog button[aria-label='Copy game link']");
    await page.locator(".ui-dialog button[aria-label='Link copied']").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".ui-dialog").waitFor({ state: "detached" });
    await page.click(".community-game-actions button[aria-label='More game actions']");
    await page.locator("[role=menuitem]:has-text('Edit game')").waitFor();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "community-game-mine.png") });
    await page.click("[role=menuitem]:has-text('Unpublish')");
    await page.click(".ui-dialog button:has-text('Unpublish')");
    await page.waitForURL(/\/community\/creators\/user-1$/);
    await card("second").waitFor();
    if (await card("Elsewhere Too").count()) throw new Error("The unpublished game is still on My games");
    if (cloud.games.has("game-9") || !cloud.games.has("game-1")) throw new Error("Unpublish took down the wrong game");
    await page.click(".community-back");
    await page.waitForURL(/\/community$/);
    await page.goto(new URL("/settings/agents", page.url()).href);
    step("Community: the community's games with covers, makers and likes, sorted (views too) and searched as OhMyGame's; the heart likes one; a card opens the game's page, where it plays, here or in a new window, with its views and comments; a maker's name opens their page, My games the account's, where each game's menu edits, opens its project or unpublishes it; a game's page copies its link (dark, light, phone)");
  }

  {
    // Agents: the fake Codex is here with its version; Make default sets chat.agent for new chats.
    const codexRow = page.locator(".settings-body .settings-row:has-text('Codex')");
    await codexRow.locator("text=v0.130.0").waitFor();
    // With its subscription's windows, read from it (account/rateLimits/read).
    await codexRow.locator(".agent-usage-inline small:has-text('31%')").waitFor();
    await page.screenshot({ path: path.join(out, "settings-agents-usage.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "settings-agents-usage-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "settings-agents-usage-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    // Its page: Make default, its windows with their resets, and whether pickers show it.
    await codexRow.click();
    await page.waitForURL(/\/settings\/agents\/codex$/);
    await page.click(".settings-detail-head button:has-text('Make default')");
    await page.locator(".settings-detail-head >> text=Default").waitFor();
    if (omg(["config", "get", "chat.agent"]) !== "codex") throw new Error("Make default didn't set chat.agent");
    omg(["config", "unset", "chat.agent", "--yes"]);
    await page.locator(".agent-usage-row").first().waitFor();
    await page.click("[role=switch][aria-label='Show Codex in pickers']");
    await page.locator("[role=switch][aria-label='Show Codex in pickers'][aria-checked=false]").waitFor();
    if (omg(["config", "get", "chat.hidden"]) !== "codex") throw new Error("Show in pickers didn't set chat.hidden");
    omg(["config", "unset", "chat.hidden", "--yes"]);
    await page.screenshot({ path: path.join(out, "settings-agent-page.png") });
    const clientSwitch = page.getByRole("switch", { name: "Report OhMyGame as the client" });
    if (await clientSwitch.count()) throw new Error("Codex shows Claude's client setting");
    await page.click(".settings-detail-head button[aria-label='Agents']");
    await page.waitForURL(/\/settings\/agents$/);
    if (await clientSwitch.count()) throw new Error("Claude's client setting shows outside its detail page");
    await page.locator(".settings-agent-row:has-text('Claude Code')").click();
    await page.waitForURL(/\/settings\/agents\/claude$/);
    await page.waitForSelector('[role=switch][aria-label="Report OhMyGame as the client"][aria-checked=true]');
    await clientSwitch.press("Space");
    await page.waitForSelector('[role=switch][aria-label="Report OhMyGame as the client"][aria-checked=false]:focus');
    if (omg(["config", "get", "chat.claude.identifyAsOhMyGame"]) !== "off") throw new Error("Claude's client setting wasn't saved");
    await page.reload();
    await page.waitForSelector('[role=switch][aria-label="Report OhMyGame as the client"][aria-checked=false]');
    await clientSwitch.click();
    await page.waitForSelector('[role=switch][aria-label="Report OhMyGame as the client"][aria-checked=true]');
    await page.click(".settings-detail-head button[aria-label='Agents']");
    await page.waitForURL(/\/settings\/agents$/);
    // My instructions: saved as chat.instructions, which every agent gets.
    const mine = page.locator(".settings-group[aria-label='My instructions']");
    await mine.locator("textarea").fill("Reply in haiku.");
    await mine.locator("text=15 / 4000 characters").waitFor();
    await mine.locator("button:has-text('Save')").click();
    await mine.locator("text=Saved").waitFor();
    if (omg(["config", "get", "chat.instructions"]) !== "Reply in haiku.") throw new Error("My instructions weren't saved as chat.instructions");
    await page.screenshot({ path: path.join(out, "settings-instructions.png") });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, "settings-instructions-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await mine.screenshot({ path: path.join(out, "settings-instructions-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    omg(["config", "unset", "chat.instructions", "--yes"]);
    step("Settings: Agents shows versions and subscription windows; agent pages set the default and picker visibility; only Claude's page has the persistent client switch; My instructions are saved for every agent (light, dark, phone)");
  }

  if (flags.includes("--lan")) {
    // The phone signs in itself when the computer isn't.
    omg(["account", "logout"]);
    for (const [index, scheme] of (["dark", "light"] as const).entries()) {
      const pair = JSON.parse(omg(["device", "pair", "--json"])).result.data as { url: string; code: string };
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, locale: "en-US", isMobile: true, hasTouch: true, colorScheme: scheme, userAgent: IPHONE });
      const phone = await context.newPage();
      phone.on("pageerror", (error) => console.error(`phone page error: ${error.message}`));
      if (index === 0) await phone.goto(pair.url);
      else {
        await phone.goto(`${new URL(pair.url).origin}/pair`);
        await phone.fill("input", pair.code.toLowerCase().replace("-", ""));
        await phone.screenshot({ path: path.join(out, `phone-pair-${scheme}.png`) });
        await phone.click("button:has-text('Pair')");
      }
      await phone.waitForSelector("text=second", { timeout: 10_000 });
      await phone.screenshot({ path: path.join(out, `phone-list-${scheme}.png`) });
      await phone.tap("text=second");
      const src = await (await phone.waitForSelector("iframe")).getAttribute("src");
      if (new URL(src!).hostname !== new URL(pair.url).hostname) throw new Error(`The phone's game comes from ${src}`);
      await phone.waitForTimeout(1500);
      const frame = phone.frames().find((candidate) => candidate.url().startsWith(src!));
      if (!frame || !(await frame.locator("canvas").count())) throw new Error("The game didn't load on the phone");
      // A finger held on the right of the game: the player heads there.
      const state = () => frame.evaluate("window.__OHMYGAME_PLAYTEST__()") as Promise<{ player: { x: number } }>;
      const before = (await state()).player.x;
      const box = (await (await phone.$("iframe"))!.boundingBox())!;
      const cdp = await context.newCDPSession(phone);
      const finger = [{ x: box.x + box.width * 0.9, y: box.y + box.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: finger });
      await phone.waitForTimeout(600);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const after = (await state()).player.x;
      if (!(after > before + 40)) throw new Error(`Touch didn't move the player (x ${before} → ${after})`);
      await phone.screenshot({ path: path.join(out, `phone-project-${scheme}.png`), fullPage: true });
      await phone.tap("button:has-text('Publish')");
      await phone.tap("[role=menuitem]:has-text('Publish to the OhMyGame community')");
      if (index === 0) {
        await phone.waitForSelector("text=Sign in to publish games.");
        if (await phone.isVisible("text=Continue with GitHub")) throw new Error("The phone offers a browser sign-in it can't finish");
        await phone.fill("input[type=email]", "pat@example.com");
        await phone.tap("button:has-text('Send code')");
        await phone.fill(".sign-in-email input", "123456");
        await phone.tap("form button:has-text('Sign in')");
      }
      await phone.tap(".publication-secondary-actions button:has-text('Publish update')");
      await phone.tap(".publish-dialog .ui-dialog-footer button:has-text('Publish update')");
      await phone.waitForSelector("text=Published successfully");
      await phone.screenshot({ path: path.join(out, `phone-share-${scheme}.png`) });
      // Plain http over the network has no navigator.clipboard: the link still copies, and says so.
      await phone.evaluate("document.addEventListener('copy', () => (window.copied = String(getSelection())))");
      await phone.tap("button[aria-label='Copy game link']");
      await phone.waitForSelector(".publication-copy-status:text-is('Link copied')");
      const copied = (await phone.evaluate("window.copied")) as string | undefined;
      if (!copied?.startsWith("http")) throw new Error(`The phone copied ${copied}`);
      await context.close();
      step(`a phone pairs over ${new URL(pair.url).host} by ${index === 0 ? "QR link" : "typed code"}, plays the game by touch, publishes it and copies its link${index === 0 ? ", signing in by emailed code" : ""} (${scheme})`);
    }
    for (const name of ["iPhone", "iPhone 2"]) omg(["device", "remove", name]);
    if (!omg(["device", "list"]).startsWith("No paired devices")) throw new Error("Devices are left paired");
    step("unpairing both stops the network listener");
  }
  await browser.close();
} finally {
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  await auth.close();
  await cloud.close();
  await skillsMarket.close();
  await pluginIndex.close();
  rmSync(work, { recursive: true, force: true });
}
