// M25's acceptance, as a person with nothing but OhMyGame and one key would go: a clean engine folder, no Claude
// Code or Codex, so chats use the Pi that comes with it. Home says Pi needs a model; Settings → Providers takes a key
// (a custom provider, pointed at the fake model service in test/fakes.ts); then a game made from Home's card and one
// message, which plays in the Game tab. Screenshots go to <out>.
//
// With --account, M29's: no key at all, only a sign-in to OhMyGame (the fake cloud, whose fake relay hands chats to
// the fake model). Pi chats on the account's models through the engine's gateway, and the account's credits show.
//
//   bun run build:web && node experiments/first-game.ts <out-folder> [--account]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser, PROVIDERS } from "../packages/engine/src/index.ts";
import { FAKE_CODE, FAKE_USER, fakeAuth, fakeCloud, fakeModel } from "../test/fakes.ts";

const [out, flag] = process.argv.slice(2);
if (!out || (flag !== undefined && flag !== "--account")) {
  console.error("Usage: first-game.ts <out-folder> [--account]");
  process.exit(2);
}
const viaAccount = flag === "--account";
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-first-game-"));
const model = await fakeModel();
// Only for --account: the sign-in, and the cloud with its relay in front of the fake model.
const auth = viaAccount ? await fakeAuth() : undefined;
const cloud = viaAccount ? await fakeCloud() : undefined;
if (cloud) cloud.relay.model = model.url;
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
  ...(auth && cloud ? { OMG_AUTH_URL: auth.url, OMG_AUTH_KEY: "fake", OMG_CLOUD_URL: cloud.url } : {}),
};
// Nor an address or a model choice for one, as a session started from an agent has.
for (const name of Object.keys(env)) if (/^(ANTHROPIC|OPENAI|CLAUDE_CODE)_|^CLAUDECODE$/.test(name)) delete env[name];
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
  await page.waitForSelector(".projects-missing:has-text('Pi needs a model to chat'):has(button:has-text('Sign in')):has(button:has-text('Add a key'))");
  await shots("first-no-key");
  if (viaAccount) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, "first-no-key-phone.png") });
    await page.setViewportSize({ width: 1440, height: 900 });
    // Signing in is all: the notice goes once the account's models are Pi's.
    await page.click(".projects-missing button:has-text('Sign in')");
    await page.fill("input[type=email]", FAKE_USER.email);
    await page.click("button:has-text('Send code')");
    await page.fill(".sign-in-email input", FAKE_CODE);
    await page.click("form button:has-text('Sign in')");
    await page.waitForSelector(".sidebar-account:has-text('Pat Example')");
    await page.waitForSelector(".projects-missing", { state: "detached", timeout: 15_000 });
    if (!omg(["doctor"]).includes("✓ Agents")) throw new Error(`The doctor still finds no agent:\n${omg(["doctor"])}`);
    if (!omg(["providers"]).startsWith("OhMyGame's models from your account: gpt-5.1, claude-sonnet-4-5")) throw new Error(`omg providers: ${omg(["providers"]).split("\n")[0]}`);
    await shots("first-signed-in");
    step("Only Pi, no key: Home says Pi needs a model; signing in from it is enough, and the doctor's Agents check passes");
  } else {
    await page.click(".projects-missing button:has-text('Add a key')");
    await page.waitForURL(/\/settings\/providers$/);
    await page.waitForSelector(".settings-catalogue-head h2:has-text('Connect a provider first')");
    step("Only Pi and no key: Home says Pi needs a model, and Add a key opens Providers");
  }
  if (!viaAccount) {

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
  }

  // A game from Home: the Web Game card, then one message.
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
  if (cloud) {
    // Pi asked the engine's gateway, the gateway the relay with the account's key; the relay's own key went on.
    const chats = cloud.relay.seen.filter((seen) => seen.path === "/chat/completions");
    if (chats.length < 2 || !chats.every((seen) => seen.key === "sk-relay-1" && seen.body?.model === "gpt-5.1")) throw new Error(`The relay saw: ${JSON.stringify(chats.map((seen) => [seen.key, seen.body?.model]))}`);
    if (model.requests.filter((request) => request.key === "Bearer upstream").length < 2) throw new Error("The chat didn't go through the relay");
    step("Home's Web Game card and one message: Pi writes the game on the account's credits, through the gateway, and the project takes its name");
  } else {
    if (model.requests.filter((request) => request.key === "Bearer fake-key").length < 2) throw new Error("Pi didn't use the key");
    step("Home's Web Game card and one message: Pi writes the game with the one key, and the project takes its name");
  }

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

  if (viaAccount) {
    // The credits: Settings → Account says what's left and what was spent.
    await page.goto(new URL("/settings/account", page.url()).href);
    await page.waitForSelector("section[aria-label=Credits] .settings-row:has-text('Balance'):has-text('$4.50')");
    await shots("first-credits");
    step("Settings → Account shows the account's credits");
  }

  // Nothing went anywhere else: Pi's files are in the engine's folder, and no key is in them (nor the engine's token).
  const pi = path.join(env.OMG_HOME!, "pi");
  const endpoint = JSON.parse(readFileSync(path.join(env.OMG_HOME!, "run/endpoint.json"), "utf8")) as { token: string };
  for (const file of readdirSync(pi))
    for (const secret of ["fake-key", "sk-relay-1", endpoint.token]) if (file.endsWith(".json") && readFileSync(path.join(pi, file), "utf8").includes(secret)) throw new Error(`${file} has a key`);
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
  await auth?.close();
  await cloud?.close();
  rmSync(work, { recursive: true, force: true });
}
