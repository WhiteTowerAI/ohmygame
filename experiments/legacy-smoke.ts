// The legacy bridge against the real old daemon: the scenarios the tests run
// against test/fixtures/fake-legacy.ts, so the fake can be kept honest. Run it
// when the bridge or the fake changes.
//
//   OMG_LEGACY_ROOT=<OhMyGame checkout> node experiments/legacy-smoke.ts
//
// Works in a temporary folder with a fresh data folder (no copied settings):
// the default image model there is Codex Image, which runs the local Codex CLI
// and costs nothing extra. Takes a few minutes; one picture is generated.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineCallError, EngineClient } from "../packages/client/src/index.ts";
import { imageModule, legacyModule, projectModule, readPicture, startEngine } from "../packages/engine/src/index.ts";

if (!process.env.OMG_LEGACY_ROOT) {
  console.error("Set OMG_LEGACY_ROOT to an OhMyGame checkout.");
  process.exit(2);
}

const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-legacy-smoke-")));
const home = path.join(work, "home");
const game = path.join(work, "冒烟 game");
mkdirSync(game, { recursive: true });
const engine = await startEngine({ home, modules: [projectModule(), legacyModule(), imageModule()] });
const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });
const results: { step: string; ok: boolean; seconds: number; detail: string }[] = [];

/** Runs one check; `check` returns what to report, or throws why it failed. */
async function step(name: string, check: () => Promise<string>): Promise<void> {
  const started = Date.now();
  let ok = true;
  let detail: string;
  try {
    detail = await check();
  } catch (cause) {
    ok = false;
    detail = cause instanceof EngineCallError ? `${cause.body.code}: ${cause.body.message}` : cause instanceof Error ? cause.message : String(cause);
  }
  const seconds = (Date.now() - started) / 1000;
  results.push({ step: name, ok, seconds, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name} (${seconds.toFixed(1)} s): ${detail.replace(/\s+/g, " ").slice(0, 300)}`);
}

const expect = (condition: boolean, why: string) => {
  if (!condition) throw new Error(why);
};

try {
  await step("the daemon starts and its tools become commands", async () => {
    const response = await fetch(`${engine.url}/v1/catalog?settle=120000`, { headers: { authorization: `Bearer ${engine.token}` } });
    const entries = ((await response.json()) as { entries: { command: string[]; experimental?: boolean }[] }).entries;
    const commands = entries.map((entry) => entry.command.join(" "));
    for (const wanted of ["gen image", "legacy projects", "image bg-models", "models", "legacy status"]) expect(commands.includes(wanted), `missing \`${wanted}\``);
    // Tools the bridge has no name for yet: worth mapping or hiding.
    const unmapped = entries.filter((entry) => entry.experimental && entry.command[0] === "legacy").map((entry) => entry.command.join(" "));
    return `${commands.length} commands; unmapped: ${unmapped.join(", ") || "none"}`;
  });

  await step("a bridged project command outside a project points to init", async () => {
    try {
      await client().run("legacy_inspect_media_models", { media: "image" });
    } catch (cause) {
      if (!(cause instanceof EngineCallError)) throw cause;
      expect(cause.body.code === "conflict" && cause.body.next === "omg init", `got ${JSON.stringify(cause.body)}`);
      return cause.body.message;
    }
    throw new Error("it ran without a project");
  });

  await step("an empty project list says why", async () => {
    const projects = (await client().run("legacy_list_projects", {})).text;
    expect(!projects.startsWith("{") && !projects.startsWith("["), `projects printed raw JSON: ${projects}`);
    return projects;
  });

  await step("init, then the app learns of the project on first use, from a subfolder too", async () => {
    await client().run("project_init", {});
    expect(existsSync(path.join(game, "ohmygame.json")), "no ohmygame.json");
    mkdirSync(path.join(game, "src"), { recursive: true });
    const models = (await client(path.join(game, "src")).run("legacy_inspect_media_models", { media: "image" })).text;
    const file = JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")) as { type?: string };
    expect(file.type === "general", `the app rewrote ohmygame.json: ${JSON.stringify(file)}`);
    const projects = (await client().run("legacy_list_projects", {})).text;
    expect(projects.includes(game), `the app doesn't list ${game}: ${projects.slice(0, 200)}`);
    const bg = (await client().run("legacy_list_background_removal_models", {})).text;
    expect(!bg.startsWith("["), `bg-models printed raw JSON: ${bg}`);
    return `${models.slice(0, 100)} | ${bg.slice(0, 60)}`;
  });

  await step("a transparent sprite, saved where the game wants it", async () => {
    const result = await client().run("legacy_generate_image", { prompt: "a small round green slime monster, pixel art, front view", transparent: true, saveAs: "assets/slime.png" });
    expect(/saved to |^Saved /m.test(result.text), `the result doesn't name the saved file: ${result.text}`);
    expect(result.text.includes("Removed the"), `no cutout: ${result.text}`);
    const picture = await readPicture(path.join(game, "assets", "slime.png"));
    expect(picture.data[3] === 0, "the corner is not transparent");
    return result.text;
  });

  await step("a slow call becomes a job, and cancelling it stops it", async () => {
    const started = await client().call("legacy_generate_image", { prompt: "a wooden crate, pixel art" }, { wait: 1000 });
    expect("job" in started, `expected a job, got ${JSON.stringify(started).slice(0, 200)}`);
    const id = (started as { job: { id: string } }).job.id;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const cancelled = await client().cancel(id);
    const settled = "error" in cancelled ? cancelled : await client().job(id, 60_000);
    if (!("error" in settled) || settled.error.code !== "cancelled") throw new Error(`expected cancelled, got ${JSON.stringify(settled).slice(0, 300)}`);
    return settled.error.message;
  });
} finally {
  await engine.close();
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length} of ${results.length} passed.`);
process.exit(failed.length ? 1 : 0);
