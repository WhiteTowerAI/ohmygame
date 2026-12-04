// Clicks through the web UI the way a person would, against a fresh engine in
// a temp folder, and fails on the first step that doesn't work. Screenshots go
// to <out>. For checking UI behaviour, next to web-shots.ts for looks.
//
//   bun run build:web && node experiments/web-flows.ts <out-folder> [--lan]
//
// Always: New game, then Playtest, then chatting with the test entries' fake
// agent (streaming, a question, tool steps, stop, a message from `omg chat`, a
// second chat), then a paid job shows as generating, then signing in by
// emailed code (against a fake sign-in service) and out again.
// --lan: also pairs a phone-sized browser over this computer's real network
// address (by QR link and by typed code), plays through it, unpairs. The
// listener is gone when the script ends.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchBrowser } from "../packages/engine/src/index.ts";
import { fakeAuth, fakeCloud } from "../test/fakes.ts";

const [out, ...flags] = process.argv.slice(2);
if (!out) {
  console.error("Usage: web-flows.ts <out-folder> [--lan]");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "..");
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-web-flows-"));
// Fake sign-in service and cloud: pat@example.com signs in with the code 123456.
const auth = await fakeAuth();
const cloud = await fakeCloud();
const env: Record<string, string | undefined> = {
  ...process.env,
  OMG_HOME: path.join(work, "home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_TEST_ENTRIES: "1",
  OMG_AUTH_URL: auth.url,
  OMG_AUTH_KEY: "fake",
  OMG_CLOUD_URL: cloud.url,
  // Fake sessions stay out of this person's keychain.
  OMG_KEYCHAIN: "file",
};
if (!flags.includes("--lan")) env.OMG_LAN_ADDRESS = "127.0.0.1";
else delete env.OMG_LAN_ADDRESS;
const omg = (args: string[], cwd = work) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();
const step = (message: string) => console.log(`ok   ${message}`);
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

try {
  omg(["new", "first"]);
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (error) => console.error(`page error: ${error.message}`));

  await page.goto(JSON.parse(omg(["open", "--no-browser", "--json"])).result.data.url);
  await page.waitForSelector("text=first");
  step("omg open signs in and lists the project");

  await page.click("text=New game");
  const suggested = await page.inputValue("input");
  if (!suggested.endsWith("/my-game")) throw new Error(`New game suggested ${suggested}`);
  await page.fill("input", path.join(work, "second"));
  await page.click("button:has-text('Create')");
  await page.waitForURL(/\/p\/second$/);
  await page.waitForSelector("text=Not played yet.");
  step(`New game suggests a folder beside the others and opens the new project`);

  await page.click("button:has-text('Playtest')");
  await page.waitForSelector("text=No errors", { timeout: 60_000 });
  const shots = await page.locator("section img").count();
  if (shots !== 3) throw new Error(`Playtest showed ${shots} screenshots, not 3`);
  await page.screenshot({ path: path.join(out, "after-playtest.png") });
  step("Playtest shows three screenshots and no errors");

  const field = "textarea[aria-label=Message]";
  await page.waitForSelector("text=Tell Fake agent what to make or change.");
  await page.fill(field, "hello there");
  await page.press(field, "Enter");
  await page.waitForSelector("text=You said: hello there");
  if ((await page.inputValue(field)) !== "") throw new Error("The field kept the sent message");
  step("Chat: a message gets the agent's reply");

  await page.fill(field, "use a tool, then ask");
  await page.press(field, "Enter");
  await page.waitForSelector("text=Write notes.txt");
  await page.waitForSelector("text=Waiting for your answer");
  await page.screenshot({ path: path.join(out, "chat-question.png") });
  await page.click("button:has-text('Always')");
  await page.waitForSelector("text=Got always.");
  await page.waitForSelector("text=Write notes.txt · Always");
  await page.click("summary:has-text('Ran omg status')");
  await page.waitForSelector("pre:has-text('engine running')");
  step("Chat: a question waits as a card and is answered there; tool steps open for their output");

  await page.fill(field, "slow please");
  await page.press(field, "Enter");
  await page.click("button[aria-label=Stop]", { timeout: 5000 });
  await page.waitForSelector("text=Stopped.");
  await page.waitForSelector("button[aria-label=Send]");
  step("Chat: Stop ends a turn");

  omg(["chat", "send", "from the terminal"], path.join(work, "second"));
  await page.waitForSelector("text=You said: from the terminal");
  step("Chat: a message sent with omg chat shows up live");

  await page.click("button:has-text('New chat')");
  await page.waitForSelector("text=Tell Fake agent what to make or change.");
  await page.fill(field, "a second chat");
  await page.press(field, "Enter");
  await page.waitForSelector("text=You said: a second chat");
  await page.click("button:has-text('a second chat')");
  await page.waitForSelector("[role=menuitem]:has-text('hello there')");
  await page.screenshot({ path: path.join(out, "chat-list.png") });
  await page.click("[role=menuitem]:has-text('hello there')");
  await page.waitForSelector("text=You said: from the terminal");
  step("Chat: New chat starts another; the list switches between them");

  const slow = spawn(omgBinary, ["test", "slow", "8000"], { cwd: work, env, stdio: "ignore" });
  await page.click("text=Projects");
  await page.waitForSelector("text=1 generating", { timeout: 5000 });
  await page.screenshot({ path: path.join(out, "generating.png") });
  await page.waitForSelector("text=1 generating", { state: "detached", timeout: 15_000 });
  slow.kill();
  step("a paid job shows as generating, then goes");

  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.click("button:has-text('Sign in')");
    await page.waitForSelector("text=Continue with GitHub");
    await page.screenshot({ path: path.join(out, `sign-in-${scheme}.png`) });
    await page.fill("input[type=email]", "pat@example.com");
    await page.click("button:has-text('Email me a code')");
    await page.fill("input[aria-label=Code]", "000000");
    await page.click("form button:has-text('Sign in')");
    await page.waitForSelector("text=That code is wrong or has expired.");
    if (!(await page.isEnabled("form button:has-text('Sign in')"))) throw new Error("Sign in stays disabled after a wrong code");
    await page.screenshot({ path: path.join(out, `sign-in-code-${scheme}.png`) });
    await page.fill("input[aria-label=Code]", "123456");
    await page.click("form button:has-text('Sign in')");
    await page.click("[aria-label='Account: Pat Example']");
    await page.waitForSelector("text=pat@example.com");
    await page.screenshot({ path: path.join(out, `signed-in-${scheme}.png`) });
    if (omg(["whoami"]) !== "Signed in as Pat Example (pat@example.com).") throw new Error("The engine isn't signed in");
    await page.click("button:has-text('Sign out')");
    await page.waitForSelector("button:has-text('Sign in')");
    if (!omg(["whoami"]).startsWith("Not signed in")) throw new Error("The engine is still signed in");
  }
  step("signing in by emailed code from the top bar, a wrong code first, then out again (dark and light)");

  // Share asks to sign in first, right there.
  await page.goto(new URL("/p/second", page.url()).href);
  await page.click("button:has-text('Share')");
  await page.waitForSelector("text=Sign in to share your game.");
  await page.fill("input[type=email]", "pat@example.com");
  await page.click("button:has-text('Email me a code')");
  await page.fill("input[aria-label=Code]", "123456");
  await page.click("form button:has-text('Sign in')");
  await page.waitForSelector("text=It won't be listed in the community.");
  await page.waitForSelector("[aria-label='Account: Pat Example']");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: path.join(out, `share-preview-${scheme}.png`) });
  }
  await page.click("[data-slot=popover] button:has-text('Share')");
  await page.waitForSelector("[aria-label='QR code of the link']");
  if (!(await page.isVisible("text=ohmygame.example/g/game-1"))) throw new Error("The link isn't shown");
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.screenshot({ path: path.join(out, `share-done-${scheme}.png`) });
  }
  await page.click("button:has-text('Share this version')");
  await page.waitForSelector("button:has-text('Share this version'):not([aria-busy])");
  const versions = cloud.games.get("game-1")?.deployments.length;
  if (versions !== 2) throw new Error(`Sharing again made ${versions} versions, not 2`);
  step("Share signs in where it is, previews, shares with a link and QR code, and shares a new version (dark and light)");

  if (flags.includes("--lan")) {
    // The phone signs in itself when the computer isn't.
    omg(["logout"]);
    for (const [index, scheme] of (["dark", "light"] as const).entries()) {
      const pair = JSON.parse(omg(["pair", "--json"])).result.data as { url: string; code: string };
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: scheme, userAgent: IPHONE });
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
      await phone.tap("button:has-text('Share')");
      if (index === 0) {
        await phone.waitForSelector("text=Sign in to share your game.");
        if (await phone.isVisible("text=Continue with GitHub")) throw new Error("The phone offers a browser sign-in it can't finish");
        await phone.fill("input[type=email]", "pat@example.com");
        await phone.tap("button:has-text('Email me a code')");
        await phone.fill("input[aria-label=Code]", "123456");
        await phone.tap("form button:has-text('Sign in')");
      }
      await phone.waitForSelector("text=Share this version");
      await phone.tap("button:has-text('Share this version')");
      await phone.waitForSelector("button:has-text('Share this version'):not([aria-busy])");
      await phone.screenshot({ path: path.join(out, `phone-share-${scheme}.png`) });
      await context.close();
      step(`a phone pairs over ${new URL(pair.url).host} by ${index === 0 ? "QR link" : "typed code"}, plays the game by touch and shares it${index === 0 ? ", signing in by emailed code" : ""} (${scheme})`);
    }
    for (const name of ["iPhone", "iPhone 2"]) omg(["unpair", name]);
    if (!omg(["devices"]).startsWith("No paired devices")) throw new Error("Devices are left paired");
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
  rmSync(work, { recursive: true, force: true });
}
