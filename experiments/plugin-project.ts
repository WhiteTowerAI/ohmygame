// M28's acceptance: a real agent makes a plugin in a plugin project. A temp engine folder with Claude Code (this
// computer's, signed in as it is) as the chat's agent and a fake GitHub; `omg new --kind plugin`, one message asking
// for a plugin with an entry and a page, its questions answered yes. Then, apart from what the agent says it did: the
// plugin checks, `omg plugin dev` puts it in use, its entry runs and its page calls it, it publishes to the fake
// GitHub and installs from there; the project's Plugin panel shows it (dark, light, phone). Screenshots go to <out>.
//
//   bun run build:web && node experiments/plugin-project.ts <out-folder>
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertWebBuilt } from "./web-built.ts";
import { launchBrowser } from "../packages/engine/src/index.ts";
import { startFakeGitHub } from "../test/fixtures/fake-github.ts";

const [out] = process.argv.slice(2);
if (!out) {
  console.error("Usage: plugin-project.ts <out-folder>");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
const root = path.resolve(import.meta.dirname, "..");
assertWebBuilt(root);
const omgBinary = path.join(root, "crates/omg/target/debug/omg");
const work = mkdtempSync(path.join(os.tmpdir(), "omg-plugin-project-"));
const github = await startFakeGitHub("Octo");
const env: Record<string, string | undefined> = {
  ...process.env,
  OMG_HOME: path.join(work, "home"),
  OMG_NODE: process.execPath,
  OMG_NO_BROWSER: "1",
  OMG_LAN_ADDRESS: "127.0.0.1",
  OMG_KEYCHAIN: "file",
  OMG_TEST_ENTRIES: "",
  OMG_GITHUB_API: github.origin,
  OMG_GITHUB_LOGIN: github.origin,
};
const project = path.join(work, "swatches");
const omg = (args: string[], cwd = project) => execFileSync(omgBinary, args, { cwd, env, encoding: "utf8" }).trim();
const json = (args: string[], cwd = project) => JSON.parse(omg([...args, "--json"], cwd)).result.data;
/** As `omg`, without blocking this process, where the fake GitHub answers. */
const omgAsync = (args: string[], cwd = project) =>
  new Promise<string>((resolve, reject) => {
    const child = spawn(omgBinary, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`omg ${args.join(" ")}: ${stderr.trim()}`))));
  });
const step = (message: string) => console.log(`ok   ${message}`);
const started = Date.now();

const MESSAGE =
  "Make this plugin give game makers colour palettes: an entry `palette` that takes `count` (3 to 8, default 5) and an optional `seed` (the same seed gives the same colours) and answers the colours as hex codes, with an example; and make the panel page show them as swatches with a button for a new palette. Check it, put it in use, and try the entry and the page before you say it's done.";

try {
  omg(["new", project, "--kind", "plugin"], work);
  step("omg new --kind plugin made the project with its plugin in plugin/");

  // The message, waited for while its questions are answered yes.
  const sending = new Promise<number | null>((done) => {
    const child = spawn(omgBinary, ["chat", "send", MESSAGE, "--agent", "claude", "--wait", "1800"], { cwd: project, env, stdio: ["ignore", "ignore", "inherit"] });
    child.on("close", done);
  });
  let finished: number | null | undefined;
  void sending.then((code) => (finished = code));
  const answered = new Set<string>();
  while (finished === undefined) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (Date.now() - started > 25 * 60_000) throw new Error("The agent took over 25 minutes");
    let items: { id: string; kind: string; title?: string; answer?: string }[] = [];
    try {
      items = json(["chat", "show"]).items;
    } catch {
      continue;
    }
    for (const item of items.filter((each) => each.kind === "confirm" && !each.answer && !answered.has(each.id))) {
      answered.add(item.id);
      console.log(`     yes to: ${item.title}`);
      omg(["chat", "answer", item.id, "yes"]);
    }
  }
  if (finished !== 0) throw new Error(`omg chat send ended with ${finished}`);
  const shown = json(["chat", "show"]);
  const reply = shown.items.filter((item: { kind: string }) => item.kind === "agent").at(-1)?.text ?? "";
  console.log(`     the agent's last words: ${reply.slice(0, 600)}`);
  console.log(`     ${shown.items.filter((item: { kind: string }) => item.kind === "tool").length} tool steps, ${answered.size} questions, ${Math.round((Date.now() - started) / 1000)} s${shown.usage ? `, ${JSON.stringify(shown.usage)}` : ""}`);
  step("Claude Code made the plugin in one message");

  // Checked here, apart from what the agent says.
  const checked = json(["plugin", "check", "plugin"]);
  if (checked.problems?.length) throw new Error(`omg plugin check found problems: ${checked.problems.join("; ")}`);
  console.log(`     check: ${checked.entries.map((entry: string | { name: string }) => (typeof entry === "string" ? entry : entry.name)).join(", ")}; examples: ${JSON.stringify(checked.examples)}`);
  step("omg plugin check passes, examples and all");
  const linked = json(["plugin", "list"]).plugins.find((plugin: { dev?: boolean }) => plugin.dev);
  if (!linked) omg(["plugin", "dev", "plugin", "--yes"]);
  const name = json(["project", "plugin"]).plugin.name as string;
  const prefix = name.replaceAll("-", "_");
  const first = json(["call", `${prefix}_palette`, "--input", JSON.stringify({ count: 4, seed: "dusk" })]);
  const again = json(["call", `${prefix}_palette`, "--input", JSON.stringify({ count: 4, seed: "dusk" })]);
  const colours = JSON.stringify(first).match(/#[0-9a-f]{6}\b/gi) ?? [];
  if (colours.length < 4) throw new Error(`The palette entry answered no 4 colours: ${JSON.stringify(first)}`);
  if (JSON.stringify(first) !== JSON.stringify(again)) throw new Error("The same seed gave other colours");
  console.log(`     ${name}_palette {count: 4, seed: dusk}: ${colours.join(" ")}`);
  step(`${name} is in use (omg plugin dev); its palette entry answers 4 colours, the same for the same seed`);
  const page = json(["plugin", "ui", name]).html as string;
  if (!page.includes(`${prefix}_palette`)) throw new Error(`Its page doesn't call the palette entry:\n${page.slice(0, 3000)}`);
  step("Its page calls the entry");

  // Published to the fake GitHub, then installed from there as anyone would.
  await omgAsync(["github", "login"]);
  const published = JSON.parse(await omgAsync(["plugin", "publish", "plugin", "--yes", "--json"])).result.data;
  console.log(`     ${published.release} (${published.asset})`);
  omg(["plugin", "remove", name, "--yes"]);
  const installed = await omgAsync(["plugin", "add", `Octo/${name}`, "--yes"]);
  if (!installed.includes(`Installed ${name}`)) throw new Error(`Installing it from GitHub: ${installed}`);
  const fromGitHub = json(["call", `${prefix}_palette`, "--input", JSON.stringify({ count: 4, seed: "dusk" })]);
  if (JSON.stringify(fromGitHub) !== JSON.stringify(first)) throw new Error("The published plugin answers otherwise");
  omg(["plugin", "remove", name, "--yes"]);
  omg(["plugin", "dev", "plugin", "--yes"]);
  step("omg plugin publish put it on the fake GitHub, and omg plugin add Octo/<name> installs it from there");

  // The project as a person sees it: the Plugin panel, the command tried from its form, the page.
  const browser = await launchBrowser();
  const view = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  view.on("pageerror", (error) => console.error(`page error: ${error.message}`));
  await view.goto(JSON.parse(omg(["open", "--no-browser", "--json"], work)).result.data.url);
  // Signed in once Home shows.
  await view.waitForSelector(".sidebar");
  await view.goto(new URL(`/p/${path.basename(project)}`, view.url()).href);
  await view.waitForSelector(".plugin-builder :text('In use')").catch(async (cause) => {
    await view.screenshot({ path: path.join(out, "plugin-made-failed.png") });
    throw cause;
  });
  await view.click(".plugin-builder-command button:has-text('Try')");
  await view.click(".plugin-builder-form button:has-text('Run')");
  await view.waitForSelector(".plugin-builder-answer");
  await view.frameLocator(".plugin-builder-page iframe.plugin-panel").locator("body").waitFor();
  await view.waitForTimeout(1500);
  for (const scheme of ["dark", "light"] as const) {
    await view.emulateMedia({ colorScheme: scheme });
    await view.waitForTimeout(1000);
    await view.screenshot({ path: path.join(out, `plugin-made-${scheme}.png`) });
  }
  await view.setViewportSize({ width: 390, height: 844 });
  await view.waitForTimeout(1000);
  await view.screenshot({ path: path.join(out, "plugin-made-phone.png") });
  await browser.close();
  step("The project's Plugin panel shows it in use, tries its command from a form and shows its page (dark, light, phone)");
  console.log(`     plugin files: ${readFileSync(path.join(project, "plugin", "omg-plugin.json"), "utf8").length} bytes of manifest; took ${Math.round((Date.now() - started) / 1000)} s`);
} finally {
  try {
    omg(["stop", "--no-start"], work);
  } catch {}
  github.close();
  // The agent may still be finishing a write when its engine stops.
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
