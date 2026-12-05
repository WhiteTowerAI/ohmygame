// M25's acceptance, as a person with nothing but OhMyGame and one key would go: a clean engine folder, no Claude
// Code or Codex, so chats use the Pi that comes with it. Home says Pi needs a key; Settings → Providers takes one
// (a custom provider, pointed at the fake model service in test/fakes.ts); then a game made from Home's card and one
// message, which plays in the Game tab. Screenshots go to <out>.
//
//   bun run build:web && node experiments/first-game.ts <out-folder>
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser, PROVIDERS } from "../packages/engine/src/index.ts";
import { fakeModel } from "../test/fakes.ts";

const [out] = process.argv.slice(2);
if (!out) {
  console.error("Usage: first-game.ts <out-folder>");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-first-game-"));
const model = await fakeModel();
const env: Record<string, string | undefined> = {
  ...process.env,
  // A person's own folder that has never seen OhMyGame or Pi.
  HOME: path.join(work, "user"),
  OMG_HOME: path.join(work, "user/.ohmygame-next"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_LAN_ADDRESS: "127.0.0.1",
  OMG_KEYCHAIN: "file",
  OMG_TEST_ENTRIES: "",
  OMG_CLAUDE: path.join(work, "no-claude"),
  OMG_CODEX: path.join(work, "no-codex"),
  OMG_PI: undefined,
};
// Keys this computer's environment has for real providers would make it not clean.
for (const provider of PROVIDERS) if (provider.pi) delete env[provider.pi.env];
mkdirSync(env.HOME!, { recursive: true });
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();
const step = (message: string) => console.log(`ok   ${message}`);

try {
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
  const shots = async (name: string) => {
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${name}-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
  };

  // Only Pi, without a key: Home says so and leads to Providers.
  if (!/^pi\s+Pi\s+\d/m.test(omg(["agents"]))) throw new Error(`Pi isn't the agent here:\n${omg(["agents"])}`);
  await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
  await page.waitForSelector(".projects-missing:has-text('Pi needs a key to chat')");
  await shots("first-no-key");
  await page.click(".projects-missing button:has-text('Add a key')");
  await page.waitForURL(/\/settings\/providers$/);
  await page.waitForSelector(".settings-catalogue-head h2:has-text('Connect a provider first')");
  step("Only Pi and no key: Home says Pi needs a key, and Add a key opens Providers");

  // One key: a custom provider at the fake service, whose models it lists.
  await page.click(".settings-catalogue-head button:has-text('Custom')");
  await page.fill(".ui-dialog input >> nth=0", "Fake Co");
  await page.fill(".ui-dialog input >> nth=1", model.url);
  await page.fill(".ui-dialog input >> nth=2", "fake-key");
  await page.click(".ui-dialog button:has-text('Add')");
  await page.waitForSelector("section[aria-label=Added] .settings-provider-row:has-text('Fake Co')");
  await shots("first-provider");
  if (!omg(["doctor"]).includes("✓ Agents")) throw new Error(`The doctor still finds no agent:\n${omg(["doctor"])}`);
  step("Custom adds the service with its key; the doctor's Agents check passes");

  // A game from Home: the Web Game card, then one message.
  await page.click(".settings-nav-back");
  await page.goto(new URL("/", page.url()).href);
  await page.waitForSelector(".home-first h1");
  if (await page.locator(".projects-missing").count()) throw new Error("Home still says something is missing");
  await page.click(".new-game-card:has-text('Web Game')");
  await page.waitForURL(/\/p\/my-game$/);
  const field = "textarea[aria-label=Message]";
  await page.fill(field, "make a dodge game, call it Dodge");
  await page.press(field, "Enter");
  await page.waitForSelector("text=Made it: the arrow keys move the green square.", { timeout: 60_000 });
  await page.waitForURL(/\/p\/Dodge$/, { timeout: 30_000 }).catch((cause: unknown) => {
    console.error(`at ${page.url()}; projects:\n${omg(["projects"])}\nmodel requests:\n${model.requests.map((request) => `${request.model} ${String(JSON.stringify(request.messages.at(-1)?.content ?? "")).slice(0, 200)}`).join("\n")}`);
    throw cause;
  });
  // New projects go in the person's ~/Games.
  const game = path.join(env.HOME!, "Games", "Dodge");
  if (!readFileSync(path.join(game, "index.html"), "utf8").includes("window.game")) throw new Error("The agent's game isn't in the project");
  if (model.requests.filter((request) => request.key === "Bearer fake-key").length < 2) throw new Error("Pi didn't use the key");
  step("Home's Web Game card and one message: Pi writes the game with the one key, and the project takes its name");

  // It plays: the Game tab runs it and the arrow keys move the square.
  await page.getByRole("tab", { name: "Game", exact: true }).click().catch(() => {});
  const preview = omg(["preview"], game);
  let frame = page.frames().find((each) => each.url().startsWith(preview));
  for (let tries = 0; !frame && tries < 50; tries++) {
    await page.waitForTimeout(100);
    frame = page.frames().find((each) => each.url().startsWith(preview));
  }
  if (!frame) throw new Error("The Game tab doesn't show the game");
  await frame.waitForFunction("window.game && window.game.frames > 10");
  await frame.click("canvas");
  for (let press = 0; press < 3; press++) await frame.press("canvas", "ArrowRight");
  await frame.waitForFunction("window.game.x === 180");
  await shots("first-game");
  step("The Game tab plays it: the arrow keys move the square");

  // Nothing went anywhere else: Pi's files are in the engine's folder, and no key is in them.
  const pi = path.join(env.OMG_HOME!, "pi");
  for (const file of readdirSync(pi)) if (file.endsWith(".json") && readFileSync(path.join(pi, file), "utf8").includes("fake-key")) throw new Error(`${file} has the key`);
  if (existsSync(path.join(env.HOME!, ".pi"))) throw new Error("Pi wrote to ~/.pi");
  step("Pi's settings stay in the engine's folder, and its files don't hold the key");
  await browser.close();
} finally {
  try {
    omg(["stop", "--no-start"]);
  } catch {
    // Not running.
  }
  await model.close();
  rmSync(work, { recursive: true, force: true });
}
