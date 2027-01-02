// The real `omg` binary against a real engine it starts itself, in a temp home.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { claudeDriver, codexDriver, findWebKit, flagName, piDriver, writePicture, writeZip } from "../packages/engine/src/index.ts";
import { schemaPatternProblem } from "../packages/engine/src/core/catalog.ts";
import { unzip } from "../packages/engine/src/core/zip.ts";
import { TAR } from "../packages/engine/src/core/process.ts";
import { packageName } from "../packages/engine/src/update/module.ts";
import { ENDPOINT_FILE, type Catalog, type Endpoint, type PluginEventData } from "../packages/protocol/src/index.ts";
import { EngineClient } from "../packages/client/src/index.ts";
import { AUDIO_MODEL, FAKE_USER, VOXA_MODEL, WAV, fakeAuth, fakeCloud, fakeExamples, fakeProxy, noPluginAgents, pause, PIXEL, programFile, writeProgram } from "./fakes.ts";
import { startFakeGitHub } from "./fixtures/fake-github.ts";

const root = path.resolve(import.meta.dirname, "..");
const binary = path.join(root, `crates/omg/target/debug/omg${process.platform === "win32" ? ".exe" : ""}`);
let home: string;

/** How Claude Code says to install it here. */
const claudeInstall = process.platform === "win32" ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash";
/** The agents bundled plugins add, as not on this computer whatever it has. */
const NO_PLUGIN_AGENTS = noPluginAgents("/nonexistent/agent");

function run(options: { home: string; cwd?: string; env?: Record<string, string>; input?: string }, args: string[]) {
  const result = spawnSync(binary, args, {
    cwd: options.cwd ?? options.home,
    encoding: "utf8",
    ...(options.input !== undefined ? { input: options.input } : {}),
    env: { ...process.env, ...NO_PLUGIN_AGENTS, OMG_HOME: options.home, OMG_TEST_ENTRIES: "1", OMG_NODE: process.execPath, NO_COLOR: "1", OMG_LAN_ADDRESS: "127.0.0.1", ...options.env },
    timeout: 30_000,
  });
  return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

const omg = (...args: string[]) => run({ home }, args);

/** As `run`, without blocking this process: for tests whose fakes answer from here. */
function runAsync(options: { home: string; cwd?: string; env?: Record<string, string> }, args: string[], onStderr?: (text: string) => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(binary, args, { cwd: options.cwd ?? options.home, env: { ...process.env, ...NO_PLUGIN_AGENTS, OMG_HOME: options.home, OMG_TEST_ENTRIES: "1", OMG_NODE: process.execPath, NO_COLOR: "1", OMG_LAN_ADDRESS: "127.0.0.1", ...options.env } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
    onStderr?.(stderr);
  });
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() })));
}

beforeAll(() => {
  execFileSync("cargo", ["build", "-q", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
  home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-")));
}, 180_000);

afterAll(() => {
  if (home) omg("stop", "--no-start");
  rmSync(home, { recursive: true, force: true, maxRetries: 20 });
});

describe("before the engine runs", () => {
  test("prints the version and help without starting it", () => {
    expect(omg("--version")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^omg \S+ \(protocol 1\)$/) });
    const help = omg();
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Run `omg status` to start it");
    expect(existsSync(path.join(home, "run/endpoint.json"))).toBe(false);
  });

  test("setup installs the Skill and registers omg mcp for Codex", () => {
    const user = path.join(home, "user");
    const env = { HOME: user, CODEX_HOME: path.join(user, ".codex") };
    const skill = readFileSync(path.join(root, "skills/ohmygame/SKILL.md"), "utf8");
    expect(run({ home, env }, ["setup", "agy"])).toMatchObject({ code: 0, stderr: expect.stringContaining("Antigravity CLI isn't on this computer yet") });
    expect(readFileSync(path.join(user, ".agents/skills/ohmygame/SKILL.md"), "utf8")).toBe(skill);
    expect(existsSync(path.join(user, ".codex/config.toml"))).toBe(false);
    expect(run({ home, env }, ["setup", "antigravity"])).toMatchObject({ code: 0, stderr: expect.stringContaining("agy login") });
    expect(run({ home, env }, ["setup", "opencode"])).toMatchObject({ code: 0, stderr: expect.stringContaining("opencode auth login") });
    expect(existsSync(path.join(user, ".codex/config.toml"))).toBe(false);
    expect(run({ home, env }, ["setup", "claude"]).code).toBe(0);
    expect(run({ home, env }, ["setup", "codex"]).code).toBe(0);
    expect(readFileSync(path.join(user, ".claude/skills/ohmygame/SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(path.join(user, ".agents/skills/ohmygame/SKILL.md"), "utf8")).toBe(skill);
    expect(readFileSync(path.join(user, ".codex/config.toml"), "utf8")).toContain(`command = ${JSON.stringify(realpathSync(binary))}\nargs = ["mcp"]`);
    expect(run({ home, env }, ["setup", "cursor"]).code).toBe(2);
    // Plain `setup` picks an installed CLI agent (Claude Code, Codex, Antigravity CLI, OpenCode), else Pi.
    const bare = { ...env, OMG_CLAUDE: path.join(user, "no-claude"), OMG_CODEX: path.join(user, "no-codex") };
    expect(run({ home, env: bare }, ["setup"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Pi comes with OhMyGame and already has the ohmygame Skill"), stderr: expect.stringContaining("add one in OhMyGame's Settings") });
    const fakeAgy = writeProgram(path.join(user, "bin/agy"), "");
    const agyUser = path.join(home, "agy-user");
    expect(run({ home, env: { ...bare, HOME: agyUser, OMG_ANTIGRAVITY: fakeAgy } }, ["setup"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed the ohmygame Skill") });
    expect(readFileSync(path.join(agyUser, ".agents/skills/ohmygame/SKILL.md"), "utf8")).toBe(skill);
    expect(run({ home, env }, ["setup", "pi"]).stdout).toContain("Pi comes with OhMyGame");
  });

  test("examples: listed, and a project started from one plays", async () => {
    const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-examples-")));
    const source = path.join(other, "source");
    mkdirSync(source);
    const page = '<title>Cloud Step Farm</title><script>window.__OHMYGAME_PLAYTEST__ = { crops: 5 };</script>';
    writeFileSync(path.join(source, "index.html"), page);
    await writeZip(source, [{ path: "index.html", bytes: Buffer.byteLength(page) }], path.join(other, "farm.zip"));
    const commit = JSON.parse(readFileSync(path.join(root, "packages/engine/src/project/examples/catalog.json"), "utf8")).source.commit as string;
    const examples = await fakeExamples(commit, { "cloud-step-farm/files": readFileSync(path.join(other, "farm.zip")) });
    try {
      const env = { OMG_EXAMPLES_URL: examples.url };
      expect((await runAsync({ home: other, env }, ["examples"])).stdout).toContain("cloud-step-farm");
      const examplePlayed = JSON.parse((await runAsync({ home: other, env }, ["example", "play", "cloud-step-farm", "--json"])).stdout);
      expect(examplePlayed.result.data).toMatchObject({ id: "cloud-step-farm", name: "Cloud Step Farm", url: expect.stringMatching(/^http:\/\/localhost:\d+\/$/) });
      expect(await (await fetch(examplePlayed.result.data.url)).text()).toBe(page);
      expect(await runAsync({ home: other, env }, ["example", "play", "no-such-example"])).toMatchObject({ code: 1, stderr: expect.stringContaining("There is no example no-such-example") });
      expect(await runAsync({ home: other, env }, ["new", "farm", "--example", "cloud-step-farm"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Made farm from the example Cloud Step Farm: index.html, ohmygame.json.") });
      const played = JSON.parse((await runAsync({ home: other, cwd: path.join(other, "farm"), env }, ["play", "--json"])).stdout);
      expect(played.result.data).toMatchObject({ title: "Cloud Step Farm", state: { crops: 5 }, errors: [] });

      // Pointing examples.url at a local ohmygame-examples folder lists and starts projects offline.
      run({ home: other }, ["stop", "--no-start"]);
      const localCheckout = path.join(other, "ohmygame-examples");
      mkdirSync(path.join(localCheckout, "web-game/mini-chess"), { recursive: true });
      writeFileSync(
        path.join(localCheckout, "catalog.json"),
        JSON.stringify({
          version: 1,
          examples: [{ id: "mini-chess", type: "web-game", name: "Mini Chess", description: "Crystal chess", path: "web-game/mini-chess", plugins: ["galgame"] }],
        }),
      );
      writeFileSync(path.join(localCheckout, "web-game/mini-chess/index.html"), "<title>Mini Chess</title>");
      expect(run({ home: other }, ["config", "set", "examples.url", localCheckout])).toMatchObject({ code: 0 });
      expect(run({ home: other }, ["examples"]).stdout).toContain("mini-chess  Mini Chess  Crystal chess");
      expect(run({ home: other }, ["new", "my-chess", "--example", "mini-chess"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Made my-chess from the example Mini Chess") });
      expect(JSON.parse(readFileSync(path.join(other, "my-chess", "ohmygame.json"), "utf8"))).toEqual({ title: "Mini Chess", plugins: ["galgame"] });
      expect(JSON.parse(run({ home: other, cwd: path.join(other, "my-chess") }, ["plugin", "list", "--json"]).stdout).result.data.starred).toEqual(["galgame"]);
    } finally {
      run({ home: other }, ["stop", "--no-start"]);
      await examples.close();
      rmSync(other, { recursive: true, force: true, maxRetries: 20 });
    }
  }, 60_000);

  test("omg share list lists the account's shared games; omg share remove --game takes one down from anywhere; omg community lists the community", async () => {
    const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-shares-")));
    const cloud = await fakeCloud();
    try {
      const env = { OMG_CLOUD_URL: cloud.url, OMG_AUTH_URL: "http://auth.invalid", OMG_AUTH_KEY: "key" };
      const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
      writeFileSync(path.join(other, "account.json"), JSON.stringify(account), { mode: 0o600 });
      cloud.relay.models = [AUDIO_MODEL, VOXA_MODEL, { ...VOXA_MODEL, id: "cloud-hyper3d/Sketch" }, { ...VOXA_MODEL, id: "video", modalities: { input: ["text"], output: ["video"] }, endpoints: ["openai-video"] }];
      cloud.games.set("game-7", { id: "game-7", title: "Moon Hop", deployments: [Buffer.from("x")], updatedAt: "2026-01-01T00:00:00.000Z" });
      expect(await runAsync({ home: other, env }, ["share", "list"])).toMatchObject({ code: 0, stdout: "game-7  Moon Hop  unlisted  https://ohmygame.example/g/game-7  (not from a project here)" });
      expect(await runAsync({ home: other, env }, ["share", "remove", "--game", "game-7"])).toMatchObject({ code: 7, stdout: expect.stringContaining('Deletes "Moon Hop" from OhMyGame') });
      expect(await runAsync({ home: other, env }, ["share", "remove", "--game", "game-7", "--yes"])).toMatchObject({ code: 0, stdout: 'Deleted "Moon Hop". https://ohmygame.example/g/game-7 no longer works.' });
      expect(cloud.games.size).toBe(0);
      // The community, which anyone can look at.
      cloud.others.push({ id: "game-42", title: "Slime Hop", author: "Sam", views: 12, likes: 3 });
      expect(await runAsync({ home: other, env }, ["community", "--limit", "5"])).toMatchObject({ code: 0, stdout: "Slime Hop  by Sam  12 views, 3 likes  https://ohmygame.example/g/game-42" });
      // What the page filters and searches by.
      expect(JSON.parse((await runAsync({ home: other, env }, ["community", "--json"])).stdout).result.data.games[0]).toMatchObject({ firstListedAt: "2026-11-01T00:00:00.000Z", description: "Slime Hop, a game by Sam" });
      // One game's page, and liking it as the account signed in: once, and taken back.
      expect(await runAsync({ home: other, env }, ["community", "game-42"])).toMatchObject({ code: 0, stdout: "Slime Hop  by Sam\n12 views, 3 likes, 0 comments\nSlime Hop, a game by Sam\nhttps://ohmygame.example/g/game-42" });
      expect(await runAsync({ home: other, env }, ["like", "game-42"])).toMatchObject({ code: 0, stdout: "You like it: 4 likes." });
      expect(JSON.parse((await runAsync({ home: other, env }, ["community", "--json"])).stdout).result.data.games[0]).toMatchObject({ likes: 4, liked: true });
      expect(await runAsync({ home: other, env }, ["like", "game-42", "--off"])).toMatchObject({ code: 0, stdout: "Took your like back: 3 likes." });
      expect(await runAsync({ home: other, env }, ["community", "game-0"])).toMatchObject({ stderr: expect.stringContaining("The community has no game game-0.") });
      // Its maker's page, and the account's own.
      expect(await runAsync({ home: other, env }, ["creator", "author-0"])).toMatchObject({ code: 0, stdout: "Sam: 1 game, 3 likes\ngame-42  Slime Hop  https://ohmygame.example/g/game-42" });
      expect(await runAsync({ home: other, env }, ["creator"])).toMatchObject({ code: 0, stdout: "Pat Example: 0 games, 0 likes" });
      // Comments: written as the account, read a page at a time, and deleted again.
      cloud.commentPage = 1;
      // Public: without --yes it only says what it would post.
      expect(await runAsync({ home: other, env }, ["comment", "add", "game-42", "First!"])).toMatchObject({ code: 7, stdout: "Posts this comment on game-42 for everyone to read, under your name:\nFirst!" });
      expect(cloud.comments.size).toBe(0);
      expect(await runAsync({ home: other, env }, ["comment", "add", "game-42", "First!", "--yes"])).toMatchObject({ code: 0, stdout: "Commented (1 comment now)." });
      expect(await runAsync({ home: other, env }, ["comment", "add", "game-42", "  Nice jumps\nand slimes  ", "--yes"])).toMatchObject({ code: 0, stdout: "Commented (2 comments now)." });
      expect(await runAsync({ home: other, env }, ["comment", "add", "game-42", "x".repeat(501), "--yes"])).toMatchObject({ code: 2, stderr: expect.stringContaining("at most 500 characters; this one has 501") });
      const page = JSON.parse((await runAsync({ home: other, env }, ["comment", "list", "game-42", "--json"])).stdout).result.data;
      expect(page).toMatchObject({ comments: [{ body: "Nice jumps\nand slimes", author: FAKE_USER.name, authorId: FAKE_USER.id }], nextCursor: "1" });
      expect(await runAsync({ home: other, env }, ["comment", "list", "game-42", "--cursor", "1"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Pat Example \(.+\):\n  First!$/) });
      expect(await runAsync({ home: other, env }, ["comment", "remove", page.comments[0].id])).toMatchObject({ code: 0, stdout: "Deleted the comment." });
      expect(await runAsync({ home: other, env }, ["comment", "remove", page.comments[0].id])).toMatchObject({ stderr: expect.stringContaining(`You have no comment ${page.comments[0].id}.`) });
      expect(await runAsync({ home: other, env }, ["community", "game-42"])).toMatchObject({ stdout: expect.stringContaining("12 views, 3 likes, 1 comment\n") });
      // omg share publish puts a game in the community, and says its link once.
      const moon = path.join(other, "moon");
      mkdirSync(moon);
      writeFileSync(path.join(moon, "index.html"), "<title>Moon</title>");
      writeFileSync(path.join(moon, "ohmygame.json"), "{}");
      const shared = await runAsync({ home: other, cwd: moon, env }, ["share", "publish", "--yes"]);
      expect(shared).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Shared "Moon" in OhMyGame's community: https:\/\/ohmygame\.example\/g\/game-\d+$/) });
      expect([...cloud.games.values()].map((game) => game.listed)).toEqual([true]);
      // Its page name changes after a look at whether it's free.
      expect(await runAsync({ home: other, cwd: moon, env }, ["share", "rename", "moon-base"])).toMatchObject({ code: 7, stdout: expect.stringMatching(/^Moves "Moon" to https:\/\/ohmygame\.example\/g\/moon-base;/) });
      expect(await runAsync({ home: other, cwd: moon, env }, ["share", "rename", "moon-base", "--yes"])).toMatchObject({ code: 0, stdout: '"Moon" is now at https://ohmygame.example/g/moon-base' });
      // Its title and description change without sharing it again; the project keeps them for the next share.
      expect(await runAsync({ home: other, cwd: moon, env }, ["share", "edit"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Nothing to change") });
      expect(await runAsync({ home: other, cwd: moon, env }, ["share", "edit", "--title", "Moon Base"])).toMatchObject({ code: 7, stdout: 'Shows "Moon" in the community as "Moon Base", with no description.' });
      expect(await runAsync({ home: other, cwd: moon, env }, ["share", "edit", "--title", "Moon Base", "--description", " Hop between craters. ", "--yes"])).toMatchObject({ code: 0, stdout: '"Moon Base" is updated in the community: https://ohmygame.example/g/moon-base' });
      expect([...cloud.games.values()].map((game) => [game.title, game.description, game.deployments.length])).toEqual([["Moon Base", "Hop between craters.", 1]]);
      expect(JSON.parse(readFileSync(path.join(moon, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ title: "Moon Base", description: "Hop between craters." });
      // Another project can take over publishing an existing cloud game with --game, and rename --game works from anywhere.
      const moonGameId = [...cloud.games.keys()][0]!;
      const moonCopy = path.join(other, "moon-copy");
      mkdirSync(moonCopy);
      writeFileSync(path.join(moonCopy, "index.html"), "<title>Moon Copy</title>");
      writeFileSync(path.join(moonCopy, "ohmygame.json"), "{}");
      expect(await runAsync({ home: other, cwd: moonCopy, env }, ["share", "publish", "--game", moonGameId])).toMatchObject({ code: 7, stdout: expect.stringContaining('Shares a new version of "Moon Base" as Pat Example, at https://ohmygame.example/g/moon-base.') });
      expect(await runAsync({ home: other, cwd: moonCopy, env }, ["share", "publish", "--game", moonGameId, "--yes"])).toMatchObject({ code: 0, stdout: 'Shared a new version of "Moon Base" in OhMyGame\'s community: https://ohmygame.example/g/moon-base' });
      expect(cloud.games.get(moonGameId)!.deployments).toHaveLength(2);
      expect(JSON.parse(readFileSync(path.join(moonCopy, ".ohmygame", "share.json"), "utf8"))).toMatchObject({ gameId: moonGameId, title: "Moon Base" });
      expect(await runAsync({ home: other, env }, ["share", "rename", "moon-outpost", "--game", moonGameId, "--yes"])).toMatchObject({ code: 0, stdout: '"Moon Base" is now at https://ohmygame.example/g/moon-outpost' });
      // Account display-name rename persists in the engine's session, accepts emoji ZWJ, and rejects reserved names.
      expect(await runAsync({ home: other, env }, ["account", "rename", "Captain Pat 🧑‍🚀"])).toMatchObject({ code: 0, stdout: "Display name updated to Captain Pat 🧑‍🚀." });
      expect(JSON.parse((await runAsync({ home: other, env }, ["account", "status", "--json"])).stdout).result.data.user).toMatchObject({ id: FAKE_USER.id, name: "Captain Pat 🧑‍🚀" });
      expect(await runAsync({ home: other, env }, ["account", "rename", "Official Bot"])).toMatchObject({ stderr: expect.stringContaining("reserved") });
      const usageData = JSON.parse((await runAsync({ home: other, env }, ["account", "usage", "--json"])).stdout).result.data;
      expect(usageData.billing).toMatchObject({ current: { plan_name: "Plus" } });
      expect(usageData.quotas.buckets[0]).toMatchObject({ total_usd: 30, used_usd: 4.5 });
      // Subscription, reconcile, plans, checkout, and billing portal entries end-to-end through the Rust CLI.
      expect(await runAsync({ home: other, env }, ["account", "subscription"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Plus · $25.50 of $30.00 left") });
      // More than one grant can contribute to the balance. Reserved funds and 3D credits do not count.
      const grant = { unit: "usd_quota", total: 1_000_000, used: 200_000, reserved: 50_000, available: 750_000, resets_at: null, expires_at: null } as const;
      cloud.quotas.buckets.push(
        { ...grant, id: "wallet", kind: "credit", units_per_usd: 500_000 },
        { ...grant, id: "other", kind: "credit", units_per_usd: 250_000 },
        { ...grant, id: "promo", kind: "promotional", remaining_usd: 1.5 },
      );
      expect(await runAsync({ home: other, env }, ["account", "subscription", "--refresh"])).toMatchObject({
        code: 0, stdout: expect.stringContaining("Plus · $25.50 of $30.00 left · $1.50 promotional credit · $4.50 credit"),
      });
      expect((await runAsync({ home: other, env }, ["account", "subscription", "--reconcile"])).code).not.toBe(0);
      expect(await runAsync({ home: other, env }, ["account", "reconcile", "--session-id", "cs_test_cli"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Plus · $25.50 of $30.00 left") });
      expect(cloud.reconcileCalls).toBeGreaterThanOrEqual(1);
      expect(cloud.lastReconcileSessionId).toBe("cs_test_cli");
      cloud.dashboardUrl = "https://account-staging.ohmygame.ai";
      const plans = await runAsync({ home: other, env }, ["account", "plans"]);
      expect(plans).toMatchObject({ code: 0, stdout: expect.stringContaining("Plus") });
      expect(plans.stdout).toContain("https://account-staging.ohmygame.ai/plans");
      const cloud3d = await runAsync({ home: other, cwd: moon, env }, ["models", "--media", "3d"]);
      expect(cloud3d).toMatchObject({ code: 0, stdout: expect.stringContaining("ohmygame/cloud-voxa3d/textured") });
      expect(cloud3d.stdout).not.toContain("cloud-hyper3d/");
      expect(await runAsync({ home: other, cwd: moon, env }, ["gen", "3d", "a moon rover", "--model", "ohmygame/cloud-voxa3d/textured", "--yes"])).toMatchObject({
        code: 0, stdout: expect.stringContaining(".glb"),
      });
      expect(cloud.cloudJobs.created).toMatchObject([{ provider: "cloud-voxa3d", prompt: "a moon rover", images: [] }]);
      const audio = await runAsync({ home: other, cwd: moon, env }, ["models", "--media", "audio"]);
      expect(audio.stdout).toContain("ohmygame/seed-audio");
      expect(audio.stdout).toContain("format: wav");
      expect(await runAsync({ home: other, cwd: moon, env }, [
        "gen", "audio", "a bell", "--model", "ohmygame/seed-audio", "--options", '{"format":"wav"}', "--save-as", "bell.wav", "--yes",
      ])).toMatchObject({ code: 0, stdout: expect.stringContaining(".wav") });
      expect(readFileSync(path.join(moon, "bell.wav"))).toEqual(WAV);
      expect(cloud.relay.seen.find((call) => call.path === "/audio/speech")?.body).toEqual({ model: "seed-audio", input: "a bell", response_format: "wav" });
      cloud.relay.loseVideoAnswer = true;
      const clip = (...args: string[]) => runAsync({ home: other, cwd: moon, env }, ["gen", "video", "waves", "--model", "ohmygame/video", "--yes", ...args]);
      const lost = await clip();
      expect(lost.code).not.toBe(0);
      const submission = /--options '([^']+)'/.exec(lost.stderr)?.[1];
      expect(submission, lost.stderr + lost.stdout).toBeTruthy();
      expect((await clip()).stderr).toContain(submission);
      const posts = () => cloud.relay.seen.filter((r) => r.path === "/videos" && r.method === "POST").length;
      expect(posts()).toBe(1);
      expect(await clip("--options", submission!)).toMatchObject({ code: 0, stdout: expect.stringContaining(".mp4") });
      const board = await runAsync({ home: other, cwd: moon, env }, ["canvas", "read", "--json"]);
      expect(board.code).toBe(0);
      expect(board.stdout).toContain("waves");
      expect(board.stdout).not.toContain("replaceSubmission");
      expect((await clip("--options", submission!)).code).not.toBe(0);
      expect(posts()).toBe(2);
      const previewCli = await runAsync({ home: other, env }, [
        "account", "checkout-preview", "plus", "--intent", "subscribe", "--mode", "prepaid", "--method", "alipay", "--json",
      ]);
      expect(previewCli.code).toBe(0);
      const previewPayload = JSON.parse(previewCli.stdout).result.data;
      expect(previewPayload).toMatchObject({
        plan_key: "plus",
        billing_mode: "prepaid",
        payment_method: "alipay",
        quote_token: "qt_checkout_plus_subscribe_alipay",
      });
      const checkoutCli = await runAsync({ home: other, env }, [
        "account", "checkout", "plus", "--intent", "subscribe", "--mode", "prepaid", "--method", "alipay",
        "--quote-token", previewPayload.quote_token, "--no-browser", "--json",
      ]);
      expect(checkoutCli.code).toBe(0);
      expect(JSON.parse(checkoutCli.stdout).result.data).toMatchObject({
        checkout_id: "chk_test_plus",
        order_id: "ord_test_plus",
        session_id: "cs_test_plus",
        url: "https://checkout.stripe.com/c/pay/cs_test_plus",
        opened: false,
      });
      expect(await runAsync({ home: other, env }, ["account", "reconcile", "--checkout-id", "chk_test_plus"])).toMatchObject({
        code: 0,
        stdout: expect.stringContaining("Plus"),
      });
      expect(cloud.lastReconcileCheckoutId).toBe("chk_test_plus");
      expect(await runAsync({ home: other, env }, ["account", "checkout", "plus", "--no-browser"])).toMatchObject({ code: 0, stdout: "https://checkout.stripe.com/c/pay/cs_test_plus" });
      expect(await runAsync({ home: other, env }, ["account", "billing", "--no-browser"])).toMatchObject({ code: 0, stdout: "https://billing.stripe.com/p/session/bps_test_123" });
    } finally {
      run({ home: other }, ["stop", "--no-start"]);
      await cloud.close();
      rmSync(other, { recursive: true, force: true, maxRetries: 20 });
    }
  }, 60_000);

  test("omg claude and omg codex run the agent on OhMyGame's models through the engine's gateway", async () => {
    const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-agents-")));
    const cloud = await fakeCloud();
    try {
      const out = path.join(other, "agent.json");
      const fake = path.join(other, "fake-agent");
      writeProgram(fake, path.join(root, "test/fixtures/fake-terminal-agent.ts"));
      const env = { OMG_CLOUD_URL: cloud.url, OMG_AUTH_URL: "http://auth.invalid", OMG_AUTH_KEY: "key", OMG_CLAUDE: fake, OMG_CODEX: fake, FAKE_AGENT_OUT: out, ANTHROPIC_API_KEY: "sk-ant-mine" };
      // Signed out: it says so, and runs nothing.
      const signedOut = await runAsync({ home: other, env }, ["claude"]);
      expect(signedOut.code).not.toBe(0);
      expect(signedOut.stderr).toContain("Using OhMyGame's models needs you signed in to OhMyGame.");
      expect(signedOut.stderr).toContain("omg account login");
      expect(existsSync(out)).toBe(false);

      run({ home: other }, ["stop", "--no-start"]);
      const account = { version: 1, service: "http://auth.invalid", accessToken: "access-1", refreshToken: "refresh-1", expiresAt: Math.floor(Date.now() / 1000) + 3600, user: { id: FAKE_USER.id, name: FAKE_USER.name } };
      writeFileSync(path.join(other, "account.json"), JSON.stringify(account), { mode: 0o600 });
      const endpoint = () => JSON.parse(readFileSync(path.join(other, "run/endpoint.json"), "utf8")) as { url: string; token: string };
      // Claude Code: the gateway, the engine's token and the first Claude model in its environment, not its own key;
      // its arguments go through as they are, and its exit code comes back.
      const claude = await runAsync({ home: other, env }, ["claude", "-p", "--help"]);
      expect(claude).toMatchObject({ code: 3, stdout: expect.stringContaining('200 {"id":"msg-1"'), stderr: "Claude Code on OhMyGame's claude-sonnet-4-5, paid from your OhMyGame account." });
      const { url, token } = endpoint();
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
        args: ["-p", "--help"],
        env: { ANTHROPIC_BASE_URL: `${url}/gateway`, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_MODEL: "claude-sonnet-4-5", ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-sonnet-4-5", ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5", ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-sonnet-4-5", ANTHROPIC_SMALL_FAST_MODEL: "claude-sonnet-4-5" },
      });
      // Codex: a provider for this run only, before its own arguments; the key in the environment. `--refresh` refreshes catalog first.
      const readsBeforeRefresh = cloud.relay.catalogReads;
      expect(await runAsync({ home: other, env }, ["codex", "--refresh", "--model", "ohmygame/gpt-5.1", "exec", "hi"])).toMatchObject({ code: 3, stdout: expect.stringContaining('200 {"id":"resp-1"') });
      expect(cloud.relay.catalogReads).toBeGreaterThan(readsBeforeRefresh);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
        args: ["-c", `model_providers.ohmygame={ name = "OhMyGame", base_url = "${url}/gateway/v1", env_key = "OMG_GATEWAY_KEY", wire_api = "responses" }`, "-c", 'model_provider="ohmygame"', "-c", 'model="gpt-5.1"', "exec", "hi"],
        env: { OMG_GATEWAY_KEY: token, ANTHROPIC_API_KEY: "sk-ant-mine" },
      });
      // The relay saw the account's key for both, never the engine's token.
      const asked = cloud.relay.seen.filter((seen) => seen.path === "/messages" || seen.path === "/responses");
      expect(asked.map((seen) => [seen.path, seen.key, seen.body?.model])).toEqual([["/messages", "sk-relay-1", "claude-sonnet-4-5"], ["/responses", "sk-relay-1", "gpt-5.1"]]);
      expect(JSON.stringify(cloud.relay.seen)).not.toContain(token);
      // A model the account doesn't have, or of the other kind.
      expect(await runAsync({ home: other, env }, ["claude", "--model", "gpt-5.1"])).toMatchObject({ code: 2, stderr: expect.stringContaining("gpt-5.1 isn't one of OhMyGame's models for Claude Code: claude-sonnet-4-5") });
      expect(run({ home: other }, ["help"]).stdout).toContain("claude|codex [--model <id>] [args]");
      // Models aren't commands, so `omg codex …` is always Codex: Codex Image is a model of `omg gen image`.
      const help = run({ home: other }, ["help"]).stdout;
      expect(help).toMatch(/^ {2}gen <command> +3d, audio, image, video$/m);
      expect(help).not.toContain("codex image");
      expect(run({ home: other }, ["__complete", "codex", ""]).stdout).toBe("");
      expect(run({ home: other }, ["call", "codex_image", "--help"]).code).not.toBe(2);
    } finally {
      run({ home: other }, ["stop", "--no-start"]);
      await cloud.close();
      rmSync(other, { recursive: true, force: true, maxRetries: 20 });
    }
  }, 60_000);

  test("without Claude Code it says how to install it, and once it is there it works without a restart", () => {
    const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-agent-")));
    try {
      const claude = path.join(other, "bin", "claude");
      const env = { HOME: path.join(other, "user"), OMG_CLAUDE: claude, OMG_CODEX: path.join(other, "bin", "codex"), OMG_PI: path.join(other, "bin", "pi"), OMG_TEST_ENTRIES: "" };
      expect(run({ home: other, env }, ["setup", "claude"]).stderr).toContain(`Claude Code isn't on this computer yet; the Skill is ready for when it is. Install it with \`${claudeInstall}\``);
      const game = path.join(other, "game");
      expect(run({ home: other, env }, ["new", game]).code).toBe(0);
      expect(run({ home: other, cwd: game, env }, ["chat", "list"]).stdout).toContain(`No coding agent is installed. Claude Code: ${claudeInstall}; Codex: npm install -g @openai/codex; Antigravity CLI:`);
      expect(run({ home: other, cwd: game, env }, ["chat", "send", "hi"])).toMatchObject({ code: 3, stderr: expect.stringContaining(`Claude Code isn't installed on this computer. Install it with \`${claudeInstall}\``) });
      // The person installs it; the engine that is already running finds it.
      mkdirSync(path.dirname(claude), { recursive: true });
      writeProgram(claude, path.join(root, "test/fixtures/fake-claude.ts"));
      expect(run({ home: other, env }, ["setup", "claude"]).stderr).not.toContain("isn't on this computer");
      expect(run({ home: other, cwd: game, env }, ["chat", "send", "hi"])).toMatchObject({ code: 0, stdout: expect.stringContaining("You said: hi") });
    } finally {
      run({ home: other }, ["stop", "--no-start"]);
      rmSync(other, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("Claude Code reports OhMyGame by default and changing it resumes the same chat on the next turn", async () => {
    const other = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-claude-client-")));
    try {
      const claude = writeProgram(path.join(other, "claude"), path.join(root, "test/fixtures/fake-claude.ts"));
      const argsFile = path.join(other, "claude-args.json");
      const game = path.join(other, "game");
      const env = { OMG_CLAUDE: claude, FAKE_CLAUDE_ARGS: argsFile, CLAUDE_CODE_ENTRYPOINT: "sdk-ts", CLAUDE_CODE_DISABLE_ARTIFACT: "parent" };
      const there = (args: string[]) => run({ home: other, cwd: game, env }, args);
      const recorded = () => JSON.parse(readFileSync(`${argsFile}.env`, "utf8"));
      const key = "chat.claude.identifyAsOhMyGame";
      mkdirSync(game);
      writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
      expect(there(["chat", "models", "--agent", "claude"])).toMatchObject({ code: 0, stderr: "" });
      expect(recorded()).toEqual({});
      expect(there(["chat", "send", "remember this", "--agent", "claude"])).toMatchObject({ code: 0, stdout: expect.stringContaining("You said: remember this") });
      expect(recorded()).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: "ohmygame", CLAUDE_CODE_DISABLE_ARTIFACT: "1" });

      const active = runAsync({ home: other, cwd: game, env }, ["chat", "send", "run the cleanup", "--mode", "accept-edits"]);
      let question: string | undefined;
      for (let tries = 0; tries < 100 && !question; tries++) {
        const show = JSON.parse(there(["chat", "show", "--json"]).stdout).result.data;
        question = (show.items as { id: string; kind: string }[]).find((item) => item.kind === "confirm")?.id;
        if (!question) await pause(50);
      }
      expect(question).toBeDefined();
      expect(there(["config", "set", key, "off", "--yes"]).code).toBe(0);
      expect(recorded()).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: "ohmygame" });
      expect(there(["chat", "answer", question!, "no"]).code).toBe(0);
      expect(await active).toMatchObject({ code: 0, stdout: expect.stringContaining("Denied") });
      expect(there(["chat", "send", "recall"])).toMatchObject({ code: 0, stdout: expect.stringContaining("remember this") });
      expect(recorded()).toEqual({});
      expect(JSON.parse(readFileSync(argsFile, "utf8"))).toContain("--resume");

      expect(there(["stop", "--no-start"]).code).toBe(0);
      expect(there(["chat", "send", "recall"])).toMatchObject({ code: 0, stdout: expect.stringContaining("remember this") });
      expect(recorded()).toEqual({});
      expect(there(["config", "set", key, "on", "--yes"]).code).toBe(0);
      expect(there(["chat", "send", "recall"])).toMatchObject({ code: 0, stdout: expect.stringContaining("remember this") });
      expect(recorded()).toMatchObject({ CLAUDE_CODE_ENTRYPOINT: "ohmygame", CLAUDE_CODE_DISABLE_ARTIFACT: "1" });
    } finally {
      run({ home: other }, ["stop", "--no-start"]);
      rmSync(other, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("--no-start fails as unavailable, and so does an agent's sandbox in a chat, without starting an engine", () => {
    const result = omg("status", "--no-start");
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^error: /);
    const sandboxed = run({ home, env: { OMG_CHAT: "abc123" } }, ["gen", "image", "a ship"]);
    expect(sandboxed).toMatchObject({ code: 3, stderr: expect.stringContaining("OhMyGame can't be reached from this sandbox.") });
    expect(sandboxed.stderr).toContain("the ohmygame MCP tools in this chat");
    expect(existsSync(path.join(home, "run/endpoint.json"))).toBe(false);
  });
});

describe("with the engine", () => {
  test("the first command starts the engine and caches its catalog", () => {
    const status = omg("status");
    expect(status.code).toBe(0);
    expect(status.stdout).toContain(`Folder: ${home}`);
    expect(status.stdout).toContain("Jobs running: 0");
    expect(existsSync(path.join(home, "catalog.json"))).toBe(true);
    // One line a group: its commands are under `omg <group>`.
    expect(omg("help").stdout).toMatch(/^ {2}test <command> +.*\becho\b/m);
    expect(omg("test").stdout).toContain("test echo");
  });

  test("starting development with an occupied home leaves that engine running", () => {
    expect(omg("status").code).toBe(0);
    const pid = () => (JSON.parse(readFileSync(path.join(home, ENDPOINT_FILE), "utf8")) as Endpoint).pid;
    const original = pid();
    const attempt = spawnSync(process.execPath, [path.join(root, "scripts/dev.ts")], {
      cwd: root,
      env: { ...process.env, OMG_HOME: home, OMG_NODE: process.execPath, OMG_NO_BROWSER: "1", OMG_KEYCHAIN: "file", OMG_LAN_ADDRESS: "127.0.0.1", OMG_PLUGINS_URL: "off" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(attempt.status).toBe(1);
    expect(attempt.stderr).toContain(`Home: ${home}`);
    expect(attempt.stderr).toContain("An engine is already running for this home");
    expect(pid()).toBe(original);
    expect(omg("status", "--no-start").code).toBe(0);
  }, 45_000);

  test("the built-in Skill and the agents' instructions name only commands, flags and tools there are", () => {
    expect(omg("status").code).toBe(0);
    const catalog = JSON.parse(readFileSync(path.join(home, "catalog.json"), "utf8")) as Catalog;
    // The CLI's own commands (crates/omg/src/main.rs) and the flags every command has (RESERVED_FLAGS in catalog.ts).
    const builtins = new Set(["call", "schema", "job", "serve", "mcp", "setup", "claude", "codex", "completion", "help"]);
    const everyCommand = new Set(["json", "yes", "wait", "no-start", "help", "version", "input"]);
    const texts = {
      "skills/ohmygame/SKILL.md": readFileSync(path.join(root, "skills/ohmygame/SKILL.md"), "utf8"),
      "Claude Code's instructions": claudeDriver().instructions!,
      "Pi's instructions": piDriver().instructions!,
    };
    const wrong: string[] = [];
    let checked = 0;
    for (const [where, text] of Object.entries(texts)) {
      // Code spans and indented code lines; in them, each `omg` with its command's words and the flags after them.
      const code = [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!).concat(text.split("\n").filter((line) => /^ {4}\S/.test(line)));
      for (const match of code.flatMap((span) => [...span.matchAll(/(?:^|[\s(])omg((?: +[^\s`]+)*)/g)])) {
        const tokens = match[1]!.trim().split(/ +/).filter(Boolean);
        const end = tokens.findIndex((token) => !/^[a-z0-9][a-z0-9-]*$/.test(token));
        const words = end < 0 ? tokens : tokens.slice(0, end);
        if (!words.length || builtins.has(words[0]!)) continue;
        checked++;
        // The longest command the words start with (the rest are its arguments), or a group they name.
        const entry = catalog.entries.filter((candidate) => candidate.command.every((word, index) => words[index] === word)).sort((a, b) => b.command.length - a.command.length)[0];
        if (!entry && !catalog.entries.some((candidate) => words.every((word, index) => candidate.command[index] === word))) wrong.push(`${where}: omg${match[1]}`);
        const flags = Object.keys((entry?.input as { properties?: object } | undefined)?.properties ?? {}).map(flagName);
        for (const token of tokens.filter((token) => token.startsWith("--"))) {
          const flag = token.slice(2).replace(/=.*/, "");
          if (!everyCommand.has(flag) && !flags.includes(flag)) wrong.push(`${where}: --${flag} in omg${match[1]}`);
        }
      }
    }
    // Codex uses MCP tools, whose exposed names join the command words with `_` (replacing `-` with `_`).
    const mcpNames = new Set(catalog.entries.map((entry) => entry.command.join("_").replaceAll("-", "_")));
    for (const [, tool] of codexDriver().instructions!.matchAll(/`([a-z][a-z_]*)`/g)) if (tool !== "omg" && !mcpNames.has(tool!)) wrong.push(`Codex's instructions: ${tool}`);
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(15);
  });

  test("flags and positionals become typed input", () => {
    expect(omg("test", "echo", "hi", "--times", "2", "--loud")).toMatchObject({ code: 0, stdout: "HI\nHI" });
    const json = JSON.parse(omg("test", "echo", "--tags", "a", "--tags=b", "--json", "--", "--x").stdout);
    expect(json).toMatchObject({ ok: true, result: { data: { input: { message: "--x", tags: ["a", "b"] } } } });
    const fromInput = JSON.parse(omg("test", "echo", "hi", "--input", '{"options":{"prefix":"> "}}', "--json").stdout);
    expect(fromInput.result.data.input.options).toEqual({ prefix: "> " });
  });

  test("mistakes exit 2 and say what to do next", () => {
    expect(omg("test", "echo", "x", "--tmes", "2")).toMatchObject({ code: 2, stderr: expect.stringContaining("did you mean --times?") });
    expect(omg("tset")).toMatchObject({ code: 2, stderr: expect.stringContaining("did you mean `omg test`?") });
    expect(omg("test", "echo")).toMatchObject({ code: 2, stderr: expect.stringContaining("Missing <message>") });
    const group = omg("test");
    expect(group.code).toBe(2);
    expect(group.stdout).toContain("test slow");
    const groupJson = omg("test", "--json");
    expect(groupJson.code).toBe(2);
    expect(JSON.parse(groupJson.stdout)).toMatchObject({ ok: false, error: { code: "usage", next: "omg test --help" } });
    const unknownSubJson = omg("test", "nope", "--json");
    expect(unknownSubJson.code).toBe(2);
    expect(JSON.parse(unknownSubJson.stdout)).toMatchObject({ ok: false, error: { code: "usage", message: "Unknown command omg test nope", next: "omg test --help" } });
    // The engine's own validation maps back to flags.
    const invalid = omg("test", "echo", "x", "--times", "9");
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain("--times");
    expect(invalid.stderr).toContain("next: omg test echo --help");
  });

  test("help comes from the catalog", () => {
    const help = omg("test", "echo", "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: omg test echo <message> [flags]");
    expect(help.stdout).toContain("--tone <calm|happy>");
    expect(JSON.parse(omg("schema", "test", "echo").stdout)).toMatchObject({ name: "test_echo", risk: "read" });
    expect(omg("__complete", "test", "echo", "--tone", "h").stdout).toBe("happy");
  });

  test("public entries preview until --yes", () => {
    const preview = omg("test", "publish", "Moon");
    expect(preview).toMatchObject({ code: 7, stdout: "Would publish “Moon” publicly." });
    expect(preview.stderr).toContain("--yes");
    expect(omg("test", "publish", "Moon", "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Published") });
  });

  test("github login, account login, multi-step prompts, and job wait stream prompt progress live", async () => {
    const other = mkdtempSync(path.join(home, "login-"));
    const answers: Record<string, unknown>[] = [{ error: "authorization_pending" }];
    const github = await startFakeGitHub("Octo", answers, 0.1);
    const auth = await fakeAuth();
    const cloud = await fakeCloud();
    const env = { OMG_GITHUB_API: github.origin, OMG_GITHUB_LOGIN: github.origin, OMG_KEYCHAIN: "file" };
    try {
      // 1. Foreground `github login`: approve only after seeing the live prompt on stderr.
      const prompt = "Enter ABCD-1234 at https://github.com/login/device";
      const result = await runAsync({ home: other, env }, ["github", "login", "--wait", "5"], (text) => {
        if (text.includes(prompt)) answers[0] = { access_token: "gho_valid" };
      });
      expect(result).toEqual({ code: 0, stdout: "Signed in to GitHub as Octo.", stderr: prompt });
      expect(github.requests.filter((request) => request === "POST /login/device/code")).toHaveLength(1);

      // 2. Timeout prints job id + next command without repeating the streamed prompt, and `job wait` completes it.
      run({ home: other, env }, ["github", "logout"]);
      answers[0] = { error: "authorization_pending" };
      const pending = await runAsync({ home: other, env }, ["github", "login", "--wait", "2"]);
      expect(pending.code).toBe(5);
      expect(pending.stdout).toMatch(/^Running as job \S+$/);
      const id = pending.stdout.split(" ").at(-1)!;
      expect(pending.stderr).toBe(`${prompt}\nnext: omg job wait ${id}`);
      answers[0] = { access_token: "gho_valid" };
      expect((await runAsync({ home: other, env }, ["job", "wait", id, "--wait", "5"])).code).toBe(0);

      // 3. Starting with `--wait 0` and following via `omg job wait` also streams the active prompt live.
      run({ home: other, env }, ["github", "logout"]);
      answers[0] = { error: "authorization_pending" };
      const detached = run({ home: other, env }, ["github", "login", "--wait", "0"]);
      expect(detached.code).toBe(0);
      const detachedId = /Running as job (\S+)/.exec(detached.stdout)![1]!;
      const resumed = await runAsync({ home: other, env }, ["job", "wait", detachedId, "--wait", "5"], (text) => {
        if (text.includes(prompt)) answers[0] = { access_token: "gho_valid" };
      });
      expect(resumed).toEqual({ code: 0, stdout: "Signed in to GitHub as Octo.", stderr: prompt });

      // 4. Foreground `account login github --no-browser` streams the browser URL live and completes on callback.
      run({ home: other, env }, ["config", "set", "auth.url", auth.url]);
      run({ home: other, env }, ["config", "set", "auth.key", "fake-key"]);
      run({ home: other, env }, ["config", "set", "cloud.url", cloud.url]);
      let visited = false;
      const accountLogin = await runAsync({ home: other, env }, ["account", "login", "github", "--no-browser", "--wait", "5"], (text) => {
        if (visited) return;
        const match = /https?:\/\/\S+/.exec(text);
        if (!match) return;
        visited = true;
        void fetch(match[0]).catch(() => {});
      });
      expect(accountLogin.code).toBe(0);
      expect(accountLogin.stdout).toContain(FAKE_USER.email);
      expect(accountLogin.stderr).toContain("Open this address on this computer to sign in:");

      // 5. Multi-step prompt progress streams every prompt line in order while routine non-prompt progress and --json keep stderr empty.
      const multi = await runAsync({ home: other, env }, ["test", "slow", "200", "--prompt", "--wait", "5"]);
      expect(multi).toEqual({
        code: 0,
        stdout: "Done after 200 ms",
        stderr: "Step 1 of 4\nStep 2 of 4\nStep 3 of 4\nStep 4 of 4",
      });
      const quiet = await runAsync({ home: other, env }, ["test", "slow", "100", "--wait", "5"]);
      expect(quiet).toEqual({ code: 0, stdout: "Done after 100 ms", stderr: "" });
      const asJson = await runAsync({ home: other, env }, ["test", "slow", "100", "--prompt", "--wait", "5", "--json"]);
      expect(asJson.code).toBe(0);
      expect(asJson.stderr).toBe("");
      expect(JSON.parse(asJson.stdout)).toMatchObject({ ok: true, result: { text: "Done after 100 ms" } });

      // 6. Plugin `host.progress(..., { prompt: true })` streams long OAuth URLs (>300 chars) intact to CLI stderr over SSE.
      const oauthPlugin = path.join(other, "oauth-demo-plugin");
      mkdirSync(oauthPlugin, { recursive: true });
      const longAuthUrl = `https://oauth.example.test/oauth2/auth?response_type=code&client_id=${"a".repeat(64)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:49152/callback")}&state=${"b".repeat(64)}&code_challenge=${"c".repeat(86)}&code_challenge_method=S256&resource=${encodeURIComponent("https://msapi.example.test/mcp")}&scope=${encodeURIComponent("openid offline_access asset:read asset:download asset:upload asset:create asset:edit task:read task:cancel billing:read")}&end=ok`;
      writeFileSync(path.join(oauthPlugin, "omg-plugin.json"), JSON.stringify({ name: "oauth-demo", version: "0.1.0", description: "Long OAuth URL prompt test", entries: "./entries.mjs" }));
      writeFileSync(
        path.join(oauthPlugin, "entries.mjs"),
        `export default [{ name: "login", summary: "Emit a long OAuth URL prompt", risk: "read", input: { type: "object", properties: {} }, async run(_input, host) { host.progress("Open in your browser: " + ${JSON.stringify(longAuthUrl)}, { prompt: true }); await new Promise((r) => setTimeout(r, 80)); return "Signed in."; } }];\n`,
      );
      expect(run({ home: other, env }, ["plugin", "add", oauthPlugin, "--yes"]).code).toBe(0);
      const pluginLogin = await runAsync({ home: other, env }, ["oauth-demo", "login", "--wait", "5"]);
      expect(pluginLogin).toEqual({
        code: 0,
        stdout: "Signed in.",
        stderr: `Open in your browser: ${longAuthUrl}`,
      });
    } finally {
      run({ home: other, env }, ["stop", "--no-start"]);
      await cloud.close();
      await auth.close();
      await github.close();
    }
  }, 60_000);

  test("slow calls return a job that can be waited on", () => {
    const started = omg("test", "slow", "--ms", "800", "--wait", "0.1", "--json");
    expect(started.code).toBe(5);
    const { job, next } = JSON.parse(started.stdout);
    expect(next).toBe(`omg job wait ${job.id}`);
    expect(omg("job", "wait", job.id)).toMatchObject({ code: 0, stdout: "Done after 800 ms" });
    // A chat sets how long its agent's commands may wait; --wait still wins.
    expect(run({ home, env: { OMG_WAIT: "0.1" } }, ["test", "slow", "--ms", "800"]).code).toBe(5);
    expect(run({ home, env: { OMG_WAIT: "0.1" } }, ["test", "slow", "--ms", "300", "--wait", "5"])).toMatchObject({ code: 0, stdout: "Done after 300 ms" });
  });

  test("--wait 0 starts work and exits 0; one job wait takes several jobs", () => {
    const ids = ["600", "900"].map((ms) => {
      const started = omg("test", "slow", "--ms", ms, "--wait", "0");
      expect(started).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Running as job \S+/) });
      return /job (\S+)/.exec(started.stdout)![1]!;
    });
    expect(omg("job", "get", ...ids).code).toBe(5);
    expect(omg("job", "wait", ...ids)).toMatchObject({ code: 0, stdout: "Done after 600 ms\nDone after 900 ms" });
    expect(omg("job", "get", ids[0]!, "missing").code).toBe(1);
  });

  test("engine error codes become exit codes", () => {
    expect(omg("test", "fail", "--code", "auth_required")).toMatchObject({ code: 4, stderr: expect.stringContaining("next: omg account login") });
    expect(omg("test", "fail", "--code", "unavailable").code).toBe(3);
    expect(omg("test", "fail", "--code", "failed").code).toBe(1);
  });

  test("omg preview prints an address that serves the folder", async () => {
    writeFileSync(path.join(home, "index.html"), "<p>preview</p>");
    const preview = omg("preview");
    expect(preview.code).toBe(0);
    expect(preview.stdout).toMatch(/^http:\/\/localhost:\d+\/$/);
    expect(await (await fetch(preview.stdout)).text()).toContain("<p>preview</p>");
  });

  test("omg new makes a project; image tools, project assets and playtests work in it", async () => {
    expect(omg("new", "my-game")).toMatchObject({ code: 0, stdout: expect.stringContaining("Next: cd my-game, then omg play") });
    const game = path.join(home, "my-game");
    const data = new Uint8Array(16 * 16 * 4);
    for (let pixel = 0; pixel < 256; pixel++) data.set(pixel % 16 > 3 && pixel % 16 < 12 && pixel > 64 && pixel < 192 ? [0, 0, 255, 255] : [255, 0, 255, 255], pixel * 4);
    await writePicture(path.join(game, "ship.png"), { width: 16, height: 16, data });
    expect(run({ home, cwd: game }, ["image", "crop", "ship.png", "--left", "4", "--top", "4", "--width", "8", "--height", "8"]).stdout).toContain("Cropped to 8×8: ship-crop.png.");
    expect(run({ home, cwd: game }, ["project", "assets"]).stdout).toMatch(/In the game \(2\):\n {2}ship-crop\.png {2}image/);
    expect(run({ home, cwd: game }, ["playtests"]).stdout).toBe("No playtests yet. `omg play` runs one.");
    expect(run({ home, cwd: game }, ["playtests", "--recorded"]).stdout).toBe("No recorded playtests in the last ten runs. `omg play --record` records one.");
    expect(run({ home, cwd: game }, ["play", "--engine", "webkit", "--record"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--record uses Chromium") });
    const recordedSilent = JSON.parse(run({ home, cwd: game }, ["play", "--record", "--no-audio", "--settle", "100", "--step", "wait 200", "--json"]).stdout);
    expect(recordedSilent.result.data.video).toMatch(/recording\.webm$/);
    expect(recordedSilent.result.data.audio).toBeUndefined();
    const recordedDefault = JSON.parse(run({ home, cwd: game }, ["play", "--record", "--settle", "100", "--step", "wait 200", "--json"]).stdout);
    expect(recordedDefault.result.data.video).toMatch(/recording\.webm$/);
    expect(recordedDefault.result.data.audio).toEqual({ captured: false, activeMs: 0, sources: { webAudio: 0, htmlMedia: 0 } });
    expect(recordedDefault.result.text).toContain("(no audible audio captured)");
    // A newer unrecorded run is skipped by --recorded, and the filter runs before --limit.
    const unrecorded = JSON.parse(run({ home, cwd: game }, ["play", "--settle", "100", "--step", "wait 100", "--json"]).stdout);
    expect(unrecorded.result.data.video).toBeUndefined();
    const takes = JSON.parse(run({ home, cwd: game }, ["playtests", "--recorded", "--json"]).stdout);
    expect(takes.result.data.playtests.map((playtest: { video?: string }) => playtest.video)).toEqual([recordedDefault.result.data.video, recordedSilent.result.data.video]);
    const latestTake = JSON.parse(run({ home, cwd: game }, ["playtests", "--recorded", "--limit", "1", "--json"]).stdout);
    expect(latestTake.result.data.playtests).toHaveLength(1);
    expect(latestTake.result.data.playtests[0].video).toBe(recordedDefault.result.data.video);
    expect(latestTake.result.text).toContain(`Recording: ${recordedDefault.result.data.video}`);
    if (findWebKit()) {
      const webkitPlay = JSON.parse(run({ home, cwd: game }, ["play", "--engine", "webkit", "--settle", "200", "--json"]).stdout);
      expect(webkitPlay.result.data).toMatchObject({ engine: "webkit", title: "my-game", errors: [], diagnostics: { fps: expect.any(Number), maxStallMs: expect.any(Number) } });
      expect(webkitPlay.result.text).toContain('Played "my-game" in WebKit');
    }
    expect(run({ home, cwd: game }, ["image", "grid", "ship.png", "--columns", "2", "--rows", "2"]).stdout).toContain("Cut into 4 pieces of 8×8: ship-1.png to ship-4.png.");
    // Files onto the canvas: several, by their paths (project Markdown files are referenced in place, never copied).
    writeFileSync(path.join(game, "notes.md"), "# Ship");
    const imported = run({ home, cwd: game }, ["canvas", "import", "ship-crop.png", "notes.md"]);
    expect(imported).toMatchObject({ code: 0, stdout: expect.stringMatching(/added 2 nodes\.\nAdded image-\w+ \(image "ship-crop\.png"\)\nAdded document-\w+ \(document "notes\.md"\)$/) });
    const documentNode = /Added (document-\w+)/.exec(imported.stdout)![1]!;
    // Editing the Markdown file through `omg file write` with --base optimistic locking, and setting it as main design.
    expect(run({ home, cwd: game }, ["file", "write", "notes.md", "--content", "# Ship\n\nFour lives.", "--base", "# Ship"]).stdout).toBe("Saved notes.md.");
    expect(readFileSync(path.join(game, "notes.md"), "utf8")).toBe("# Ship\n\nFour lives.");
    expect(run({ home, cwd: game }, ["file", "write", "notes.md", "--content", "# Ship\n\nNine lives.", "--base", "# Ship"]).code).toBe(1);
    expect(run({ home, cwd: game }, ["file", "write", "notes.md", "--content", "# Ship\n\nFive lives.", "--base", "# Ship\n\nFour lives."]).code).toBe(0);
    expect(run({ home, cwd: game }, ["project", "design", "notes.md"]).stdout).toBe("Main design document set to notes.md.");
    expect(run({ home, cwd: game }, ["project", "design"]).stdout).toBe("Main design document: notes.md");
    // Renaming the Markdown file updates both ohmygame.json and the canvas document node.
    expect(run({ home, cwd: game }, ["file", "rename", "notes.md", "ship-notes.md"]).code).toBe(0);
    expect(run({ home, cwd: game }, ["project", "design"]).stdout).toBe("Main design document: ship-notes.md");
    expect(run({ home, cwd: game }, ["canvas", "read", "--nodes", documentNode]).stdout).toContain("document ship-notes.md");
    // --json gives the edits that undo a board change, and the undo gives the ones that redo it.
    const edits = (input: unknown[]) => JSON.parse(run({ home, cwd: game }, ["canvas", "edit", "--json", "--input", JSON.stringify({ edits: input })]).stdout).result.data.undo as unknown[];
    const redo = edits(edits([{ op: "update", id: documentNode, position: { x: 20, y: 30 } }]));
    const undo = edits(redo);
    edits(undo);
    // A CSV as a table, which an agent reads by its node.
    writeFileSync(path.join(game, "waves.csv"), "Wave,Rocks\n1,5\n2,9\n");
    const table = run({ home, cwd: game }, ["canvas", "import", "waves.csv"]);
    const tableNode = /Added (table-\w+) \(table "waves\.csv"\)/.exec(table.stdout)![1]!;
    expect(run({ home, cwd: game }, ["canvas", "read", "--nodes", tableNode]).stdout).toContain("  2 columns × 2 rows:\n  Wave\tRocks\n  1\t5\n  2\t9");
    // Another CSV, or cells copied from a spreadsheet (tab-separated), in its place.
    expect(run({ home, cwd: game }, ["canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "table", id: tableNode, csv: 'Wave\tBoss\n3\t"Big, slow"\n' }] })]).code).toBe(0);
    expect(run({ home, cwd: game }, ["canvas", "read", "--nodes", tableNode]).stdout).toContain("  2 columns × 1 row:\n  Wave\tBoss\n  3\tBig, slow");
    // Any other file, and a folder, as file nodes.
    mkdirSync(path.join(game, "levels"));
    writeFileSync(path.join(game, "levels", "one.tmx"), "<map/>");
    writeFileSync(path.join(game, "manual.pdf"), "%PDF");
    expect(run({ home, cwd: game }, ["canvas", "import", "manual.pdf", "levels"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/Added file-\w+ \(file "manual\.pdf"\)\nAdded file-\w+ \(folder "levels"\)$/) });
    // Boards, as the canvas's board menu changes them (including single-board and explicit --board rename).
    const added = run({ home, cwd: game }, ["canvas", "boards", "--add", "Bosses"]);
    expect(added).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Added board \S+ "Bosses"\.$/) });
    const id = /board (\S+)/.exec(added.stdout)![1]!;
    expect(run({ home, cwd: game }, ["canvas", "boards", "--board", id, "--rename", "Encounters"]).stdout).toBe(`Renamed board ${id} "Encounters".`);
    expect(run({ home, cwd: game }, ["canvas", "boards", "--board", id, "--move", "up"]).stdout).toBe(`Moved board ${id} "Encounters" to 1 of 2.`);
    expect(run({ home, cwd: game }, ["canvas", "boards", "--board", id, "--remove"]).stdout).toBe(`Removed board ${id} "Encounters".`);
    expect(run({ home, cwd: game }, ["canvas", "boards", "--rename", "Main Board"]).stdout).toMatch(/^Renamed board \S+ "Main Board"\.$/);
  }, 60_000);

  test("omg multiplayer setup makes rooms the preview serves on this computer; omg multiplayer test exits 1 on a failure", async () => {
    expect(omg("new", "duel").code).toBe(0);
    const duel = path.join(home, "duel");
    const inDuel = (...args: string[]) => run({ home, cwd: duel }, args);
    expect(inDuel("multiplayer", "setup", "custom")).toMatchObject({ code: 2, stderr: expect.stringContaining("Write server/rules.js first") });
    expect(inDuel("multiplayer", "setup", "arena", "--players", "3")).toMatchObject({ code: 0, stdout: expect.stringContaining("Set up realtime rooms for 3 players (invite or public): the arena rules run on the game service.") });
    const served = (await (await fetch(new URL("manifest.json", inDuel("preview").stdout.trim()))).json()) as { multiplayer: { serverUrl: string; deploymentId: string } };
    expect(served.multiplayer).toMatchObject({ serverUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/), deploymentId: "local-arena-3p-v1" });
    // Two players in one room on this computer's game service: one creates it, the other joins with its code.
    writeFileSync(
      path.join(duel, "index.html"),
      `<!doctype html><title>Duel</title><b id="code"></b><input id="join"><button id="create">Create</button><button id="go">Join</button>
<script type="module">
  import { init } from "./ohmygame/client.js";
  import { createMultiplayerClient } from "./ohmygame/multiplayer.js";
  const client = createMultiplayerClient(await init({ allowLocalhost: true }), {
    onReady: (id, code) => code && (document.getElementById("code").textContent = code),
    onSnapshot: (snapshot) => (document.body.dataset.players = String(Object.keys(snapshot.state?.players ?? {}).length)),
  });
  document.getElementById("create").onclick = () => client.createRoom({ displayName: "Ann" });
  document.getElementById("go").onclick = () => client.joinRoom({ roomCode: document.getElementById("join").value, displayName: "Bo" });
</script>`,
    );
    // No guessed pauses: typing another page's code waits for it to show, and `wait <selector>` until both are seated.
    const played = inDuel("play", "--players", "2", "--settle", "500", "--step", "1: click #create", "--step", "2: click #join", "--step", "2: type {{1:#code}}", "--step", "2: click #go", "--step", "wait body[data-players='2']");
    expect(played).toMatchObject({ code: 0, stdout: expect.stringMatching(/Played "Duel" as 2 players with 5 steps; 2 screenshots\.\nNo errors\.\nRooms: all 2 players in [\w-]+ at \d+ \(lobby\)/) });
    mkdirSync(path.join(duel, "server"));
    writeFileSync(path.join(duel, "server/rules.test.js"), 'import { test } from "../ohmygame/testing.js";\ntest("fine", () => {});\ntest("broken", () => { throw new Error("no"); });\n');
    expect(inDuel("multiplayer", "test")).toMatchObject({ code: 1, stderr: expect.stringContaining("server/rules.test.js: 1 passed, 1 failed.\nok - fine\nFAILED - broken: no") });
  });

  test("omg templates lists the starts; omg new --template copies one with its library; its preview has the local game service", async () => {
    expect(omg("templates").stdout).toMatch(/^canvas +Canvas 2D \(default\) .+\nphaser +Phaser .+\nthree +Three\.js .+$/);
    const made = omg("new", "phaser-game", "--template", "phaser", "--json");
    expect(made.code).toBe(0);
    expect(JSON.parse(made.stdout).result.data).toMatchObject({ template: "phaser", files: [".gitignore", "game.js", "index.html", "ohmygame.json", "vendor"] });
    expect(readFileSync(path.join(home, "phaser-game/vendor/phaser.js"), "utf8")).toContain("Phaser");
    expect(readFileSync(path.join(home, "phaser-game/index.html"), "utf8")).toContain("<title>phaser-game</title>");
    expect(existsSync(path.join(home, "phaser-game/template.json"))).toBe(false);
    expect(run({ home, cwd: path.join(home, "phaser-game") }, ["sdk", "setup"])).toMatchObject({ code: 0, stdout: expect.stringContaining("Added the game SDK: ohmygame/client.js") });
    expect(readFileSync(path.join(home, "phaser-game/manifest.json"), "utf8")).toBe("{}\n");
    // The preview names this computer's game service in the manifest; the file stays as it was.
    const preview = run({ home, cwd: path.join(home, "phaser-game") }, ["preview"]).stdout.trim();
    const served = (await (await fetch(new URL("manifest.json", preview))).json()) as { cloud: { serverUrl: string; gameId: string } };
    expect(served.cloud).toEqual({ serverUrl: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/$/), gameId: expect.stringMatching(/^local-/) });
    expect((await fetch(new URL("v1/guests", served.cloud.serverUrl), { method: "POST" })).status).toBe(201);
    expect(readFileSync(path.join(home, "run/engine.log"), "utf8")).not.toContain("ExperimentalWarning");
    omg("stop", "--no-start");
    await expect(fetch(new URL("healthz", served.cloud.serverUrl))).rejects.toThrow();
    expect(omg("new", "nothing", "--template", "unity")).toMatchObject({ code: 2, stderr: expect.stringContaining("There is no template unity; there are canvas, phaser, three.") });
    expect(existsSync(path.join(home, "nothing"))).toBe(false);
    // Home's kinds: no game yet, with notes for the agents.
    expect(omg("new", "sketches", "--kind", "assets")).toMatchObject({ code: 0, stdout: "Made sketches, assets made on the canvas, without a game: .gitignore, AGENTS.md, ohmygame.json." });
    expect(readFileSync(path.join(home, "sketches/AGENTS.md"), "utf8")).toContain("This project is an asset workspace");
    expect(existsSync(path.join(home, "sketches/CLAUDE.md"))).toBe(false);
    // Without a game page the preview says so, for the Game tab to show an empty state rather than Not found.
    expect(JSON.parse(run({ home, cwd: path.join(home, "sketches") }, ["preview", "--json"]).stdout).result.data).toMatchObject({ page: false });
    // A TapTap Maker project (from the old app) never has one: the preview says what it is, for the Game tab to say so.
    mkdirSync(path.join(home, "sketches/.maker-mcp"));
    writeFileSync(path.join(home, "sketches/.maker-mcp/config.json"), "{}");
    expect(JSON.parse(run({ home, cwd: path.join(home, "sketches") }, ["preview", "--json"]).stdout).result.data).toMatchObject({ page: false, kind: "taptap-maker" });
    expect(omg("new", "web-start", "--kind", "web").stdout).toContain("from the Canvas 2D template");
    const webStartPreview = JSON.parse(run({ home, cwd: path.join(home, "web-start") }, ["preview", "--json"]).stdout).result.data;
    expect(webStartPreview).toMatchObject({ page: true });
    expect(webStartPreview.served).toBeUndefined();
    const builtDist = path.join(home, "built-preview");
    mkdirSync(path.join(builtDist, "dist"), { recursive: true });
    mkdirSync(path.join(builtDist, "release"), { recursive: true });
    writeFileSync(path.join(builtDist, "ohmygame.json"), "{}");
    writeFileSync(path.join(builtDist, "package.json"), JSON.stringify({ scripts: { build: "node -e \"\"" } }));
    writeFileSync(path.join(builtDist, "dist", "index.html"), "<h1>built</h1>");
    writeFileSync(path.join(builtDist, "release", "offline.html"), "<h1>offline-build</h1>");
    const builtMain = JSON.parse(run({ home, cwd: builtDist }, ["preview", "--json"]).stdout).result.data as { url: string; page: boolean; served: string };
    expect(builtMain).toMatchObject({ page: true, served: "dist" });
    const builtDoc = JSON.parse(run({ home, cwd: builtDist }, ["preview", "--file", "release/offline.html", "--json"]).stdout).result.data as { kind: string; file: string; url: string };
    expect(builtDoc).toMatchObject({ kind: "document", file: "release/offline.html" });
    expect(new URL(builtDoc.url).origin).not.toBe(new URL(builtMain.url).origin);
    expect(await (await fetch(builtDoc.url)).text()).toBe("<h1>offline-build</h1>");
    expect(JSON.parse(run({ home, cwd: builtDist }, ["preview", "--file", "release/offline.html", "--stop", "--json"]).stdout).result.data).toMatchObject({ kind: "document", stopped: true, file: "release/offline.html" });
    expect((await fetch(builtMain.url)).status).toBe(200);
    // kind=web is the default template-backed start, so it may pair with --template (CLI / MCP), while remaining mutually exclusive with --from and --example.
    const webThree = omg("new", "web-three", "--kind", "web", "--template", "three", "--json");
    expect(webThree.code).toBe(0);
    expect(JSON.parse(webThree.stdout).result).toMatchObject({
      text: expect.stringContaining("from the Three.js template"),
      data: { template: "three" },
    });
    expect(existsSync(path.join(home, "web-three/vendor/three.module.js"))).toBe(true);
    expect(omg("new", "web-missing", "--kind", "web", "--template", "unity")).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("There is no template unity; there are canvas, phaser, three."),
    });
    expect(existsSync(path.join(home, "web-missing"))).toBe(false);
    expect(omg("new", "web-from", "--kind", "web", "--from", "not.zip")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
    expect(omg("new", "web-example", "--kind", "web", "--example", "demo")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
    expect(omg("new", "web-template-from", "--kind", "web", "--template", "three", "--from", "not.zip")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
    expect(omg("new", "web-template-example", "--kind", "web", "--template", "three", "--example", "demo")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
    expect(omg("new", "both", "--kind", "general", "--template", "phaser")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
    expect(omg("new", "assets-template", "--kind", "assets", "--template", "canvas")).toMatchObject({ code: 2, stderr: expect.stringContaining("only one") });
  });

  test("omg export packs a project; omg new --from starts one from that zip, a zipped folder, a folder or a page's upload", async () => {
    expect(omg("new", "packed").code).toBe(0);
    const game = path.join(home, "packed");
    const put = (file: string, text = "x") => {
      mkdirSync(path.dirname(path.join(game, file)), { recursive: true });
      writeFileSync(path.join(game, file), text);
    };
    // Travels: the game, its canvas and generated media; the chats when asked for. Stays: dependencies, history, keys, running state.
    for (const file of [".ohmygame/canvas/index.json", ".ohmygame/chats/c1.jsonl", ".ohmygame/media/generated/hero.png", ".ohmygame/assets.json", ".env.example"]) put(file);
    for (const file of ["node_modules/lib/index.js", ".git/HEAD", ".tmp/cache.txt", ".env", ".env.local", ".ohmygame/jobs/j1.json", ".ohmygame/playtest/1/shot.png", ".ohmygame/browser/cap-1/01.jpg", ".ohmygame/share.json", ".ohmygame/.ohmygame-install-pending", "assets/.DS_Store"]) put(file);
    const exported = run({ home, cwd: game }, ["export", "--json"]);
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.stdout).result).toMatchObject({ text: expect.stringContaining("The chats aren't in it (--chats adds them)."), data: { file: path.join(home, "packed.zip"), files: 8 } });
    const zipped = async (name: string) => (await unzip(readFileSync(path.join(home, name)), mkdtempSync(path.join(home, "unzipped-")), { maxFiles: 100, maxBytes: 10_000_000 })).sort();
    const shared = [".env.example", ".gitignore", "game.js", "index.html"];
    expect(await zipped("packed.zip")).toEqual([...shared, ".ohmygame/assets.json", ".ohmygame/canvas/index.json", ".ohmygame/media/generated/hero.png", "ohmygame.json"].sort());
    expect(run({ home, cwd: game }, ["export"])).toMatchObject({ code: 1, stderr: expect.stringContaining("packed.zip is already there; give another name.") });
    expect(run({ home, cwd: game }, ["export", "../with-chats.zip", "--chats"]).code).toBe(0);
    expect(await zipped("with-chats.zip")).toContain(".ohmygame/chats/c1.jsonl");
    // The game alone, in a folder of the project's name: starting from it keeps the game's own folders where they were.
    expect(run({ home, cwd: game }, ["export", "../game-only.zip", "--game-only"]).code).toBe(0);
    expect(await zipped("game-only.zip")).toEqual(shared.map((file) => `packed/${file}`));
    expect(omg("new", "game-copy", "--from", "game-only.zip")).toMatchObject({ code: 0, stdout: expect.stringContaining("4 files, and ohmygame.json.") });
    expect(run({ home, cwd: game }, ["export", "../both.zip", "--chats", "--game-only"])).toMatchObject({ code: 2, stderr: expect.stringContaining("give one of --chats and --game-only") });

    expect(omg("new", "moved", "--from", "with-chats.zip")).toMatchObject({ code: 0, stdout: "Made moved from with-chats.zip: 9 files.\nNext: cd moved, then omg play" });
    expect(readFileSync(path.join(home, "moved/.ohmygame/chats/c1.jsonl"), "utf8")).toBe("x");
    expect(omg("project", "list").stdout).toContain(path.join(home, "moved"));

    // Duplicating a registered local project omits both `.ohmygame/share.json` and `.ohmygame/chats/` (including attachments),
    // while importing an external unregistered folder preserves its chats.
    put(".ohmygame/chats/c1/files/note.txt", "att");
    expect(omg("new", "dup-registered", "--from", "packed").code).toBe(0);
    expect(existsSync(path.join(home, "dup-registered/.ohmygame/chats"))).toBe(false);
    expect(existsSync(path.join(home, "dup-registered/.ohmygame/share.json"))).toBe(false);
    expect(existsSync(path.join(home, "dup-registered/.ohmygame/canvas/index.json"))).toBe(true);
    const external = path.join(home, "external-with-chats");
    mkdirSync(path.join(external, ".ohmygame/chats"), { recursive: true });
    writeFileSync(path.join(external, "index.html"), "<title>Ext</title>");
    writeFileSync(path.join(external, ".ohmygame/chats/c9.jsonl"), "ext-chat");
    expect(omg("new", "imported-external", "--from", external).code).toBe(0);
    expect(readFileSync(path.join(home, "imported-external/.ohmygame/chats/c9.jsonl"), "utf8")).toBe("ext-chat");

    // Someone's game: a zipped folder, without ohmygame.json, its node_modules left behind.
    const theirs = path.join(home, "theirs");
    mkdirSync(path.join(theirs, "space/node_modules/x"), { recursive: true });
    writeFileSync(path.join(theirs, "space/index.html"), "<title>Space</title>");
    writeFileSync(path.join(theirs, "space/node_modules/x/a.js"), "x");
    await writeZip(theirs, [{ path: "space/index.html", bytes: 20 }, { path: "space/node_modules/x/a.js", bytes: 1 }], path.join(home, "space.zip"));
    expect(omg("new", "space-copy", "--from", "space.zip")).toMatchObject({ code: 0, stdout: expect.stringContaining("Made space-copy from space.zip: 1 file, and ohmygame.json.") });
    expect([existsSync(path.join(home, "space-copy/index.html")), existsSync(path.join(home, "space-copy/node_modules")), existsSync(path.join(home, "space-copy/ohmygame.json"))]).toEqual([true, false, true]);
    // A single folder named workspace is the game root even without a legacy manifest.
    await writeZip(theirs, [{ path: "workspace/index.html", source: path.join(theirs, "space/index.html"), bytes: 20 }], path.join(home, "workspace.zip"));
    expect(omg("new", "workspace-copy", "--from", "workspace.zip").code).toBe(0);
    expect(readFileSync(path.join(home, "workspace-copy/index.html"), "utf8")).toBe("<title>Space</title>");
    // Windows' own zips: Explorer writes names in the system's code page (GBK on Chinese Windows) without the UTF-8
    // flag, and PowerShell 5's Compress-Archive puts backslashes between folders.
    const windowsZip = async (name: string, written: Buffer, flags: number) => {
      const stand = "abcd/ef.txt".slice(0, written.length);
      mkdirSync(path.join(theirs, path.dirname(stand)), { recursive: true });
      writeFileSync(path.join(theirs, stand), "x");
      await writeZip(theirs, [{ path: stand, bytes: 1 }], path.join(home, name));
      const zip = readFileSync(path.join(home, name));
      for (let at = zip.indexOf(stand); at >= 0; at = zip.indexOf(stand, at + 1)) written.copy(zip, at);
      for (const [signature, flag] of [[0x04034b50, 6], [0x02014b50, 8]] as const) for (let at = 0; at + 4 <= zip.length; at++) if (zip.readUInt32LE(at) === signature) zip.writeUInt16LE(flags, at + flag);
      writeFileSync(path.join(home, name), zip);
    };
    await windowsZip("explorer.zip", Buffer.from([0xcb, 0xd8, 0xb2, 0xc4, 0x2f, 0xcd, 0xbc, 0x2e, 0x74, 0x78, 0x74]), 0);
    // The engine unpacks, so the language is its own: one started in Chinese, one in English.
    for (const language of ["zh", "en"]) mkdirSync(path.join(home, `${language}-home`));
    const inLanguage = (language: string, LC_ALL: string, ...args: string[]) => run({ home: path.join(home, `${language}-home`), cwd: home, env: { LC_ALL } }, args);
    try {
      expect(inLanguage("zh", "zh_CN.UTF-8", "new", "from-explorer", "--from", "explorer.zip")).toMatchObject({ code: 0 });
      expect(readFileSync(path.join(home, "from-explorer/图.txt"), "utf8")).toBe("x");
      expect(inLanguage("en", "en_US.UTF-8", "new", "from-explorer-en", "--from", "explorer.zip")).toMatchObject({ code: 2, stderr: expect.stringContaining("its file names aren't in UTF-8 or this computer's language") });
    } finally {
      inLanguage("zh", "zh_CN.UTF-8", "stop", "--no-start");
      inLanguage("en", "en_US.UTF-8", "stop", "--no-start");
    }
    await windowsZip("powershell.zip", Buffer.from("demo\\ef.txt"), 0x0800);
    expect(omg("new", "from-powershell", "--from", "powershell.zip")).toMatchObject({ code: 0 });
    expect(readFileSync(path.join(home, "from-powershell/ef.txt"), "utf8")).toBe("x");
    expect(omg("new", "space-folder", "--from", "theirs/space")).toMatchObject({ code: 0, stdout: expect.stringContaining("Made space-folder from space: 1 file, and ohmygame.json.") });
    expect(omg("new", "theirs/space/inner", "--from", "theirs/space")).toMatchObject({ code: 2, stderr: expect.stringContaining("The new project can't be inside the folder it starts from.") });
    writeFileSync(path.join(home, "not.zip"), "hello");
    expect(omg("new", "broken", "--from", "not.zip")).toMatchObject({ code: 2, stderr: expect.stringContaining("not.zip isn't a ZIP.") });
    expect(existsSync(path.join(home, "broken"))).toBe(false);
    expect(omg("new", "both", "--from", "not.zip", "--template", "phaser")).toMatchObject({ code: 2, stderr: expect.stringContaining("Start from a template, an example, --from or --kind, only one.") });

    // The new-project dialog uploads a dropped ZIP, then starts from it; the upload is gone afterwards.
    const endpoint = JSON.parse(readFileSync(path.join(home, "run/endpoint.json"), "utf8")) as { url: string; token: string };
    const uploaded = await fetch(`${endpoint.url}/v1/uploads`, { method: "PUT", headers: { authorization: `Bearer ${endpoint.token}` }, body: readFileSync(path.join(home, "space.zip")) });
    const { path: upload } = (await uploaded.json()) as { path: string };
    expect([uploaded.status, path.dirname(upload)]).toEqual([200, path.join(home, "uploads")]);
    expect(omg("new", "from-page", "--from", upload)).toMatchObject({ code: 0, stdout: expect.stringContaining("1 file, and ohmygame.json.") });
    expect(existsSync(upload)).toBe(false);
    expect((await fetch(`${endpoint.url}/v1/uploads`, { method: "PUT", body: "x" })).status).toBe(401);

    // The page's Export ZIP: the same files as omg export, with the same choices, for a known project only, and nothing left in the temp folder.
    const root = JSON.parse(exported.stdout).result.data.root as string;
    const before = readdirSync(os.tmpdir()).filter((name) => name.startsWith("omg-export-")).length;
    const download = await fetch(`${endpoint.url}/v1/project-export?${new URLSearchParams({ root })}`, { headers: { authorization: `Bearer ${endpoint.token}` } });
    expect([download.status, download.headers.get("content-disposition")]).toEqual([200, `attachment; filename="packed.zip"; filename*=UTF-8''packed.zip`]);
    const fromPage = path.join(home, "page-unzipped");
    expect((await unzip(Buffer.from(await download.arrayBuffer()), fromPage, { maxFiles: 100, maxBytes: 10_000_000 })).sort()).toEqual(
      // The zip omg export wrote beside the project isn't in it either: it's outside the project.
      await zipped("packed.zip"),
    );
    const gameOnly = await fetch(`${endpoint.url}/v1/project-export?${new URLSearchParams({ root, game: "1" })}`, { headers: { authorization: `Bearer ${endpoint.token}` } });
    expect((await unzip(Buffer.from(await gameOnly.arrayBuffer()), path.join(home, "page-game"), { maxFiles: 100, maxBytes: 10_000_000 })).sort()).toEqual(shared.map((file) => `packed/${file}`));
    const exports = () => readdirSync(os.tmpdir()).filter((name) => name.startsWith("omg-export-")).length;
    const archiveCache = path.join(home, "cache", "archives");
    const cachedArchives = () => (existsSync(archiveCache) ? readdirSync(archiveCache).length : 0);
    for (let tries = 0; (exports() > before || cachedArchives() > 0) && tries < 50; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(exports()).toBe(before);
    expect(cachedArchives()).toBe(0);
    expect((await fetch(`${endpoint.url}/v1/project-export?root=${encodeURIComponent(theirs)}`, { headers: { authorization: `Bearer ${endpoint.token}` } })).status).toBe(404);
    expect((await fetch(`${endpoint.url}/v1/project-export?${new URLSearchParams({ root })}`)).status).toBe(401);
    const ticketed = run({ home, cwd: home }, ["export", "--roots", root, "--ticket", "--json"]);
    expect(ticketed.code, ticketed.stderr).toBe(0);
    const ticketData = JSON.parse(ticketed.stdout).result.data as { ticket: string; name: string; exported: string[]; failed: string[] };
    expect(ticketData).toMatchObject({ name: "packed.zip", exported: [root], failed: [] });
    const fromTicket = await fetch(`${endpoint.url}/v1/project-export?${new URLSearchParams({ ticket: ticketData.ticket })}`, { headers: { authorization: `Bearer ${endpoint.token}` } });
    expect([fromTicket.status, fromTicket.headers.get("content-disposition")]).toEqual([200, `attachment; filename="packed.zip"; filename*=UTF-8''packed.zip`]);
    expect((await unzip(Buffer.from(await fromTicket.arrayBuffer()), path.join(home, "page-ticket"), { maxFiles: 100, maxBytes: 10_000_000 })).sort()).toEqual(await zipped("packed.zip"));
    expect((await fetch(`${endpoint.url}/v1/project-export?${new URLSearchParams({ ticket: ticketData.ticket })}`, { headers: { authorization: `Bearer ${endpoint.token}` } })).status).toBe(404);
  });

  test("a plugin's template starts a project: omg plugin add, omg templates, omg new --template", () => {
    const kit = path.join(home, "kit");
    mkdirSync(path.join(kit, "starts/tiny"), { recursive: true });
    writeFileSync(path.join(kit, "omg-plugin.json"), JSON.stringify({ name: "kit", version: "1.0.0", description: "Starts", templates: "starts" }));
    writeFileSync(path.join(kit, "starts/tiny/template.json"), JSON.stringify({ title: "Tiny", description: "One page" }));
    writeFileSync(path.join(kit, "starts/tiny/index.html"), "<title>New game</title>");
    expect(omg("plugin", "add", kit, "--yes").code).toBe(0);
    expect(omg("templates").stdout).toMatch(/\nkit\/tiny +Tiny {2}One page$/);
    expect(omg("new", "tiny-game", "--template", "kit/tiny")).toMatchObject({ code: 0, stdout: expect.stringContaining("Made tiny-game from the Tiny template: .gitignore, index.html, ohmygame.json.") });
    expect(readFileSync(path.join(home, "tiny-game/index.html"), "utf8")).toBe("<title>tiny-game</title>");
    expect(omg("plugin", "remove", "kit", "--yes").code).toBe(0);
  });

  test("omg project rename keeps the project on the list and stops its preview; omg project forget only takes it off", () => {
    expect(omg("new", "first-name").code).toBe(0);
    const before = path.join(home, "first-name");
    const inGame = (...args: string[]) => run({ home, cwd: before }, args);
    expect(inGame("preview").code).toBe(0);
    expect(omg("new", "taken").code).toBe(0);
    expect(inGame("project", "rename", "taken")).toMatchObject({ code: 1, stderr: expect.stringContaining("taken is already there") });
    expect(inGame("project", "rename", "a/b")).toMatchObject({ code: 2, stderr: expect.stringContaining("without slashes") });
    expect(inGame("project", "rename", "renamed.")).toMatchObject({ code: 2, stderr: expect.stringContaining("doesn't end in a dot") });
    expect(omg("new", "nul")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps nul for a device") });
    const renamed = inGame("project", "rename", "second-name", "--json");
    expect(renamed.code, renamed.stdout).toBe(0);
    const after = path.join(home, "second-name");
    expect(JSON.parse(renamed.stdout).result.data).toEqual({ root: after, from: before });
    expect(JSON.parse(renamed.stdout).result.text).toContain(`This shell is still in the old folder: cd ${after}`);
    expect([existsSync(before), existsSync(path.join(after, "ohmygame.json"))]).toEqual([false, true]);
    const listed = omg("project", "list").stdout;
    expect(listed).toContain(after);
    expect(listed).not.toContain(before);
    // The old preview stopped; one starts at the new folder.
    expect(JSON.parse(run({ home, cwd: after }, ["preview", "--json"]).stdout).result.data.root).toBe(after);

    expect(omg("project", "forget", "second-name")).toMatchObject({ code: 0, stdout: `Took second-name off the list; ${after} is as it was.` });
    expect(omg("project", "list").stdout).not.toContain(after);
    expect(existsSync(path.join(after, "index.html"))).toBe(true);
    expect(omg("project", "forget", "second-name")).toMatchObject({ code: 1, stderr: expect.stringContaining("isn't on the projects list") });

    // --trash reaches the engine via the CLI, enforces guardrails, and forgets already-missing folders cleanly.
    expect(omg("new", "trash-check").code).toBe(0);
    const trashCheck = path.join(home, "trash-check");
    rmSync(path.join(trashCheck, "ohmygame.json"));
    expect(omg("project", "forget", "trash-check", "--trash")).toMatchObject({ code: 2, stderr: expect.stringContaining("ohmygame.json") });
    rmSync(trashCheck, { recursive: true, force: true });
    expect(omg("project", "forget", "trash-check", "--trash")).toMatchObject({ code: 0, stdout: `Took trash-check off the list; ${trashCheck} was already gone.` });
    run({ home, cwd: after }, ["preview", "--stop"]);
  });

  test("omg project cover, icon and models are kept in ohmygame.json, keeping the rest; --auto and --clear take them out", () => {
    expect(omg("new", "covered").code).toBe(0);
    const root = path.join(home, "covered");
    const inGame = (...args: string[]) => run({ home, cwd: root }, args);
    const projectFile = path.join(root, "ohmygame.json");
    writeFileSync(projectFile, `${JSON.stringify({ type: "general", title: "Kept" }, null, 2)}\n`);
    mkdirSync(path.join(root, "art"));
    writeFileSync(path.join(root, "art", "title.png"), "png");
    writeFileSync(path.join(root, "notes.txt"), "text");
    writeFileSync(path.join(home, "outside.png"), "png");
    const coverOf = () => (JSON.parse(omg("project", "list", "--json").stdout) as { result: { data: { projects: { root: string; cover?: string }[] } } }).result.data.projects.find((project) => project.root === root)?.cover;

    expect(inGame("project", "cover")).toMatchObject({ code: 0, stdout: expect.stringContaining("No cover yet") });
    expect(inGame("project", "cover", "notes.txt")).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't a png, jpg, webp or gif") });
    expect(inGame("project", "cover", "../outside.png")).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't in the project") });
    expect(inGame("project", "cover", "art/missing.png")).toMatchObject({ code: 1, stderr: expect.stringContaining("There is no art/missing.png") });
    expect(run({ home, cwd: path.join(root, "art") }, ["project", "cover", "title.png", "--json"])).toMatchObject({ code: 0 });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general", title: "Kept", cover: "art/title.png" });
    expect(coverOf()).toBe(path.join(root, "art", "title.png"));
    expect(inGame("project", "cover").stdout).toBe("The cover is art/title.png.");
    // A deleted picture is no cover.
    renameSync(path.join(root, "art", "title.png"), path.join(root, "art", "moved.png"));
    expect(coverOf()).toBeUndefined();

    expect(inGame("project", "cover", "--auto")).toMatchObject({ code: 0, stdout: "The cover is the latest playtest's last screenshot again." });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general", title: "Kept" });
    // The icon, the same way: named in ohmygame.json, listed for the sidebar, --clear takes it out.
    const listed = () => (JSON.parse(omg("project", "list", "--json").stdout) as { result: { data: { projects: { root: string; icon?: string; symbol?: { icon?: string; tone?: number } }[] } } }).result.data.projects.find((project) => project.root === root);
    const iconOf = () => listed()?.icon;
    expect(inGame("project", "icon").stdout).toBe("The icon is the default leaf on background 1. `omg project icon <image>` or `--symbol` chooses one.");
    expect(inGame("project", "icon", "notes.txt")).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't a png, jpg, webp or gif") });
    expect(inGame("project", "icon", "art/moved.png")).toMatchObject({ code: 0, stdout: "The icon is now art/moved.png." });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general", title: "Kept", icon: "art/moved.png" });
    expect([iconOf(), coverOf()]).toEqual([path.join(root, "art", "moved.png"), undefined]);
    // Or one of the default icons on a background, which takes the picture's place; a later version's values are kept.
    expect(inGame("project", "icon", "--symbol", "dragon")).toMatchObject({ code: 2 });
    expect(inGame("project", "icon", "--tone", "4")).toMatchObject({ code: 2 });
    expect(inGame("project", "icon", "art/moved.png", "--symbol", "ufo")).toMatchObject({ code: 2, stderr: expect.stringContaining("one of them") });
    expect(inGame("project", "icon", "--symbol", "ufo", "--tone", "3")).toMatchObject({ code: 0, stdout: "The icon is now the default ufo on background 3." });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general", title: "Kept", symbol: { icon: "ufo", tone: 3 } });
    expect(listed()).toMatchObject({ symbol: { icon: "ufo", tone: 3 } });
    expect(iconOf()).toBeUndefined();
    writeFileSync(projectFile, `${JSON.stringify({ type: "general", symbol: { icon: "dragon", tone: 2, glow: true } })}\n`);
    expect(listed()).toMatchObject({ symbol: { tone: 2 } });
    expect(inGame("project", "icon").stdout).toMatch(/^The icon is the default leaf on background 2\./);
    expect(inGame("project", "icon", "--tone", "0")).toMatchObject({ code: 0, stdout: "The icon is now the default leaf on background 0." });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general", symbol: { icon: "dragon", tone: 0, glow: true } });
    writeFileSync(projectFile, `${JSON.stringify({ type: "general", symbol: "dragon" })}\n`);
    expect(inGame("project", "icon", "--symbol", "cat")).toMatchObject({ code: 1, stderr: expect.stringContaining("left as it is") });
    expect(inGame("project", "icon", "--clear").stdout).toBe("The icon is now the default leaf on background 1.");
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general" });
    expect(listed()?.symbol).toBeUndefined();
    // The project's own models, the same way: only one there is is kept, and --clear leaves the rest as it was.
    expect(inGame("project", "models", "image", "acme/x")).toMatchObject({ code: 1, stderr: expect.stringContaining("No image model acme/x.") });
    expect(inGame("project", "models", "--clear")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^image: this computer's.*\nvideo: /) });
    expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({ type: "general" });
    // What can't be read isn't written over.
    writeFileSync(projectFile, "{ not json");
    expect(inGame("project", "cover", "art/moved.png")).toMatchObject({ code: 1, stderr: expect.stringContaining("isn't JSON") });
    expect(readFileSync(projectFile, "utf8")).toBe("{ not json");
  });

  test("omg config set projects.folder takes ~ and relative folders; power.keepAwake is on or off", () => {
    expect(omg("config", "set", "projects.folder", "~/Made/games")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^projects\.folder = .+[\\/]Made[\\/]games$/) });
    expect(omg("config", "get", "projects.folder").stdout).not.toContain("~");
    expect(omg("config", "set", "power.keepAwake", "sometimes")).toMatchObject({ code: 2, stderr: expect.stringContaining("power.keepAwake is on or off") });
    expect(omg("config", "set", "power.keepAwake", "off")).toMatchObject({ code: 0, stdout: "power.keepAwake = off" });
    omg("config", "unset", "projects.folder");
    omg("config", "unset", "power.keepAwake");
  });

  test("omg config set network.proxy: requests out go through it, its password stays out of output", async () => {
    const proxy = await fakeProxy({ [`/omg/${packageName()}.version`]: "99.0.0\n" });
    try {
      const host = new URL(proxy.url).host;
      expect(omg("config", "set", "network.proxy", "socks5://127.0.0.1:1080")).toMatchObject({ code: 2, stderr: expect.stringContaining("SOCKS isn't supported") });
      expect(omg("config", "set", "network.proxy", `http://pat:hunter2@${host}`)).toMatchObject({ code: 0, stdout: `network.proxy = http://pat:***@${host}` });
      expect(omg("config", "list").stdout).not.toContain("hunter2");
      expect(omg("config", "set", "update.url", "http://10.255.255.1/omg").code).toBe(0);
      // Async: the proxy answers from this process.
      expect(await runAsync({ home }, ["update", "--check"])).toMatchObject({ code: 0, stdout: expect.stringContaining("omg 99.0.0 is available") });
      // The web UI's download step, through the CLI too; an engine run from source only reports.
      expect(await runAsync({ home }, ["update", "--download"])).toMatchObject({ code: 2, stderr: expect.stringContaining("runs from the source repository") });
      expect(omg("config", "set", "update.url", "https://updates.example.test").code).toBe(0);
      expect((await runAsync({ home }, ["update", "--check"])).code).not.toBe(0);
      expect(proxy.seen).toEqual([`GET http://10.255.255.1/omg/${packageName()}.version`, `GET http://10.255.255.1/omg/${packageName()}.version`, "CONNECT updates.example.test:443"]);
      // omg network check: any answer through the proxy is reaching it; a proxy that turns the tunnel down is not.
      const reached = JSON.parse((await runAsync({ home }, ["network", "check", "http://10.255.255.1/models", "--json"])).stdout).result;
      expect(reached).toMatchObject({ text: expect.stringMatching(new RegExp(`^Reached 10\\.255\\.255\\.1 through http://pat:\\*\\*\\*@${host} in \\d+ ms\\.`)), data: { host: "10.255.255.1", reachable: true, proxy: `http://pat:***@${host}` } });
      const refused = await runAsync({ home }, ["network", "check"]);
      expect(refused).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Couldn't reach api\.openai\.com through http:\/\/pat:\*\*\*@/) });
      expect(reached.text + refused.stdout).not.toContain("hunter2");
      // An address with an account in it is refused before it is recorded anywhere (the job, the answer).
      // A backslash is a slash to the URL parser, which also drops tabs and line breaks: neither hides one.
      const withAccount = await Promise.all(["https://me:secret@example.test/", "https://\\me:secret@example.test/", "https://\t/me:secret@example.test/", "https://x.test\n/me:secret@example.test/"].map((address) => runAsync({ home }, ["network", "check", address])));
      expect(withAccount.map((answer) => answer.code)).toEqual([2, 2, 2, 2]);
      expect(withAccount.map((answer) => answer.stderr + answer.stdout).join("") + (await runAsync({ home }, ["jobs", "--json"])).stdout).not.toContain("secret");
      // network.bypass & update.auto round-trip through omg config (update.auto defaults to on).
      expect(omg("config", "set", "network.bypass", "localhost, .local")).toMatchObject({ code: 0, stdout: "network.bypass = localhost, .local" });
      expect(omg("config", "set", "update.auto", "off")).toMatchObject({ code: 0, stdout: "update.auto = off" });
      expect(omg("config", "set", "update.auto", "on")).toMatchObject({ code: 0, stdout: "update.auto = on" });
      expect(omg("config", "unset", "network.bypass").code).toBe(0);
      expect(omg("config", "unset", "update.auto").code).toBe(0);
      // `omg stop --no-start --if-update-ready` returns immediately without stopping when no staged update is ready.
      const keepAlive = omg("stop", "--no-start", "--if-update-ready", "--json");
      expect(keepAlive.code).toBe(0);
      expect(JSON.parse(keepAlive.stdout).result.data).toMatchObject({ stopped: false });
      expect(omg("status", "--no-start").code).toBe(0);
    } finally {
      omg("config", "unset", "network.proxy");
      omg("config", "unset", "update.url");
      await proxy.close();
    }
  });

  test("plugins that come with OhMyGame: the agents and model services count as installed (omg plugin list --all), omg plugin add <name>; a plugin that makes media is a provider", () => {
    type Row = { name: string; builtIn?: true; seeded?: boolean; materialized?: boolean; official?: boolean; enabled?: boolean; compatible?: boolean; code?: boolean; description: unknown; categories?: string[]; try?: unknown[]; keys: Record<string, boolean>; keyNotes: Record<string, unknown>; provides?: string[]; agents?: string[] };
    const listed = (JSON.parse(omg("plugin", "list", "--all", "--json").stdout) as { result: { data: { plugins: Row[]; available: { name: string }[] } } }).result.data;
    expect(listed.plugins.map((plugin) => plugin.name)).toEqual(["antigravity-cli", "elevenlabs", "fal", "fish-audio", "gemini", "hyper3d", "meshy", "minimax", "openai", "opencode", "openrouter", "tripo", "volcengine", "voxa3d"]);
    expect(listed.plugins.every((plugin) => plugin.builtIn && plugin.seeded && plugin.materialized === false && plugin.official && plugin.enabled && plugin.compatible)).toBe(true);
    expect(listed.available).toEqual([]);
    const both = { en: expect.any(String), "zh-CN": expect.any(String) };
    // What it makes, before its key installs it, and what it adds to chats: the plugins page groups them by these.
    expect(listed.plugins.find((plugin) => plugin.name === "fal")).toMatchObject({ keys: { apiKey: false }, keyNotes: { apiKey: both }, categories: ["gateway"], provides: ["image", "video", "audio", "3d"] });
    expect(listed.plugins.find((plugin) => plugin.name === "antigravity-cli")).toMatchObject({ displayName: "Antigravity CLI", homepage: "https://antigravity.google/docs/cli/install", categories: ["agent"], agents: ["antigravity"], keys: {} });
    expect(listed.plugins.find((plugin) => plugin.name === "openai")).toMatchObject({ categories: ["model", "art"], provides: ["image"] });
    expect(listed.plugins.find((plugin) => plugin.name === "fish-audio")).toMatchObject({ categories: ["model", "audio"], provides: ["audio"] });
    // Each says what it is, and what to try it with (Try it on the plugins page), in English and Chinese; one that adds an
    // agent is tried in a chat with it.
    for (const plugin of listed.plugins) {
      expect(plugin.description, plugin.name).toMatchObject(both);
      if (!plugin.agents) expect(plugin.try?.[0], plugin.name).toMatchObject(both);
    }
    expect(omg("plugin", "list", "--all").stdout).toMatch(/^Part of OhMyGame:\n {2}antigravity-cli 0\.1\.0\n[^]* {2}fal 0\.1\.\d+ {2}needs apiKey \(omg provider key\)/);
    // Only what's installed without --all; nothing removes them.
    expect(omg("plugin", "list").stdout).toContain("No plugins installed.");
    expect(omg("plugin", "remove", "opencode", "--yes").code).not.toBe(0);
    // The name wins over a folder of that name where the command runs.
    mkdirSync(path.join(home, "openrouter"));
    expect(omg("plugin", "add", "openrouter")).toMatchObject({ code: 7, stdout: expect.stringContaining("Install openrouter 0.1.4, which comes with OhMyGame: ") });
    expect(omg("plugin", "add", "openrouter", "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed openrouter 0.1.4") });
    // Up to date: it says so without asking for --yes.
    expect(omg("plugin", "update")).toMatchObject({ code: 0, stdout: "openrouter 0.1.4 is the newest that comes with this OhMyGame." });
    const after = (JSON.parse(omg("plugin", "list", "--all", "--json").stdout) as { result: { data: { plugins: Row[] } } }).result.data.plugins;
    // Installed, what it makes comes from the entries it loaded, and orthogonal `seeded`/`materialized` stay accurate.
    expect(after.filter((plugin) => plugin.name === "openrouter")).toEqual([expect.objectContaining({ displayName: "OpenRouter", source: "openrouter", seeded: true, materialized: true, official: true, enabled: true, compatible: true, code: true, categories: ["gateway"], provides: ["image", "video"] })]);
    expect(after.find((plugin) => plugin.name === "openrouter")).not.toHaveProperty("builtIn");
    // Exact group help (`omg plugin --help`) works cleanly from cached catalog.json without clobbering it.
    expect(omg("plugin", "--help")).toMatchObject({ code: 0, stdout: expect.stringContaining("plugin list") });
    // v0.0.0-beta.5.15 migration CLI contract replay (idempotent across repeated runs, including `--json --input - --yes`).
    for (let pass = 0; pass < 2; pass++) {
      const replayAdd = omg("plugin", "add", "openrouter", "--json", "--yes");
      expect(replayAdd.code).toBe(0);
      expect(JSON.parse(replayAdd.stdout).ok).toBe(true);
      const replayKey = run(
        { home, input: JSON.stringify({ provider: "openrouter", value: "sk-or-migrator-replay" }) },
        ["provider", "key", "--json", "--input", "-", "--yes"],
      );
      expect(replayKey.code).toBe(0);
      expect(JSON.parse(replayKey.stdout).ok).toBe(true);
      expect(omg("plugin", "config", "openrouter", "--json")).toMatchObject({ code: 0, stdout: expect.stringContaining('"apiKey":true') });
    }
    expect(omg("provider", "key", "openrouter", "").code).toBe(0);
    // A plugin plugins/market.json names doesn't come with OhMyGame: its name is ohmygame/<name> in the index (off here).
    expect(omg("plugin", "add", "godot")).toMatchObject({ code: 2, stderr: expect.stringContaining("nor ohmygame/godot in the plugin index") });
    expect(omg("plugin", "add", "nothing-like-it")).toMatchObject({ code: 2, stderr: expect.stringContaining("omg plugin list --all") });
    expect(omg("plugin", "remove", "openrouter", "--yes").code).toBe(0);
    rmSync(path.join(home, "openrouter"), { recursive: true });

    // Another plugin that makes media is a provider once it is installed, its key the plugin's.
    const pics = path.join(home, "pics-plugin");
    mkdirSync(pics);
    writeFileSync(path.join(pics, "omg-plugin.json"), JSON.stringify({ name: "pics", displayName: { en: "Pics", "zh-CN": "图片" }, version: "0.1.0", description: "Pictures", about: { en: "Creates and flips game images.", "zh-CN": "生成并翻转游戏图片。" }, homepage: "https://pics.example.test", secrets: { token: { about: "Its token", hosts: ["pics.example.test"] } }, endpoints: { about: "Custom image servers" }, entries: "entries.mjs" }));
    // And a tool for pictures, offered on them; one that needs more than the file isn't.
    const tool = (name: string, extra = {}) => `{ name: "${name}", summary: "Flip", risk: "write", scope: "project", tool: { media: ["image"], title: { en: "Flip", "zh-CN": "翻转" } }, input: { type: "object", properties: { file: { type: "string" }, ...${JSON.stringify(extra)} }, required: ["file", ...Object.keys(${JSON.stringify(extra)})] }, run: async () => "flipped" }`;
    writeFileSync(path.join(pics, "entries.mjs"), `export default [{ name: "draw", summary: "Draw", risk: "paid", scope: "project", provides: "image", modelSource: "list_models", input: { type: "object", properties: { prompt: { type: "string" }, model: { anyOf: [{ const: "base", title: "Base" }], default: "base" } } }, run: async () => "drew" }, { name: "list_models", summary: "List models", risk: "read", scope: "global", input: { type: "object", properties: {} }, run: async () => ({ text: "2 models", data: { models: [{ id: "dyn-1", title: "Dynamic 1" }, { id: "dyn-2", title: "Dynamic 2" }] } }) }, ${tool("flip")}, ${tool("turn", { degrees: { type: "integer" } })}];\n`);
    const providers = () => (JSON.parse(omg("provider", "list", "--json").stdout) as { result: { data: { providers: { id: string }[] } } }).result.data.providers;
    expect(providers().map((provider) => provider.id)).not.toContain("pics");
    expect(omg("plugin", "add", pics, "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Entry turn is a tool, so it takes the file as a string \"file\" and needs nothing else") });
    expect((JSON.parse(omg("plugin", "list", "--json").stdout) as { result: { data: { plugins: Record<string, unknown>[] } } }).result.data.plugins.find((plugin) => plugin.name === "pics")).toMatchObject({
      about: { en: "Creates and flips game images.", "zh-CN": "生成并翻转游戏图片。" },
      homepage: "https://pics.example.test",
      dynamicModels: true,
    });
    // Dynamic model refresh updates catalog + omg models end-to-end across Rust CLI and TS engine.
    expect(omg("plugin", "refresh-models", "pics")).toMatchObject({ code: 0, stdout: expect.stringContaining("Updated Pics: added 2, removed 1 model.") });
    const refreshedModels = (JSON.parse(omg("models", "image", "--json").stdout) as { result: { data: { media: { models: { name: string }[] }[] } } }).result.data.media[0]!.models;
    expect(refreshedModels.filter((m) => m.name.startsWith("pics/")).map((m) => m.name)).toEqual(["pics/dyn-1", "pics/dyn-2"]);
    expect(JSON.parse(omg("schema", "pics", "flip").stdout)).toMatchObject({ tool: { media: ["image"], title: { en: "Flip", "zh-CN": "翻转" } } });
    expect(providers().find((provider) => provider.id === "pics")).toEqual({ id: "pics", title: "Pics", displayName: { en: "Pics", "zh-CN": "图片" }, kinds: ["image"], set: false, enabled: true, plugin: "pics", pluginKey: "token", dynamicModels: true });
    expect(omg("provider", "list").stdout).toMatch(/pics +not set +Pics: image/);
    expect(omg("provider", "key", "pics", "pics-secret")).toMatchObject({ code: 0, stdout: expect.stringContaining("Set pics token") });
    expect(omg("plugin", "config", "pics").stdout).toMatch(/token +set/);
    expect(providers().find((provider) => provider.id === "pics")).toMatchObject({ set: true });
    // User-bound plugin endpoints work end-to-end across Rust CLI and TS engine without ever printing secrets.
    expect(omg("plugin", "endpoint", "set", "pics", "srv", "--url", "https://srv.example.test", "--label", "My Server", "--secret", "ep-top-secret")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Added pics endpoint srv (https://srv.example.test, secret set)"),
    });
    const epList = omg("plugin", "endpoint", "list", "pics", "--json");
    expect(epList.code).toBe(0);
    expect(epList.stdout).not.toContain("ep-top-secret");
    expect((JSON.parse(epList.stdout) as { result: { data: { endpoints: unknown[] } } }).result.data.endpoints).toEqual([
      { id: "srv", label: "My Server", url: "https://srv.example.test", hasSecret: true },
    ]);
    expect(omg("plugin", "endpoint", "remove", "pics", "srv").code).toBe(0);
    expect(omg("plugin", "remove", "pics", "--yes").code).toBe(0);
    expect(providers().map((provider) => provider.id)).not.toContain("pics");
    // A provider's id is its address: a plugin named as a custom provider added before isn't a provider, and the key stays the custom one's.
    expect(omg("provider", "add", "Pics", "http://127.0.0.1:9/v1", "pic-1").code).toBe(0);
    expect(omg("plugin", "add", pics, "--yes").code).toBe(0);
    expect(providers().filter((provider) => provider.id === "pics")).toEqual([expect.objectContaining({ custom: expect.anything() })]);
    expect(omg("provider", "key", "pics", "custom-secret")).toMatchObject({ code: 0, stdout: expect.stringContaining("Set Pics's key") });
    expect(omg("plugin", "config", "pics").stdout).toMatch(/token +not set/);
    // Edit, enable/disable, configure per-model capabilities, hide/show models, and built-in Base URL override through the CLI.
    expect(omg("provider", "update", "pics", "--name", "Pics Studio", "--models", "pic-1", "--models", "pic-2")).toMatchObject({ code: 0, stdout: expect.stringContaining("Updated Pics Studio (pics): 2 models.") });
    expect(
      omg(
        "provider",
        "model",
        "pics",
        "pic-1",
        "--name",
        "Pic Pro",
        "--reasoning",
        "--thinking-levels",
        "off",
        "--thinking-levels",
        "high",
        "--thinking-levels",
        "xhigh",
        "--thinking-format",
        "openrouter",
        "--vision",
        "--context-window",
        "200000",
        "--max-tokens",
        "32768",
      ),
    ).toMatchObject({ code: 0, stdout: expect.stringContaining("pics/pic-1") });
    expect((JSON.parse(omg("provider", "model", "pics", "pic-1", "--json").stdout) as { result: { data: { config?: Record<string, unknown> } } }).result.data.config).toEqual({
      name: "Pic Pro",
      reasoning: true,
      thinkingLevels: ["off", "high", "xhigh"],
      thinkingFormat: "openrouter",
      vision: true,
      contextWindow: 200_000,
      maxTokens: 32_768,
    });
    expect(omg("provider", "model", "pics", "pic-1", "--max-tokens", "300000").code).not.toBe(0);
    expect(omg("provider", "model", "pics", "pic-1", "--reset")).toMatchObject({ code: 0, stdout: expect.stringContaining("Pi defaults") });
    expect((JSON.parse(omg("provider", "model", "pics", "pic-1", "--json").stdout) as { result: { data: { config?: unknown } } }).result.data.config).toBeUndefined();
    expect(omg("provider", "enable", "pics", "--no-enabled")).toMatchObject({ code: 0, stdout: expect.stringContaining("Disabled") });
    expect(providers().find((provider) => provider.id === "pics")).toMatchObject({ enabled: false });
    expect(omg("provider", "enable", "pics", "--enabled").code).toBe(0);
    expect(omg("provider", "models", "--hide", "pics/pic-2")).toMatchObject({ code: 0 });
    expect((JSON.parse(omg("provider", "list", "--json").stdout) as { result: { data: { hiddenModels: string[] } } }).result.data.hiddenModels).toContain("pics/pic-2");
    expect(omg("provider", "models", "--show", "pics/pic-2").code).toBe(0);
    expect(providers().find((provider) => provider.id === "openai")).toMatchObject({ defaultBaseUrl: "https://api.openai.com/v1" });
    // A key from MiniMax's platform in China is MiniMax (China)'s, apart from the global one's.
    expect(omg("provider", "key", "minimax-cn", "cn-secret").code).toBe(0);
    expect(omg("provider", "list").stdout).toMatch(/minimax-cn +set +MiniMax \(China\): language\n/);
    expect(omg("provider", "list").stdout).toMatch(/minimax +not set +MiniMax: language, video\n/);
    expect(omg("provider", "key", "minimax-cn", "").code).toBe(0);
    // Full Pi catalog parity: gateways, China plans, OAuth-only subscriptions, and isolated shared-env pairs.
    const allListed = providers() as { id: string; set?: boolean; oauthOnly?: boolean; multiStepApiKey?: boolean; authMethods?: { type: string }[] }[];
    for (const expectedId of ["opencode", "opencode-go", "vercel-ai-gateway", "moonshotai-cn", "kimi-coding", "qwen-token-plan-cn", "fireworks", "together", "github-copilot", "openai-codex", "google-ai-ultra", "azure", "amazon-bedrock", "google-vertex", "cloudflare-ai-gateway"]) {
      expect(allListed.some((provider) => provider.id === expectedId), expectedId).toBe(true);
    }
    expect(allListed.find((provider) => provider.id === "openai")?.authMethods?.some((method) => method.type === "oauth")).toBe(true);
    expect(allListed.find((provider) => provider.id === "openai-codex")).toMatchObject({ oauthOnly: true });
    expect(allListed.find((provider) => provider.id === "amazon-bedrock")).toMatchObject({ multiStepApiKey: true });
    // Shared-env pair isolation: setting opencode-go writes its own $OMG_PROVIDER_KEY ref without setting opencode.
    expect(omg("provider", "key", "opencode-go", "go-secret").code).toBe(0);
    expect(providers().find((provider) => provider.id === "opencode-go")).toMatchObject({ set: true });
    expect(providers().find((provider) => provider.id === "opencode")).toMatchObject({ set: false });
    expect(omg("provider", "key", "opencode-go", "").code).toBe(0);
    // OAuth-only provider rejects provider key and points at provider login; logout works end-to-end.
    expect(omg("provider", "key", "openai-codex", "sk-nope")).toMatchObject({ code: expect.any(Number), stderr: expect.stringContaining("omg provider login openai-codex") });
    expect(omg("provider", "logout", "openai")).toMatchObject({ code: 0, stdout: expect.stringContaining("Signed out of OpenAI") });
    expect(omg("provider", "url", "openai", "https://relay.example.test/v1")).toMatchObject({ code: 0, stdout: expect.stringContaining("https://relay.example.test/v1") });
    expect(omg("provider", "url", "openai", "")).toMatchObject({ code: 0, stdout: expect.stringContaining("default") });
    // Multi-usage custom relay through the CLI: duplicate guard, automatic image/video classification, per-model protocol override, and removal.
    expect(omg("provider", "add", "Multi Relay", "http://127.0.0.1:9/v1", "gpt-5.4", "gpt-image-2", "veo-3.1", "--no-allow-overwrite")).toMatchObject({ code: 0 });
    expect(omg("provider", "add", "multi relay", "http://127.0.0.1:9/v1", "gpt-5.4", "--no-allow-overwrite").code).not.toBe(0);
    expect(providers().find((provider) => provider.id === "multi-relay")).toMatchObject({ kinds: ["language", "image", "video"] });
    expect(omg("models", "image").stdout).toContain("multi-relay/gpt-image-2");
    expect(omg("models", "video").stdout).toContain("multi-relay/veo-3.1");
    expect(omg("provider", "model", "multi-relay", "gpt-5.4", "--api", "anthropic-messages", "--base-url", "https://alt.example.test")).toMatchObject({ code: 0 });
    expect((JSON.parse(omg("provider", "model", "multi-relay", "gpt-5.4", "--json").stdout) as { result: { data: { config?: Record<string, unknown> } } }).result.data.config).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://alt.example.test",
    });
    expect(omg("provider", "model", "multi-relay", "veo-3.1", "--remove")).toMatchObject({ code: 0, stdout: expect.stringContaining("Removed veo-3.1") });
    expect(omg("models", "video").stdout).not.toContain("multi-relay/veo-3.1");
    expect(omg("provider", "remove", "multi-relay").code).toBe(0);
    expect(omg("provider", "remove", "pics").code).toBe(0);
    expect(omg("plugin", "remove", "pics", "--yes").code).toBe(0);
    rmSync(pics, { recursive: true });
  });

  test("the 3D, video and picture plugins: omg plugin add meshy tripo hyper3d minimax volcengine openrouter, their models in omg models, and gen asks for the key", () => {
    // Generations go into a project.
    const crate = path.join(home, "crate-game");
    mkdirSync(crate);
    const here = (...args: string[]) => run({ home, cwd: crate }, args);
    expect(here("init").code).toBe(0);
    for (const [name, version] of [["meshy", "0.2.1"], ["tripo", "0.2.1"], ["hyper3d", "0.2.1"]]) expect(omg("plugin", "add", name!, "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining(`Installed ${name} ${version}`) });
    expect(JSON.parse(omg("schema", "meshy", "animate").stdout)).toMatchObject({ tool: { media: ["3d"], title: { en: "Animate (Meshy)" } } });
    expect(JSON.parse(omg("schema", "tripo", "remesh").stdout)).toMatchObject({ tool: { media: ["3d"], title: { en: "Remesh (Tripo)" } } });
    expect(JSON.parse(omg("schema", "hyper3d", "balance").stdout)).toMatchObject({ name: "hyper3d_balance", risk: "read" });
    const models = omg("models", "3d");
    expect(models.stdout).toContain("meshy/latest");
    expect(models.stdout).toContain("meshy/meshy-t2.5");
    expect(models.stdout).toContain("tripo/P1-20260311");
    expect(models.stdout).toContain("hyper3d/Gen-2.5-Medium");
    const gen = here("gen", "3d", "a wooden crate", "--model", "tripo/P1-20260311", "--yes");
    expect(gen.code).not.toBe(0);
    expect(gen.stderr).toContain("omg plugin config tripo apiKey <value>");
    const rodin = here("gen", "3d", "a wooden crate", "--model", "hyper3d/Sketch", "--options", '{"pose":true}', "--yes");
    expect(rodin.stderr).toContain("omg plugin config hyper3d apiKey <value>");
    for (const name of ["meshy", "tripo", "hyper3d"]) expect(omg("plugin", "remove", name, "--yes").code).toBe(0);
    // MiniMax's videos, each model also on its China service, and its own inputs through --options.
    expect(omg("plugin", "add", "minimax", "--yes").code).toBe(0);
    expect(omg("models", "video").stdout).toContain("minimax/MiniMax-H3-Max-cn");
    const video = here("gen", "video", "waves", "--model", "minimax/MiniMax-H3", "--seconds", "6", "--options", '{"imagesAs":"reference"}', "--yes");
    expect(video.stderr).toContain("omg plugin config minimax apiKey <value>");
    expect(omg("plugin", "remove", "minimax", "--yes").code).toBe(0);
    // Volcengine's Seedream pictures and Seedance videos.
    expect(omg("plugin", "add", "volcengine", "--yes").code).toBe(0);
    expect(omg("models", "image").stdout).toContain("volcengine/doubao-seedream-5-0-pro-260628");
    expect(omg("models", "video").stdout).toContain("volcengine/dreamina-seedance-2-5-260628");
    expect(here("gen", "image", "a castle", "--model", "volcengine/doubao-seedream-5-0-260128", "--resolution", "4K", "--yes").stderr).toContain("omg plugin config volcengine apiKey <value>");
    // Its sound: Seed Audio 1.5 uses the Ark apiKey; legacy Seed Audio 1.0 uses the speech key; voices listed without one.
    expect(omg("models", "audio").stdout).toContain("volcengine/doubao-seed-audio-1-5-261128");
    expect(omg("models", "audio").stdout).toContain("volcengine/seed-audio-1.0");
    expect(here("gen", "audio", "rain on a tin roof", "--model", "volcengine/doubao-seed-audio-1-5-261128", "--seconds", "8", "--yes").stderr).toContain("omg plugin config volcengine apiKey <value>");
    expect(here("gen", "audio", "rain on a tin roof", "--model", "volcengine/seed-audio-1.0", "--seconds", "8", "--yes").stderr).toContain("omg plugin config volcengine speechKey <value>");
    expect(omg("volcengine", "voices", "--language", "en", "--search", "tim").stdout).toContain("en_male_tim_uranus_bigtts");
    expect(omg("plugin", "remove", "volcengine", "--yes").code).toBe(0);
    // OpenRouter: its preferred models in omg models, any other by id through --options.
    expect(omg("plugin", "add", "openrouter", "--yes").code).toBe(0);
    expect(omg("models", "image").stdout).toContain("openrouter/google/gemini-3.1-flash-image");
    expect(here("gen", "image", "a castle", "--model", "openrouter/openai/gpt-image-2.5-flare", "--options", '{"other":"black-forest-labs/flux.2-pro"}', "--yes").stderr).toContain("omg plugin config openrouter apiKey <value>");
    expect(omg("plugin", "remove", "openrouter", "--yes").code).toBe(0);
    rmSync(crate, { recursive: true });
  });

  test("a plugin that runs a program: Godot's template, headless runs, and omg play on its web export", () => {
    // Its own engine, whose PATH has a fake godot first.
    const godotHome = path.join(home, "godot-home");
    const bin = path.join(godotHome, "bin");
    mkdirSync(bin, { recursive: true });
    writeProgram(path.join(bin, "godot"), path.join(root, "test/fixtures/fake-godot.ts"));
    const godot = (...args: string[]) => run({ home: godotHome, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, args);
    try {
      expect(godot("plugin", "add", path.join(root, "plugins/godot"), "--yes").code).toBe(0);
      expect(godot("new", "space", "--template", "godot/2d").stdout).toContain("Made space from the Godot Game template:");
      const inGame = (...args: string[]) => run({ home: godotHome, cwd: path.join(godotHome, "space"), env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, args);
      expect(inGame("godot", "run", "--frames", "10")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Ran 10 frames with no errors \(exit 0\)\./) });
      const log = path.join(godotHome, "game.log");
      const check = { window: true, args: ["--trace"], env: { FAKE_GODOT_LOG: log } };
      expect(inGame("godot", "run", "--input", JSON.stringify(check)).code).toBe(0);
      expect(inGame("godot", "run").code).toBe(0);
      expect(readFileSync(log, "utf8").trim()).toBe("--path . --quit-after 60 -- --trace");
      expect(inGame("godot", "run", "--input", JSON.stringify({ env: { LD_PRELOAD: "/tmp/inject.so" } }))).toMatchObject({ code: 1, stderr: expect.stringContaining("can't be set") });
      expect(inGame("godot", "run", "--input", JSON.stringify({ env: { PATH: "/tmp/bin" } }))).toMatchObject({ code: 1, stderr: expect.stringContaining("can't be set") });
      expect(inGame("godot", "run", "--input", JSON.stringify({ env: { VK_IMPLICIT_LAYER_PATH: "/tmp/layers" } }))).toMatchObject({ code: 1, stderr: expect.stringContaining("can't be set") });
      expect(inGame("godot", "run", "--input", JSON.stringify({ env: { XDG_DATA_HOME: "/tmp/xdg" } }))).toMatchObject({ code: 1, stderr: expect.stringContaining("can't be set") });
      const played = inGame("play", "--settle", "100");
      expect(played).toMatchObject({ code: 0, stdout: expect.stringContaining('Played "Godot game"') });
      expect(existsSync(path.join(godotHome, "space/.ohmygame/build/web/index.html"))).toBe(true);
    } finally {
      godot("stop", "--no-start");
    }
  }, 60_000);

  test("the Unity plugin says which Editor a project needs and where Unity Hub gets it: omg unity status, check", () => {
    // A version no computer has, so the answers don't depend on what is installed here.
    const game = path.join(home, "tanks");
    mkdirSync(path.join(game, "ProjectSettings"), { recursive: true });
    mkdirSync(path.join(game, "Assets"));
    writeFileSync(path.join(game, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.9.99f1\nm_EditorVersionWithRevision: 6000.9.99f1 (abc123def456)\n");
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    expect(omg("plugin", "add", path.join(root, "plugins/unity"), "--yes").stdout).toContain("Installed unity 0.1.3: 5 entries");
    const inGame = (...args: string[]) => run({ home, cwd: game }, args);
    expect(inGame("unity", "status").stdout).toContain("The project needs Unity 6000.9.99f1, which isn't here. Install it with Unity Hub: unityhub://6000.9.99f1/abc123def456");
    const check = inGame("unity", "check");
    expect(check.code).not.toBe(0);
    expect(check.stderr).toContain("This project needs Unity 6000.9.99f1");
    expect(omg("plugin", "remove", "unity", "--yes").code).toBe(0);
  });

  test("the TapTap Maker plugin runs Maker's CLI from its own folder: sign in, connect, preview, Maker's tools through MCP, never a token", async () => {
    // Its own engine with a fake Maker CLI where prepare puts the real one; the fake keeps its state in `state`.
    const makerHome = path.join(home, "maker-home");
    const state = path.join(makerHome, "maker-state");
    mkdirSync(state, { recursive: true });
    const env = { FAKE_MAKER_STATE: state };
    const maker = (...args: string[]) => run({ home: makerHome, env }, args);
    const game = path.join(makerHome, "lantern");
    const inGame = (...args: string[]) => run({ home: makerHome, cwd: game, env }, args);
    const tokenless = (result: { stdout: string; stderr: string }) => expect(`${result.stdout}${result.stderr}`).not.toContain("SECRET-TOKEN");
    try {
      expect(maker("plugin", "add", path.join(root, "plugins/taptap-maker"), "--yes").stdout).toContain("Installed taptap-maker 0.2.1: 13 entries");
      const { templates } = JSON.parse(maker("templates", "--json").stdout).result.data;
      expect(templates).toContainEqual(expect.objectContaining({ name: "taptap-maker/game", plugin: "taptap-maker", title: { en: "TapTap Maker Game", "zh-CN": "TapTap Maker 游戏" } }));
      // Leave Maker's game files and AGENTS.md to its own checkout.
      expect(JSON.parse(maker("new", "lantern", "--template", "taptap-maker/game", "--json").stdout).result.data.files).toEqual([".gitignore", "ohmygame.json"]);
      expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).plugins).toEqual(["taptap-maker"]);
      expect(inGame("taptap-maker", "status").stdout).toContain("Maker's tools aren't prepared yet");
      expect(inGame("taptap-maker", "tools").stderr).toContain("omg taptap-maker prepare");

      const data = path.join(makerHome, "plugin-data/taptap-maker");
      const cli = path.join(data, "tools/node_modules/@taptap/maker-mcp");
      mkdirSync(path.join(cli, "bin"), { recursive: true });
      writeFileSync(path.join(cli, "package.json"), JSON.stringify({ name: "@taptap/maker-mcp", version: "1.0.1", type: "module" }));
      copyFileSync(path.join(root, "test/fixtures/fake-maker.mjs"), path.join(cli, "bin/taptap-maker"));
      const python = path.join(data, "python", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
      mkdirSync(path.dirname(python), { recursive: true });
      writeFileSync(python, "", { mode: 0o755 });

      expect(inGame("taptap-maker", "status").stdout).toContain("Not signed in to Maker");
      const signedIn = maker("taptap-maker", "sign-in");
      expect(signedIn.stdout).toContain("Signed in to Maker.");
      tokenless(signedIn);
      expect(maker("taptap-maker", "projects").stdout).toBe("app-1  Lantern");
      expect(inGame("taptap-maker", "status").stdout).toContain("isn't connected to a Maker project yet");
      expect(inGame("taptap-maker", "connect", "app-9").stderr).toContain("Your Maker account has no project app-9");

      const ignore = path.join(game, ".gitignore");
      const original = readFileSync(ignore, "utf8");
      writeFileSync(ignore, "# local rules\n");
      expect(inGame("taptap-maker", "create", "Lantern", "--yes").stderr).toContain("own .gitignore");
      expect(readFileSync(ignore, "utf8")).toBe("# local rules\n");
      expect(existsSync(path.join(state, "init"))).toBe(false);
      if (process.platform !== "win32") {
        const target = path.join(makerHome, "user-ignore");
        writeFileSync(target, original);
        rmSync(ignore);
        symlinkSync(target, ignore);
        expect(inGame("taptap-maker", "connect", "app-1").stderr).toContain("own .gitignore");
        expect(readFileSync(target, "utf8")).toBe(original);
        rmSync(ignore);
      }
      writeFileSync(ignore, original);
      expect(inGame("taptap-maker", "connect", "app-1").stdout).toBe('Maker is ready. This project is the Maker project "Lantern" (app-1).');
      expect(readFileSync(path.join(state, "init-args"), "utf8")).toContain("--no-open");
      expect(readFileSync(ignore, "utf8")).toBe("# Maker\n");
      const exclude = path.join(game, ".git/info/exclude");
      expect(readFileSync(exclude, "utf8")).toContain(".env\n.env.*\n!.env.example");
      expect(readFileSync(exclude, "utf8")).toContain("# OhMyGame's own files, kept out of Maker builds\n/ohmygame.json\n/.ohmygame/\n/.taptap/\n");
      // Local rules end with `!.env.example`, which precedes the app block so subsequent checks stay idempotent (CRLF included).
      writeFileSync(exclude, readFileSync(exclude, "utf8").replace(/\n/g, "\r\n"));
      const beforeCheck = readFileSync(exclude, "utf8");
      inGame("taptap-maker", "preview", "status");
      expect(readFileSync(exclude, "utf8")).toBe(beforeCheck);
      // An earlier version also excluded the canvas's old folder, where a game's own canvas/ now goes.
      // It wrote its block again after a person's rule; every block loses the line.
      const block = "# OhMyGame's own files, kept out of Maker builds\n/ohmygame.json\n/.ohmygame/\n/.taptap/\n";
      writeFileSync(exclude, `${block}/canvas/\n!scripts/main.lua\n${block}/canvas/\n`);
      inGame("taptap-maker", "preview", "status");
      expect(readFileSync(exclude, "utf8")).toBe(`${block}!scripts/main.lua\n${block}`);
      expect(existsSync(path.join(game, "scripts/main.lua"))).toBe(true);
      expect(inGame("preview").stdout).toContain("a TapTap Maker game, which runs in Maker Runtime's window: omg taptap-maker preview start");

      expect(inGame("taptap-maker", "preview", "start").stdout).toBe("The game is running in Maker Runtime's window.");
      expect(inGame("taptap-maker", "preview", "logs").stdout).toContain("[Lua] main.lua loaded\n[Lua] tick");
      expect(inGame("taptap-maker", "preview", "stop").stdout).toBe("The preview isn't running.");

      // Maker's tools come from its MCP server, one for the project, kept between calls.
      const listed = JSON.parse(inGame("taptap-maker", "tools", "--json").stdout).result.data.tools;
      expect(listed.map((tool: { name: string; public: boolean; allowed: boolean }) => [tool.name, tool.public, tool.allowed])).toEqual([
        ["generate_image", false, true],
        ["maker_status_lite", false, true],
        ["maker_build_current_directory", true, true],
        ["secret_unknown_tool", false, false],
      ]);
      expect(inGame("taptap-maker", "tool", "generate_image", "--arguments", '{"prompt":"a lamp"}').stdout).toBe(`Saved assets/lamp.png for "a lamp" in ${game}`);
      expect(inGame("taptap-maker", "tool", "maker_status_lite").stderr).toContain("Maker's maker_status_lite failed: Nothing to do");
      expect(inGame("taptap-maker", "tool", "maker_build_current_directory").stderr).toContain("run it with omg taptap-maker publish maker_build_current_directory");
      expect(inGame("taptap-maker", "tool", "secret_unknown_tool").stderr).toContain("not in the audited allowlist");
      expect(inGame("taptap-maker", "publish", "maker_build_current_directory", "--yes").stdout).toBe("Build 7 is ready: https://maker.taptap.cn/app/app-1/build/7");
      // Maker's MCP resources (such as maker://ads-integration-guide) reuse the same MCP server process.
      const guides = JSON.parse(inGame("taptap-maker", "resources", "--json").stdout).result.data.resources;
      expect(guides).toEqual([expect.objectContaining({ uri: "maker://ads-integration-guide", name: "Ads Integration Guide" })]);
      expect(inGame("taptap-maker", "resource", "maker://ads-integration-guide").stdout).toBe("# Ads Integration Guide\nCall get_ad_config first.");
      expect(readFileSync(path.join(state, "servers"), "utf8").trim().split("\n")).toEqual([realpathSync(game)]);

      // When Maker adds a follow-up commit after a remote build, publish surfaces the pending sync and `sync` pulls it cleanly.
      writeFileSync(path.join(state, "needs-pull"), "");
      const pendingBuild = JSON.parse(inGame("taptap-maker", "publish", "maker_build_current_directory", "--yes", "--json").stdout).result;
      expect(pendingBuild.text).toContain("Build 7 is ready: https://maker.taptap.cn/app/app-1/build/7");
      expect(pendingBuild.text).toContain("omg taptap-maker sync");
      expect(pendingBuild.data.syncPending).toMatchObject({ status: "needs_pull", behindCount: 1 });
      expect(inGame("taptap-maker", "sync").stdout).toBe("Synced with TapTap Maker (pulled 1 remote commit).");
      expect(inGame("taptap-maker", "sync").stdout).toBe("Already up to date with TapTap Maker.");
      writeFileSync(path.join(state, "sync-merged"), "");
      expect(inGame("taptap-maker", "sync").stdout).toBe("Synced with TapTap Maker (pulled 2 remote commits).");
      writeFileSync(path.join(state, "sync-ahead"), "");
      expect(inGame("taptap-maker", "sync").stdout).toContain("ahead of TapTap Maker");
      writeFileSync(path.join(state, "sync-unavailable"), "");
      expect(inGame("taptap-maker", "sync").stdout).toContain("Could not reach TapTap Maker remote");
      writeFileSync(path.join(state, "sync-conflict"), "");
      const conflictSync = inGame("taptap-maker", "sync");
      expect(conflictSync.stdout).toContain("scripts/main.lua");
      tokenless(conflictSync);
      rmSync(path.join(state, "sync-conflict"));
      writeFileSync(path.join(state, "sync-bad"), "");
      expect(inGame("taptap-maker", "sync")).toMatchObject({ code: 1, stderr: expect.stringContaining("unexpected response") });
      rmSync(path.join(state, "sync-bad"));

      // What Maker prints when it fails isn't shown: it can hold a token.
      writeFileSync(path.join(state, "broken"), "");
      const broken = inGame("taptap-maker", "status");
      expect(broken.stderr).toContain("Maker's `apps --json` failed (exit 2)");
      tokenless(broken);
      rmSync(path.join(state, "broken"));

      // A failed checkout restores the default. Even a stop before restoration must resume the same game.
      expect(maker("new", "moth", "--kind", "general").code).toBe(0);
      const moth = path.join(makerHome, "moth");
      const create = () => run({ home: makerHome, cwd: moth, env }, ["taptap-maker", "create", "Moth", "--yes"]);
      writeFileSync(path.join(state, "fail-init"), "");
      const failed = create();
      tokenless(failed);
      expect(failed.stderr).toContain("init --create");
      const mothIgnore = path.join(moth, ".gitignore");
      expect(readFileSync(mothIgnore, "utf8")).toBe(original);
      rmSync(mothIgnore);
      expect(run({ home: makerHome, cwd: moth, env }, ["taptap-maker", "status"]).stdout).toContain("stopped partway");
      expect(existsSync(mothIgnore)).toBe(false);
      // Simulate a stopped process before restoration, then verify failed retry restores the starter and successful retry preserves Maker's file.
      const records = path.join(data, "initializations");
      const journal = readdirSync(records).map((file) => path.join(records, file)).find((file) => JSON.parse(readFileSync(file, "utf8")).projectId === "app-2")!;
      const pending = JSON.parse(readFileSync(journal, "utf8"));
      writeFileSync(journal, JSON.stringify({ ...pending, restoreIgnore: true }));
      expect(create().stderr).toContain("init --app-id");
      expect(readFileSync(mothIgnore, "utf8")).toBe(original);
      rmSync(path.join(state, "fail-init"));
      expect(create().stdout).toContain("Maker is ready");
      expect(readFileSync(path.join(state, "init"), "utf8")).toBe("app-1\ncreate\napp-2\napp-2\n");
      expect(readFileSync(mothIgnore, "utf8")).toBe("# Maker\n");
      expect(readdirSync(moth).some((file) => file.startsWith(".omg-ignore-"))).toBe(false);

      // Before `.git` exists, an interrupted checkout lets the user switch to another existing Maker project instead of getting stuck.
      expect(maker("new", "ember", "--kind", "general").code).toBe(0);
      const ember = path.join(makerHome, "ember");
      writeFileSync(path.join(state, "fail-init"), "");
      expect(run({ home: makerHome, cwd: ember, env }, ["taptap-maker", "create", "Ember", "--yes"]).stderr).toContain("init --create");
      rmSync(path.join(state, "fail-init"));
      expect(run({ home: makerHome, cwd: ember, env }, ["taptap-maker", "connect", "app-1"]).stdout).toContain('Maker project "Lantern" (app-1)');

      // A folder that is a Git repository already isn't Maker's to take over.
      const other = path.join(makerHome, "other");
      expect(maker("new", "other", "--kind", "general").code).toBe(0);
      mkdirSync(path.join(other, ".git"));
      expect(run({ home: makerHome, cwd: other, env }, ["taptap-maker", "create", "Moth", "--yes"]).stderr).toContain("already a Git repository");
    } finally {
      maker("stop", "--no-start");
    }
  }, 60_000);

  test("the TapTap Maker plugin unpacks only the Maker CLI it checks for", async () => {
    // Plain JavaScript, as plugins are: imported by its path.
    const entries = path.join(root, "plugins/taptap-maker/entries.mjs");
    const { unpack, MAKER_PACKAGE, MAKER_MIN_VERSION } = (await import(entries)) as {
      unpack(tgz: Buffer, integrity: string, folder: string): Promise<void>;
      MAKER_PACKAGE: string;
      MAKER_MIN_VERSION: string;
    };
    expect(MAKER_PACKAGE).toBe("@taptap/maker-mcp");
    expect(MAKER_MIN_VERSION).toBe("1.0.1");
    const work = mkdtempSync(path.join(os.tmpdir(), "omg-maker-pack-"));
    try {
      mkdirSync(path.join(work, "package/bin"), { recursive: true });
      writeFileSync(path.join(work, "package/package.json"), JSON.stringify({ name: "@taptap/maker-mcp", version: "1.0.1" }));
      writeFileSync(path.join(work, "package/bin/taptap-maker"), "// the CLI");
      execFileSync(TAR, ["-czf", path.join(work, "maker.tgz"), "-C", work, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
      const tgz = readFileSync(path.join(work, "maker.tgz"));
      const integrity = `sha512-${(await import("node:crypto")).createHash("sha512").update(tgz).digest("base64")}`;
      await unpack(tgz, integrity, path.join(work, "out"));
      expect(readFileSync(path.join(work, "out/bin/taptap-maker"), "utf8")).toBe("// the CLI");
      await expect(unpack(tgz, "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", path.join(work, "other"))).rejects.toThrow("its hash differs");
      expect(existsSync(path.join(work, "other"))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("the TapTap Developer plugin drives @taptap/cli end to end through the Rust CLI: login, connect, precheck, gated submit-review, review-status", () => {
    const tapHome = path.join(home, "taptap-home");
    const state = path.join(tapHome, "taptap-state");
    mkdirSync(state, { recursive: true });
    const fakeCli = path.join(tapHome, "bin/fake-taptap.js");
    mkdirSync(path.dirname(fakeCli), { recursive: true });
    writeFileSync(path.join(path.dirname(fakeCli), "package.json"), JSON.stringify({ type: "module" }));
    copyFileSync(path.join(root, "test/fixtures/fake-taptap.mjs"), fakeCli);
    chmodSync(fakeCli, 0o755);
    const pluginCopy = path.join(tapHome, "taptap-plugin");
    cpSync(path.join(root, "plugins/taptap"), pluginCopy, { recursive: true });
    const manifest = JSON.parse(readFileSync(path.join(pluginCopy, "omg-plugin.json"), "utf8"));
    manifest.programs["taptap-cli"].find = [fakeCli];
    writeFileSync(path.join(pluginCopy, "omg-plugin.json"), JSON.stringify(manifest));

    const env = { FAKE_TAPTAP_STATE: state };
    const tap = (...args: string[]) => run({ home: tapHome, env }, args);
    const game = path.join(tapHome, "starlight");
    const inGame = (...args: string[]) => run({ home: tapHome, cwd: game, env }, args);
    try {
      expect(tap("plugin", "add", pluginCopy, "--yes").stdout).toContain("Installed taptap 0.1.0: 13 entries");
      expect(tap("new", "starlight", "--kind", "general").code).toBe(0);
      expect(inGame("taptap", "status").stdout).toContain("TapTap CLI: v2026.12.26 (contract 3");

      const login = tap("taptap", "login");
      expect(login.stdout).toContain("https://developer.taptap.cn/oauth/device?user_code=ABCD-1234");
      expect(`${login.stdout}${login.stderr}`).not.toContain("SECRET-DEVICE-CODE-9999");
      expect(tap("taptap", "login-finish").stdout).toContain("Signed in to TapTap Developer Center as DemoDev");

      expect(inGame("taptap", "connect", "--dev-id", "42", "--app-id", "10086").stdout).toContain('Linked this project to TapTap app "Lantern Odyssey" (10086)');
      const prechecked = JSON.parse(inGame("taptap", "precheck", "--schedule", "immediate", "--json").stdout).result.data;
      expect(prechecked).toMatchObject({ devId: "42", appId: "10086", versionId: "1.0.0", preauditStatus: "passed" });

      const submitArgs = [
        "taptap",
        "submit-review",
        "--plan",
        prechecked.planId,
        "--dev-id",
        "42",
        "--app-id",
        "10086",
        "--app-name",
        prechecked.appName,
        "--version-id",
        prechecked.versionId,
        "--revision",
        prechecked.revision,
        "--schedule",
        "immediate",
      ];
      // Public confirmation gate prompts without --yes and shows target details.
      const gated = inGame(...submitArgs);
      expect(gated.code).not.toBe(0);
      expect(`${gated.stdout}${gated.stderr}`).toContain("Lantern Odyssey");
      expect(inGame(...submitArgs, "--yes").stdout).toContain('Submitted "Lantern Odyssey" (app 10086, version 1.0.0) for TapTap store review');
      expect(inGame("taptap", "review-status").stdout).toContain("1.0.0: In review");
    } finally {
      tap("stop", "--no-start");
    }
  }, 60_000);

  test("the Unreal plugin finds the project by its .uproject and says what it needs: omg unreal status, mcp", () => {
    // A version no computer has, so the answers don't depend on what is installed here.
    const game = path.join(home, "tanks-unreal");
    mkdirSync(game);
    writeFileSync(path.join(game, "Tanks.uproject"), JSON.stringify({ EngineAssociation: "5.99", Modules: [{ Name: "Tanks" }] }));
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    expect(omg("plugin", "add", path.join(root, "plugins/unreal"), "--yes").stdout).toContain("Installed unreal 0.1.3: 5 entries");
    const inGame = (...args: string[]) => run({ home, cwd: game }, args);
    expect(inGame("unreal", "status").stdout).toContain("The project needs Unreal Engine 5.99, which isn't here. Install it with the Epic Games Launcher. It has C++: omg unreal build compiles it.");
    expect(inGame("unreal", "build").stderr).toContain("This project needs Unreal Engine 5.99");
    // Port 1: nothing listens there.
    expect(omg("unreal", "mcp", "--port", "1").stdout).toContain("Nothing answers at http://127.0.0.1:1/mcp. In the Unreal Editor (5.8 or later)");
    expect(omg("plugin", "remove", "unreal", "--yes").code).toBe(0);
  });

  test("the Aseprite plugin exports a sprite by its positional file", () => {
    // Its own engine, whose PATH has a fake aseprite first.
    const asepriteHome = path.join(home, "aseprite-home");
    const bin = path.join(asepriteHome, "bin");
    mkdirSync(bin, { recursive: true });
    writeProgram(path.join(bin, "aseprite"), path.join(root, "test/fixtures/fake-aseprite.ts"));
    const there = (cwd: string, ...args: string[]) => run({ home: asepriteHome, cwd, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, args);
    try {
      expect(there(asepriteHome, "plugin", "add", path.join(root, "plugins/aseprite"), "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed aseprite 0.1.3: 4 entries") });
      expect(there(asepriteHome, "new", "sprites").code).toBe(0);
      const game = path.join(asepriteHome, "sprites");
      writeFileSync(path.join(game, "hero.aseprite"), "ASE");
      expect(there(game, "aseprite", "export", "hero.aseprite", "--grid")).toMatchObject({ code: 0, stdout: expect.stringContaining("Exported hero.aseprite: assets/hero.png (64×16, 4 frames of 16×16) and assets/hero.json.") });
      expect(JSON.parse(readFileSync(path.join(game, "assets/hero.json"), "utf8")).meta.frameTags.map((tag: { name: string }) => tag.name)).toEqual(["idle", "run"]);
    } finally {
      run({ home: asepriteHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg project reveal shows a project file in the file manager, opens the folder for ., and nothing outside the project", () => {
    // Its own engine, whose PATH has a fake open (macOS), explorer (Windows) and xdg-open (elsewhere) that write down what they were given.
    const revealHome = path.join(home, "reveal-home");
    const bin = path.join(revealHome, "bin");
    mkdirSync(bin, { recursive: true });
    const told = path.join(revealHome, "told.txt");
    for (const name of ["open", "xdg-open", "explorer"]) writeProgram(path.join(bin, name), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(told)}, process.argv.slice(2).join(" ") + "\\n");`);
    const there = (cwd: string, ...args: string[]) => run({ home: revealHome, cwd, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, args);
    try {
      expect(there(revealHome, "new", "shown").code).toBe(0);
      const game = path.join(revealHome, "shown");
      expect(there(game, "project", "reveal", "game.js")).toMatchObject({ code: 0, stdout: "Showed game.js." });
      for (let wait = 0; !existsSync(told) && wait < 50; wait++) pause(100);
      expect(readFileSync(told, "utf8").trim()).toBe(process.platform === "darwin" ? `-R ${path.join(game, "game.js")}` : process.platform === "win32" ? `/select,${path.join(game, "game.js")}` : game);
      rmSync(told);
      expect(there(game, "project", "reveal", ".")).toMatchObject({ code: 0, stdout: "Opened the project's folder." });
      for (let wait = 0; !existsSync(told) && wait < 50; wait++) pause(100);
      expect(readFileSync(told, "utf8").trim()).toBe(game);
      expect(there(game, "project", "reveal", "../told.txt")).toMatchObject({ code: 2, stderr: expect.stringContaining("../told.txt isn't in the project.") });
      expect(there(game, "project", "reveal", "missing.png")).toMatchObject({ code: 1, stderr: expect.stringContaining("There is no missing.png in the project.") });
    } finally {
      run({ home: revealHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg open honors caller OMG_NO_BROWSER=1 and --no-browser even against a warm engine started without OMG_NO_BROWSER", () => {
    const openHome = path.join(home, "open-home");
    const bin = path.join(openHome, "bin");
    mkdirSync(bin, { recursive: true });
    const told = path.join(openHome, "opened.txt");
    for (const name of ["open", "xdg-open"]) writeProgram(path.join(bin, name), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(told)}, process.argv.slice(2).join(" ") + "\\n");`);
    const warmEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, OMG_NO_BROWSER: "" };
    try {
      // Start the engine without OMG_NO_BROWSER=1 first.
      expect(run({ home: openHome, env: warmEnv }, ["status"]).code).toBe(0);
      // Caller-side OMG_NO_BROWSER=1 forwards x-omg-no-browser so the already-running engine does not launch the browser.
      const envSuppressed = run({ home: openHome, env: { ...warmEnv, OMG_NO_BROWSER: "1" } }, ["open", "--json"]);
      expect(envSuppressed.code).toBe(0);
      expect(JSON.parse(envSuppressed.stdout).result.data).toMatchObject({ opened: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
      // Explicit --no-browser also suppresses launching the browser.
      const flagSuppressed = run({ home: openHome, env: warmEnv }, ["open", "--no-browser", "--json"]);
      expect(flagSuppressed.code).toBe(0);
      expect(JSON.parse(flagSuppressed.stdout).result.data).toMatchObject({ opened: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
      expect(existsSync(told)).toBe(false);
      if (process.platform !== "win32") {
        const opened = run({ home: openHome, env: warmEnv }, ["open", "--json"]);
        expect(opened.code).toBe(0);
        const data = JSON.parse(opened.stdout).result.data as { opened: boolean; url: string };
        expect(data.opened).toBe(true);
        for (let wait = 0; !existsSync(told) && wait < 50; wait++) pause(100);
        expect(readFileSync(told, "utf8").trim()).toBe(data.url);
      }
    } finally {
      run({ home: openHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg open --app launches a standalone Chromium app window and falls back to the default browser when absent", () => {
    const appHome = path.join(home, "open-app-home");
    const bin = path.join(appHome, "bin");
    mkdirSync(bin, { recursive: true });
    const appArgs = path.join(appHome, "app-args.json");
    const fallbackTold = path.join(appHome, "fallback.txt");
    const fakeBrowser = writeProgram(
      path.join(bin, "fake-chromium"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(appArgs)}, JSON.stringify(process.argv.slice(2)));`,
    );
    for (const name of ["open", "xdg-open"]) writeProgram(path.join(bin, name), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(fallbackTold)}, process.argv.slice(2).join(" ") + "\\n");`);
    const warmEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, OMG_NO_BROWSER: "", OMG_BROWSER: fakeBrowser };
    try {
      expect(run({ home: appHome, env: warmEnv }, ["status"]).code).toBe(0);
      // Suppression via OMG_NO_BROWSER=1 and --no-browser prints bare URL without launching or fallback warning.
      const suppressed = run({ home: appHome, env: { ...warmEnv, OMG_NO_BROWSER: "1" } }, ["open", "--app", "--json"]);
      expect(suppressed.code).toBe(0);
      const suppressedResult = JSON.parse(suppressed.stdout).result as { text: string; data: { opened: boolean; app: boolean; url: string } };
      expect(suppressedResult.data).toMatchObject({ opened: false, app: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
      expect(suppressedResult.text).toBe(suppressedResult.data.url);
      const flagSuppressed = run({ home: appHome, env: warmEnv }, ["open", "--app", "--no-browser", "--json"]);
      expect(flagSuppressed.code).toBe(0);
      const flagSuppressedResult = JSON.parse(flagSuppressed.stdout).result as { text: string; data: { opened: boolean; app: boolean; url: string } };
      expect(flagSuppressedResult.data).toMatchObject({ opened: false, app: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
      expect(flagSuppressedResult.text).toBe(flagSuppressedResult.data.url);
      expect(existsSync(appArgs)).toBe(false);

      // Launches the configured GUI Chromium browser with exact --app=<url> and does not expose the one-time code in text.
      const launched = run({ home: appHome, env: warmEnv }, ["open", "--app", "--json"]);
      expect(launched.code).toBe(0);
      const launchedResult = JSON.parse(launched.stdout).result as { text: string; data: { opened: boolean; app: boolean; url: string } };
      expect(launchedResult.data).toMatchObject({ opened: true, app: true, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
      expect(launchedResult.text).toMatch(/^Opened http:\/\/127\.0\.0\.1:\d+ in an app window\.$/);
      expect(launchedResult.text).not.toContain("#");
      for (let wait = 0; !existsSync(appArgs) && wait < 50; wait++) pause(100);
      expect(JSON.parse(readFileSync(appArgs, "utf8"))).toEqual([`--app=${launchedResult.data.url}`]);
      expect(existsSync(fallbackTold)).toBe(false);
    } finally {
      run({ home: appHome }, ["stop", "--no-start"]);
    }

    // When no Chromium browser is available, --app falls back to the default browser.
    if (process.platform !== "win32") {
      const fallbackHome = path.join(home, "open-app-fallback-home");
      mkdirSync(fallbackHome, { recursive: true });
      const fallbackEnv = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, OMG_NO_BROWSER: "", OMG_BROWSER: path.join(bin, "missing-chromium") };
      try {
        expect(run({ home: fallbackHome, env: fallbackEnv }, ["status"]).code).toBe(0);
        const fallback = run({ home: fallbackHome, env: fallbackEnv }, ["open", "--app", "--json"]);
        expect(fallback.code).toBe(0);
        const result = JSON.parse(fallback.stdout).result as { text: string; data: { opened: boolean; app: boolean; url: string } };
        expect(result.data).toMatchObject({ opened: true, app: false, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/login#/) });
        expect(result.text).toMatch(/^No Chromium-based browser found for --app; opened http:\/\/127\.0\.0\.1:\d+ in the browser\.$/);
        expect(result.text).not.toContain("#");
        for (let wait = 0; !existsSync(fallbackTold) && wait < 50; wait++) pause(100);
        expect(readFileSync(fallbackTold, "utf8").trim()).toBe(result.data.url);
      } finally {
        run({ home: fallbackHome }, ["stop", "--no-start"]);
      }
    }
  }, 60_000);

  test("omg file makes, renames, deletes and brings back files inside the project only, and opens them in an editor", () => {
    // Its own engine, whose PATH has fake open, xdg-open, explorer, code and zed that write down what they were given.
    const filesHome = path.join(home, "files-home");
    const bin = path.join(filesHome, "bin");
    mkdirSync(bin, { recursive: true });
    const told = path.join(filesHome, "told.txt");
    for (const name of ["open", "xdg-open", "explorer", "code", "zed"]) writeProgram(path.join(bin, name), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(told)}, [${JSON.stringify(name)}, ...process.argv.slice(2)].join(" ") + "\\n");`);
    const there = (cwd: string, ...args: string[]) => run({ home: filesHome, cwd, env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, args);
    try {
      expect(there(filesHome, "new", "edits").code).toBe(0);
      const game = path.join(filesHome, "edits");
      expect(there(game, "file", "new", "src/enemy.js")).toMatchObject({ code: 0, stdout: "Made src/enemy.js." });
      expect(readFileSync(path.join(game, "src/enemy.js"), "utf8")).toBe("");
      expect(there(game, "file", "new", "levels", "--folder")).toMatchObject({ code: 0, stdout: "Made levels/." });
      expect(JSON.parse(there(game, "project", "files", "--json").stdout).result.data.folders).toEqual(expect.arrayContaining(["levels", "src"]));
      expect(there(game, "file", "new", "game.js")).toMatchObject({ code: 1, stderr: expect.stringContaining("game.js is already there") });
      // Names Windows can't hold, anywhere on the way, are refused on every computer: projects go to Windows too.
      expect(there(filesHome, "new", "NUL")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps NUL for a device") });
      expect(there(filesHome, "new", "aux/my-game")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps aux for a device") });
      expect(there(game, "file", "new", "src/aux.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps aux for a device") });
      expect(there(game, "file", "new", "NUL/x.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps NUL for a device") });
      expect(there(game, "file", "new", "trail./x.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("doesn't end in a dot or a space") });
      expect(there(game, "file", "new", "sub /x.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("doesn't end in a dot or a space") });
      expect(there(game, "file", "new", "q?.txt")).toMatchObject({ code: 2, stderr: expect.stringContaining("without < > :") });
      expect(there(game, "file", "write", "aux.ts", "--content", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps aux for a device") });
      expect(there(game, "file", "write", "CON/x.ts", "--content", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("Windows keeps CON for a device") });
      expect(there(game, "file", "write", "notes.txt ", "--content", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("doesn't end in a dot or a space") });
      expect(there(game, "file", "write", "col:on.md", "--content", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("without < > :") });
      expect(existsSync(path.join(game, "notes.txt"))).toBe(false);
      // Nothing outside the project, through .. or a symlink, nor in what OhMyGame and Git keep.
      expect(there(game, "file", "new", "../out.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("../out.js isn't in the project.") });
      mkdirSync(path.join(filesHome, "outside"));
      symlinkSync(path.join(filesHome, "outside"), path.join(game, "away"), "junction");
      expect(there(game, "file", "new", "away/x.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("away/x.js isn't in the project.") });
      expect(existsSync(path.join(filesHome, "outside/x.js"))).toBe(false);
      expect(there(game, "file", "new", ".ohmygame/x.js")).toMatchObject({ code: 2, stderr: expect.stringContaining(".ohmygame is kept by OhMyGame and Git") });
      // A copy of another file, as a trimmed video is saved: beside its original, among the generated media too, with a free name.
      writeFileSync(path.join(filesHome, "clip.webm"), "webm");
      expect(there(game, "file", "new", "videos/intro (trimmed).webm", "--from", path.join(filesHome, "clip.webm"))).toMatchObject({ code: 0, stdout: "Copied to videos/intro (trimmed).webm." });
      expect(there(game, "file", "new", "videos/intro (trimmed).webm", "--from", path.join(filesHome, "clip.webm"), "--free")).toMatchObject({ code: 0, stdout: "Copied to videos/intro (trimmed) 2.webm." });
      expect(readFileSync(path.join(game, "videos/intro (trimmed) 2.webm"), "utf8")).toBe("webm");
      // .ohmygame/ may already exist (e.g. checkpoints) before .ohmygame/media/ is created.
      mkdirSync(path.join(game, ".ohmygame"), { recursive: true });
      expect(there(game, "file", "new", ".ohmygame/media/codex/clip.webm", "--from", path.join(filesHome, "clip.webm"))).toMatchObject({ code: 0, stdout: "Copied to .ohmygame/media/codex/clip.webm." });
      expect(there(game, "file", "new", ".ohmygame/media/imported/clip.webm", "--from", path.join(filesHome, "clip.webm"), "--free")).toMatchObject({ code: 0, stdout: "Copied to .ohmygame/media/imported/clip.webm." });
      const listedAssets = JSON.parse(there(game, "project", "assets", "--json").stdout) as { result: { data: { assets: { path: string; origin?: string }[] } } };
      expect(listedAssets.result.data.assets).toContainEqual(expect.objectContaining({ path: ".ohmygame/media/imported/clip.webm", origin: "uploaded" }));
      // Generated media is renamed and deleted as the game's files are.
      expect(there(game, "file", "rename", ".ohmygame/media/codex/clip.webm", "intro.webm")).toMatchObject({ code: 0, stdout: "Renamed .ohmygame/media/codex/clip.webm to .ohmygame/media/codex/intro.webm." });
      // Not what OhMyGame keeps, through a link among them.
      symlinkSync(path.join(game, ".ohmygame"), path.join(game, ".ohmygame/media/codex/up"), "junction");
      expect(there(game, "file", "delete", ".ohmygame/media/codex/up/media")).toMatchObject({ code: 2, stderr: expect.stringContaining(".ohmygame is kept by OhMyGame and Git") });
      expect(there(game, "file", "new", ".ohmygame/clip.webm", "--from", path.join(filesHome, "clip.webm"))).toMatchObject({ code: 2, stderr: expect.stringContaining(".ohmygame is kept by OhMyGame and Git") });
      expect(there(game, "file", "new", "x.webm", "--from", path.join(filesHome, "none.webm"))).toMatchObject({ code: 2, stderr: expect.stringContaining("There is no file") });
      expect(existsSync(path.join(filesHome, "clip.webm"))).toBe(true);
      expect(there(game, "file", "delete", "ohmygame.json")).toMatchObject({ code: 2, stderr: expect.stringContaining("ohmygame.json makes the folder a project") });
      expect(there(game, "file", "rename", "src/enemy.js", "../boss.js")).toMatchObject({ code: 2, stderr: expect.stringContaining("give one without slashes") });
      expect(there(game, "file", "rename", "src/enemy.js", "boss.js")).toMatchObject({ code: 0, stdout: "Renamed src/enemy.js to src/boss.js." });
      expect(there(game, "file", "rename", "src/boss.js", "game.js")).toMatchObject({ code: 0, stdout: "Renamed src/boss.js to src/game.js." });
      expect(there(game, "file", "rename", "src/game.js", "boss.js").code).toBe(0);
      // Deleting goes into recently deleted, from where it comes back; not over something made there since.
      const deleted = there(game, "file", "delete", "src");
      expect(deleted).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Deleted src; `omg file restore (d[0-9a-z]+)` brings it back for 7 days\.$/) });
      const id = /restore (d[0-9a-z]+)/.exec(deleted.stdout)![1]!;
      expect(existsSync(path.join(game, "src"))).toBe(false);
      expect(there(game, "file", "restore").stdout).toMatch(new RegExp(`^${id}  src/  `));
      mkdirSync(path.join(game, "src"));
      expect(there(game, "file", "restore", id)).toMatchObject({ code: 1, stderr: expect.stringContaining("src is there again") });
      rmSync(path.join(game, "src"), { recursive: true });
      expect(there(game, "file", "restore", id)).toMatchObject({ code: 0, stdout: "Brought back src." });
      expect(existsSync(path.join(game, "src/boss.js"))).toBe(true);
      expect(there(game, "file", "restore").stdout).toBe("Nothing was deleted in the last 7 days.");
      // Editors: found by Launch Services on macOS, on the PATH elsewhere.
      expect(there(game, "file", "open")).toMatchObject({ code: 0, stdout: "Editors found: VS Code (--with code), Zed (--with zed)." });
      rmSync(told, { force: true });
      expect(there(game, "file", "open", "src/boss.js", "--with", "code")).toMatchObject({ code: 0, stdout: "Opened src/boss.js in VS Code." });
      const opened = path.join(game, "src/boss.js");
      const last = () => (existsSync(told) ? readFileSync(told, "utf8").trim().split("\n").at(-1) : undefined);
      for (let wait = 0; !last()?.includes(opened) && wait < 50; wait++) pause(100);
      expect(last()).toBe(process.platform === "darwin" ? `open -a Visual Studio Code ${opened}` : `code ${opened}`);
      expect(there(game, "file", "open", "away")).toMatchObject({ code: 2, stderr: expect.stringContaining("away leads outside the project.") });
      // Hidden folders are reported on `project files`, browsable lazily via `--dir`, and openable read-only (except `.ohmygame/chats`).
      mkdirSync(path.join(game, "dist"), { recursive: true });
      writeFileSync(path.join(game, "dist", "bundle.js"), "console.log(1);\n");
      mkdirSync(path.join(game, ".ohmygame", "chats"), { recursive: true });
      writeFileSync(path.join(game, ".ohmygame", "chats", "secret.jsonl"), "{}\n");
      writeFileSync(path.join(game, ".ohmygame", "state.json"), "{}\n");
      const listedFiles = JSON.parse(there(game, "project", "files", "--json").stdout).result.data as { hidden: { path: string; folder: boolean }[] };
      expect(listedFiles.hidden).toEqual(expect.arrayContaining([{ path: ".ohmygame", folder: true }, { path: "dist", folder: true }]));
      const distFiles = JSON.parse(there(game, "project", "files", "--dir", "dist", "--json").stdout).result.data as { dir: string; files: { path: string }[] };
      expect(distFiles.dir).toBe("dist");
      expect(distFiles.files.map((file) => file.path)).toEqual(["dist/bundle.js"]);
      const omgFiles = JSON.parse(there(game, "project", "files", "--dir", ".ohmygame", "--json").stdout).result.data as { folders: string[]; files: { path: string }[] };
      expect(omgFiles.files.map((file) => file.path)).toContain(".ohmygame/state.json");
      expect(omgFiles.folders).not.toContain(".ohmygame/chats");
      expect(there(game, "project", "files", "--dir", ".ohmygame/chats")).toMatchObject({ code: 2, stderr: expect.stringContaining(".ohmygame/chats") });
      expect(there(game, "file", "open", "ohmygame.json", "--with", "code")).toMatchObject({ code: 0, stdout: "Opened ohmygame.json in VS Code." });
      expect(there(game, "file", "open", ".ohmygame/state.json", "--with", "code")).toMatchObject({ code: 0, stdout: "Opened .ohmygame/state.json in VS Code." });
      expect(there(game, "file", "open", ".ohmygame/chats/secret.jsonl", "--with", "code")).toMatchObject({ code: 2, stderr: expect.stringContaining(".ohmygame/chats") });
    } finally {
      run({ home: filesHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg file changes and diff read a project's Git changes since its last commit, and only its own repository's", () => {
    const gitHome = path.join(home, "git-home");
    mkdirSync(gitHome);
    const there = (cwd: string, ...args: string[]) => run({ home: gitHome, cwd }, args);
    const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" });
    try {
      expect(there(gitHome, "new", "versioned").code).toBe(0);
      const game = path.join(gitHome, "versioned");
      expect(there(game, "file", "changes")).toMatchObject({ code: 0, stdout: "This project isn't a Git repository." });
      gitIn(game, "init", "-q");
      // Before a first commit, every file is new.
      const first = there(game, "file", "changes").stdout;
      expect(first).toMatch(/^No commit yet; all of it is new:\nA {2}\.gitignore/);
      expect(first).toContain("A  game.js  +");
      expect(first).not.toContain(".ohmygame");
      gitIn(game, "add", "-A");
      gitIn(game, "commit", "-qm", "start");
      expect(there(game, "file", "changes").stdout).toBe("Nothing changed since the last commit.");
      writeFileSync(path.join(game, "game.js"), `${readFileSync(path.join(game, "game.js"), "utf8")}// faster\n`);
      writeFileSync(path.join(game, "notes.txt"), "one\ntwo\n");
      rmSync(path.join(game, "index.html"));
      const listed = there(game, "file", "changes");
      expect(listed.stdout).toMatch(/^Since the last commit \([0-9a-f]{7}\):\nM {2}game\.js {2}\+1 -0\nD {2}index\.html {2}\+0 -\d+\nA {2}notes\.txt {2}\+2 -0 {2}\(new to Git\)$/);
      expect(there(game, "file", "diff", "game.js").stdout).toMatch(/^--- a\/game\.js\n\+\+\+ b\/game\.js\n@@ [\s\S]*\n\+\/\/ faster$/);
      expect(JSON.parse(there(game, "file", "diff", "notes.txt", "--json").stdout).result.data).toMatchObject({ change: "added", added: 2, removed: 0 });
      expect(there(game, "file", "diff", "../outside.txt")).toMatchObject({ code: 2, stderr: expect.stringContaining("../outside.txt isn't in the project.") });
      // A project inside another repository isn't one of its own: the parent's changes aren't shown.
      mkdirSync(path.join(game, "inner"));
      writeFileSync(path.join(game, "inner", "ohmygame.json"), "{}\n");
      expect(there(path.join(game, "inner"), "file", "changes").stdout).toBe("This project isn't a Git repository.");
      // Nothing was staged for the person.
      expect(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: game }).toString()).toBe("");
    } finally {
      run({ home: gitHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg mcp-server adds, lists, changes, tests, authorizes and removes MCP servers for agents, keeping their values as secrets", async () => {
    const mcpHome = path.join(home, "mcp-home");
    mkdirSync(mcpHome);
    const there = (...args: string[]) => run({ home: mcpHome, cwd: mcpHome }, args);
    const thereAsync = (...args: string[]) => runAsync({ home: mcpHome, cwd: mcpHome }, args);
    // Tiny HTTP MCP server with OAuth 2.1 metadata, PKCE token exchange, and JSON-RPC initialize + tools/list.
    let tokenIssued = false;
    let origin = "";
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin] }));
        return;
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` }));
        return;
      }
      if (url.pathname === "/register" && req.method === "POST") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ client_id: "fake-client" }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        tokenIssued = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "oauth-secret-99", token_type: "Bearer" }));
        return;
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        if (req.headers.authorization !== "Bearer oauth-secret-99") {
          res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
          res.end("unauthorized");
          return;
        }
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          const msg = JSON.parse(body) as { id?: number; method?: string };
          res.writeHead(200, { "content-type": "application/json" });
          if (msg.method === "initialize") {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }));
          } else if (msg.method === "tools/list") {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping" }, { name: "pong" }] } }));
          } else {
            res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: {} }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    origin = `http://127.0.0.1:${addr.port}`;
    try {
      expect(there("mcp-server", "list").stdout).toBe("No MCP connections yet. `omg mcp-server add <name> -- <command>` adds one.");
      expect(there("mcp-server", "add", "files", "--env", "FILES_TOKEN=secret-1", "--", "npx", "-y", "files-server", "--root", ".")).toMatchObject({ code: 0, stdout: "Added files  on  npx -y files-server --root .  (FILES_TOKEN set). Agents get it when they next start." });
      expect(there("mcp-server", "add", "docs", "--url", `${origin}/mcp`, "--header", "Authorization: Bearer secret-2")).toMatchObject({ code: 0 });
      expect(there("mcp-server", "list").stdout).toBe(`files  on  npx -y files-server --root .  (FILES_TOKEN set)\ndocs  on  ${origin}/mcp  (Authorization header set)`);
      // Values are secrets: not in the list, its JSON or the connections' file.
      const listed = there("mcp-server", "list", "--json").stdout;
      expect(listed).not.toMatch(/secret-1|secret-2/);
      expect(readFileSync(path.join(mcpHome, "mcp-servers.json"), "utf8")).not.toMatch(/secret-1|secret-2/);
      // Testing an unauthorized HTTP MCP server reports needs_auth; OAuth start + complete stores Bearer token and makes test pass.
      const unauth = JSON.parse((await thereAsync("mcp-server", "test", "docs", "--json")).stdout).result.data;
      expect(unauth).toMatchObject({ status: "needs_auth" });
      const authStart = JSON.parse((await thereAsync("mcp-server", "auth", "docs", "--json")).stdout).result.data as { authorizationUrl: string; redirectUri: string };
      const authUrl = new URL(authStart.authorizationUrl);
      const state = authUrl.searchParams.get("state");
      expect(state).toBeTruthy();
      const callbackUrl = `${authStart.redirectUri}?code=fake-code&state=${encodeURIComponent(state!)}`;
      const completed = await thereAsync("mcp-server", "auth-complete", "docs", callbackUrl);
      expect(completed).toMatchObject({ code: 0, stdout: expect.stringContaining("Authorized docs") });
      expect(completed.stdout).not.toContain("oauth-secret-99");
      expect(tokenIssued).toBe(true);
      expect(readFileSync(path.join(mcpHome, "mcp-servers.json"), "utf8")).not.toContain("oauth-secret-99");
      const connected = JSON.parse((await thereAsync("mcp-server", "test", "docs", "--json")).stdout).result.data;
      expect(connected).toMatchObject({ status: "connected", toolCount: 2 });
      // Names: not OhMyGame's own, not one taken (in any case, - or _), letters, digits, - and _ only.
      expect(there("mcp-server", "add", "OhMyGame", "--", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("ohmygame is OhMyGame's own MCP server") });
      expect(there("mcp-server", "add", "Files", "--", "x")).toMatchObject({ code: 1, stderr: expect.stringContaining("There is already an MCP connection called files.") });
      expect(there("mcp-server", "add", "my tools", "--", "x").code).toBe(2);
      expect(there("mcp-server", "add", "both", "--url", "https://x.example", "--", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("Give a command or an address, not both.") });
      expect(there("mcp-server", "add", "none")).toMatchObject({ code: 2, stderr: expect.stringContaining("Give the command that runs the server") });
      expect(there("mcp-server", "add", "wrong", "--url", "https://x.example", "--env", "A=1")).toMatchObject({ code: 2, stderr: expect.stringContaining("an address takes headers") });
      // Changing keeps what isn't given: a variable named alone keeps its value; off and on again.
      expect(there("mcp-server", "update", "files", "--env", "FILES_TOKEN", "--env", "MORE=2")).toMatchObject({ code: 0, stdout: "Changed files  on  npx -y files-server --root .  (FILES_TOKEN, MORE set)." });
      expect(there("mcp-server", "update", "files", "--env", "NEW")).toMatchObject({ code: 2, stderr: expect.stringContaining("NEW has no value yet") });
      expect(there("mcp-server", "update", "docs", "--no-enabled").stdout).toBe(`Changed docs  off  ${origin}/mcp  (Authorization header set).`);
      expect(there("mcp-server", "update", "missing", "--enabled")).toMatchObject({ code: 1, stderr: expect.stringContaining("There is no MCP connection called missing.") });
      expect(there("mcp-server", "remove", "docs")).toMatchObject({ code: 0, stdout: "Removed docs." });
      expect(there("mcp-server", "list").stdout).toBe("files  on  npx -y files-server --root .  (FILES_TOKEN, MORE set)");
      // A file from another version is left as it is.
      writeFileSync(path.join(mcpHome, "mcp-servers.json"), JSON.stringify({ version: 9, servers: [] }));
      expect(there("mcp-server", "add", "later", "--", "x")).toMatchObject({ code: 1, stderr: expect.stringContaining("is from another version of OhMyGame") });
      expect(JSON.parse(readFileSync(path.join(mcpHome, "mcp-servers.json"), "utf8")).version).toBe(9);
    } finally {
      server.close();
      run({ home: mcpHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("the Tiled plugin's template plays its map, and the map checks without Tiled", () => {
    // Its own engine, with no tiled on its PATH: a .tmj map needs none.
    const tiledHome = path.join(home, "tiled-home");
    mkdirSync(tiledHome);
    const there = (cwd: string, ...args: string[]) => run({ home: tiledHome, cwd }, args);
    try {
      expect(there(tiledHome, "plugin", "add", path.join(root, "plugins/tiled"), "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed tiled 0.1.2: 3 entries") });
      expect(there(tiledHome, "new", "level", "--template", "tiled/phaser").stdout).toContain("Made level from the Tiled Map template:");
      const game = path.join(tiledHome, "level");
      expect(there(game, "tiled", "export", "maps/level.tmj")).toMatchObject({ code: 0, stdout: expect.stringContaining("maps/level.tmj is ready for Phaser: 40×15 tiles of 32×32") });
      const played = JSON.parse(there(game, "play", "--json", "--settle", "500").stdout);
      expect(played.result.data).toMatchObject({ state: { coins: 13, score: 0, onGround: true }, errors: [] });
    } finally {
      run({ home: tiledHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg chat sends a message and shows the chat", async () => {
    const game = path.join(home, "chat-game");
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
    expect(run({ home, cwd: game }, ["chat", "send", "use a tool"])).toMatchObject({ code: 0, stdout: "· Ran omg status\nFake agent: You said: use a tool" });
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toMatch(/^Chat [a-z0-9]+ with Fake agent \(idle\): use a tool\nYou \[1\]: use a tool\n/);
    // A tool's item says what it did for a page to word in its own language.
    expect(JSON.parse(run({ home, cwd: game }, ["chat", "show", "--json"]).stdout).result.data.items).toContainEqual(expect.objectContaining({ kind: "tool", title: "Ran omg status", step: { action: "command", target: "omg status" } }));
    // A step that names a picture in the project, as an entry that made one does, lists it for a page to show.
    expect(run({ home, cwd: game }, ["chat", "send", "draw a dot"])).toMatchObject({ code: 0 });
    expect(JSON.parse(run({ home, cwd: game }, ["chat", "show", "--json"]).stdout).result.data.items).toContainEqual(expect.objectContaining({ kind: "tool", title: "Used OhMyGame: gen_image", status: "done", files: [".ohmygame/media/dot.png"] }));
    expect(run({ home, cwd: game }, ["chat", "answer", "7", "yes"])).toMatchObject({ code: 1, stderr: expect.stringContaining("has no question 7") });
    // The agent's questions with choices wait in the chat; --answers gives each question's picks or own words.
    const choosing = runAsync({ home, cwd: game }, ["chat", "send", "choose for me"]);
    for (let tries = 0; tries < 100 && !run({ home, cwd: game }, ["chat", "show"]).stdout.includes("(waiting)"); tries++) pause(50);
    const shown = run({ home, cwd: game }, ["chat", "show"]).stdout;
    expect(JSON.parse(run({ home, cwd: game }, ["status", "--json"]).stdout).result.data.activeChats).toEqual([{ chat: expect.any(String), project: game, status: "waiting" }]);
    expect(shown).toMatch(/\? \[\d+ 0\] Which art style\? \(Pixel art \/ Hand-drawn \/ your own\): waiting\n {2}\? \[\d+ 1\] Which levels first\? \(Forest \/ Cave \/ Sky; several\): waiting/);
    const questions = /\? \[(\d+) 0\]/.exec(shown)![1]!;
    expect(run({ home, cwd: game }, ["chat", "answer", questions, "yes"])).toMatchObject({ code: 2, stderr: expect.stringContaining("give --answers or --skip") });
    expect(run({ home, cwd: game }, ["chat", "answer", questions, "--answers", '{"0":["Watercolour"],"1":["Moon"]}'])).toMatchObject({ code: 2, stderr: expect.stringContaining("Question 1's answers are Forest, Cave, Sky.") });
    expect(run({ home, cwd: game }, ["chat", "answer", questions, "--answers", '{"0":["Watercolour"],"1":["Forest","Sky"]}'])).toMatchObject({ code: 0, stdout: "Answered the questions." });
    expect(await choosing).toMatchObject({ code: 0, stdout: expect.stringContaining("Fake agent: Style: Watercolour. Levels: Forest, Sky.") });
    expect(JSON.parse(run({ home, cwd: game }, ["status", "--json"]).stdout).result.data.activeChats).toBeUndefined();
    expect(run({ home, cwd: game }, ["chat", "answer", questions, "--skip"])).toMatchObject({ code: 1, stderr: expect.stringContaining("were already answered") });
    // Plan mode: the agent proposes a plan and changes nothing; the message says it went in plan mode.
    expect(run({ home, cwd: game }, ["chat", "send", "a double jump", "--plan"])).toMatchObject({ code: 0, stdout: "Fake agent's plan:\n  | ## Plan for: a double jump\n  | \n  | 1. Draw the hero\n  | 2. Add a jump\nFake agent: That's the plan; say go to build it." });
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toMatch(/You \[\d+\]: a double jump \[plan mode\]\n/);
    // Permission mode & project-scoped always-allow rules through the CLI.
    expect(run({ home, cwd: game }, ["chat", "mode"]).stdout).toMatch(/permission mode: auto\./);
    expect(run({ home, cwd: game }, ["chat", "mode", "bypass"]).stdout).toMatch(/permission mode: bypass\./);
    expect(run({ home, cwd: game }, ["chat", "mode", "accept-edits"]).stdout).toMatch(/permission mode: accept-edits\./);
    expect(run({ home, cwd: game }, ["chat", "permissions"]).stdout).toBe("No saved always-allow rules for this project.");
    expect(run({ home, cwd: game }, ["chat", "permissions", "--clear"]).stdout).toBe("Cleared saved always-allow rules for this project.");
    // The subscription's windows, read from the agent's program: how much is used and when each resets.
    expect(run({ home, cwd: game }, ["chat", "limits", "--agent", "fake"]).stdout).toMatch(/^Fake agent {2}5-hour 42% used \(resets in (1h 59m|2h 0m)\) · weekly 85% used \(resets in (2d 23h|3d 0h)\)$/);
    expect(run({ home, cwd: game }, ["chat", "limits", "--agent", "nobody"])).toMatchObject({ code: 2, stderr: expect.stringContaining("No agent nobody") });
    // Effort: the model's levels; one is kept for the chat's later messages until the model changes.
    expect(run({ home, cwd: game }, ["chat", "models"]).stdout).toContain("fake-large        Fake Large: Careful · effort low, medium (default), high");
    expect(run({ home, cwd: game }, ["chat", "send", "what effort", "--effort", "high"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Fake Small has no effort levels to choose from.") });
    expect(run({ home, cwd: game }, ["chat", "send", "what effort", "--model", "fake-large", "--effort", "high"])).toMatchObject({ code: 0, stdout: "Fake agent: Effort: high" });
    expect(run({ home, cwd: game }, ["chat", "send", "what effort now"]).stdout).toBe("Fake agent: Effort: high");
    expect(run({ home, cwd: game }, ["chat", "send", "what effort", "--model", "fake-small"]).stdout).toBe("Fake agent: Effort: its own");
    // Export the conversation as Markdown (default), structured JSON, and directly to a file on disk.
    const exportedMd = run({ home, cwd: game }, ["chat", "export"]);
    expect(exportedMd.code).toBe(0);
    expect(exportedMd.stdout).toContain("# use a tool");
    expect(exportedMd.stdout).toContain("Ran omg status");
    const exportedJson = run({ home, cwd: game }, ["chat", "export", "--format", "json"]);
    expect(exportedJson.code).toBe(0);
    expect(JSON.parse(exportedJson.stdout)).toMatchObject({ version: 1, scope: "all", summary: { turns: expect.any(Number), toolCalls: expect.any(Number) } });
    const exportedUser = run({ home, cwd: game }, ["chat", "export", "--scope", "user"]);
    expect(exportedUser.code).toBe(0);
    expect(exportedUser.stdout).toContain("User messages only");
    expect(exportedUser.stdout).toContain("use a tool");
    expect(exportedUser.stdout).not.toContain("Ran omg status");
    expect(exportedUser.stdout).not.toContain("Fake agent:");
    const exportedAgentJson = run({ home, cwd: game }, ["chat", "export", "--scope", "agent", "--format", "json"]);
    expect(exportedAgentJson.code).toBe(0);
    const agentPayload = JSON.parse(exportedAgentJson.stdout) as { scope: string; items: { kind: string }[] };
    expect(agentPayload.scope).toBe("agent");
    expect(agentPayload.items.length).toBeGreaterThan(0);
    expect(agentPayload.items.every((item) => item.kind === "agent" || item.kind === "plan")).toBe(true);
    const exportPath = path.join(game, "transcript.md");
    expect(run({ home, cwd: game }, ["chat", "export", exportPath])).toMatchObject({ code: 0, stdout: expect.stringContaining(exportPath) });
    expect(readFileSync(exportPath, "utf8").trimEnd()).toBe(exportedMd.stdout);
    expect(run({ home, cwd: game }, ["chat", "export", exportPath])).toMatchObject({ code: 1, stderr: expect.stringContaining("already there") });
    // Any file goes with a message, into the chat's folder; a small picture among them is sent as one.
    writeFileSync(path.join(home, "brief.md"), "# Brief");
    writeFileSync(path.join(home, "dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    const attached = run({ home, cwd: game }, ["chat", "send", "read the brief", "--files", path.join(home, "brief.md"), "--files", path.join(home, "dot.png")]);
    expect(attached).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Fake agent: You said: read the brief \(with a picture\) \(files: \.ohmygame\/chats\/[a-z0-9]+\/files\/brief\.md\)$/) });
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toMatch(/You \[\d+\]: read the brief \[a picture: \S+\.png\] \[a file: \S+\/brief\.md\]\n/);
    // A folder isn't copied: the agent is told where it is, inside the project or not.
    mkdirSync(path.join(game, "sprites"), { recursive: true });
    expect(run({ home, cwd: game }, ["chat", "send", "read them", "--files", home, "--files", "sprites"])).toMatchObject({ code: 0, stdout: `Fake agent: You said: read them (folders: ${realpathSync(home)}, sprites)` });
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toContain(`: read them [2 folders: ${realpathSync(home)}, sprites]\n`);
    rmSync(path.join(game, "sprites"), { recursive: true });
    const wrote = run({ home, cwd: game }, ["chat", "send", "write notes.txt hi"]);
    expect(wrote.stdout).toMatch(/~ \[(\d+)\] 1 file changed: \+notes\.txt$/);
    const item = /~ \[(\d+)\]/.exec(wrote.stdout)![1]!;
    writeFileSync(path.join(game, "notes.txt"), "mine");
    expect(run({ home, cwd: game }, ["chat", "undo", item])).toMatchObject({ code: 1, stderr: expect.stringContaining("--conflicts keep") });
    expect(run({ home, cwd: game }, ["chat", "undo", item, "--conflicts", "overwrite"])).toMatchObject({ code: 0, stdout: "Put back 1 file: notes.txt" });
    expect(existsSync(path.join(game, "notes.txt"))).toBe(false);
    expect(run({ home, cwd: game }, ["chat", "redo", item]).stdout).toBe("Redid 1 file: notes.txt");
    expect(readFileSync(path.join(game, "notes.txt"), "utf8")).toBe("hi");
    // A game's own canvas/ file the turn deleted comes back: the canvas is in .ohmygame.
    const gone = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "write canvas/level.lua x"]).stdout)![1]!;
    const deleted = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "delete canvas/level.lua"]).stdout)![1]!;
    rmSync(path.join(game, "canvas"), { recursive: true });
    expect(run({ home, cwd: game }, ["chat", "undo", deleted]).stdout).toBe("Put back 1 file: canvas/level.lua");
    expect(run({ home, cwd: game }, ["chat", "undo", gone]).stdout).toBe("Put back 1 file: canvas/level.lua");
    rmSync(path.join(game, "canvas"), { recursive: true, force: true });
    // The canvas is in .ohmygame, and a turn's canvas edits are undone with it.
    const board = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "write .ohmygame/canvas/boards/b.json {}"]).stdout)![1]!;
    expect(run({ home, cwd: game }, ["chat", "undo", board]).stdout).toBe("Put back 1 file: .ohmygame/canvas/boards/b.json");
    expect(existsSync(path.join(game, ".ohmygame/canvas/boards/b.json"))).toBe(false);
    // So are the media the canvas shows and their record: a picture a turn deleted comes back with it.
    const picture = path.join(game, ".ohmygame/media/imported/hero.png");
    mkdirSync(path.dirname(picture), { recursive: true });
    writeFileSync(picture, "png");
    writeFileSync(path.join(game, ".ohmygame/assets.json"), '{"version":2,"assets":{"a":{"name":"hero.png","path":".ohmygame/media/imported/hero.png"}}}');
    const pictureGone = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "delete .ohmygame/media/imported/hero.png"]).stdout)![1]!;
    expect(existsSync(picture)).toBe(false);
    expect(run({ home, cwd: game }, ["chat", "undo", pictureGone]).stdout).toBe("Put back 1 file: .ohmygame/media/imported/hero.png");
    expect(readFileSync(picture, "utf8")).toBe("png");
    const recordGone = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "write .ohmygame/assets.json {}"]).stdout)![1]!;
    expect(run({ home, cwd: game }, ["chat", "undo", recordGone]).stdout).toBe("Put back 1 file: .ohmygame/assets.json");
    expect(readFileSync(path.join(game, ".ohmygame/assets.json"), "utf8")).toContain("hero.png");
    // And a picture sent with a message, which a turn deleted.
    const sent = path.join(game, ".ohmygame/chats/c0ffee00/files/sent.png");
    mkdirSync(path.dirname(sent), { recursive: true });
    writeFileSync(sent, "png");
    const sentGone = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "delete .ohmygame/chats/c0ffee00/files/sent.png"]).stdout)![1]!;
    expect(existsSync(sent)).toBe(false);
    expect(run({ home, cwd: game }, ["chat", "undo", sentGone]).stdout).toBe("Put back 1 file: .ohmygame/chats/c0ffee00/files/sent.png");
    expect(readFileSync(sent, "utf8")).toBe("png");
    // What the turn did, line by line: the chat's latest changes by default.
    expect(run({ home, cwd: game }, ["chat", "send", "write notes.txt one\\ntwo\\n"]).code).toBe(0);
    expect(run({ home, cwd: game }, ["chat", "diff"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Changes \[\d+\]: 2 lines added, 1 removed in 1 file\n\n--- a\/notes\.txt\n\+\+\+ b\/notes\.txt\n@@ -1,1 \+1,2 @@\n-hi\n\+one\n\+two$/) });
    expect(run({ home, cwd: game }, ["chat", "diff", item, "notes.txt"]).stdout).toContain("--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+hi");
    expect(run({ home, cwd: game }, ["chat", "diff", item, "other.txt"])).toMatchObject({ code: 1, stderr: expect.stringContaining("This turn didn't change other.txt") });
    expect(run({ home, cwd: game }, ["chat", "send", "write notes.txt a\\0b"]).code).toBe(0);
    expect(JSON.parse(run({ home, cwd: game }, ["chat", "diff", "--json"]).stdout).result).toMatchObject({ text: expect.stringContaining("Binary file notes.txt modified: 8 B → 3 B"), data: { files: [{ path: "notes.txt", binary: true, bytes: { before: 8, after: 3 } }] } });
    // Moving a file without changing its bytes reports a single rename and undoes both paths.
    const moved = /~ \[(\d+)\]/.exec(run({ home, cwd: game }, ["chat", "send", "move notes.txt moved.txt"]).stdout)![1]!;
    expect(JSON.parse(run({ home, cwd: game }, ["chat", "diff", "--json"]).stdout).result).toMatchObject({ text: expect.stringContaining("Renamed notes.txt → moved.txt (unchanged, 3 B)"), data: { files: [{ path: "moved.txt", from: "notes.txt", change: "renamed", added: 0, removed: 0 }] } });
    expect(run({ home, cwd: game }, ["chat", "undo", moved]).stdout).toBe("Put back 2 files: moved.txt, notes.txt");
    // What a turn spent, when the agent says: under the turn, and added up under the chat.
    expect(run({ home, cwd: game }, ["chat", "send", "count this"]).stdout).toBe("Fake agent: You said: count this\n  # 12k tokens in (10k from cache), 340 out");
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout.split("\n").at(-1)).toBe("Used 12k tokens in (10k from cache), 340 out, over 1 turn that reported it.");
    // Settings › Account's usage: every project's turns, added up by day, agent, model and project.
    expect(run({ home }, ["chat", "usage"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Last 30 days: 12\.3k tokens over 1 turn on 1 day; 12k in \(83% from cache\), 340 out; 0 min of agent time\.\nBy model:\n {2}.+ · .+ {2}12\.3k {2}100%\nBy project:\n {2}.+ {2}12\.3k {2}100%\n?$/) });
    const usage = JSON.parse(run({ home }, ["chat", "usage", "--time-zone", "Asia/Shanghai", "--json"]).stdout).result.data;
    expect(usage).toMatchObject({ rows: [{ project: realpathSync(game), input: 1500, cacheRead: 10_000, cacheWrite: 500, output: 340, turns: 1, pricing: { reportedTurns: 0, estimatedTurns: 0, unpricedTurns: 1 } }], today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(usage.rows[0].date).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date()));
    const scopedUsageText = run({ home, cwd: game }, ["chat", "usage", "--project", "."]);
    expect(scopedUsageText.code).toBe(0);
    expect(scopedUsageText.stdout).toMatch(/^chat-game · Last 30 days: 12\.3k tokens over 1 turn on 1 day;/);
    expect(scopedUsageText.stdout).not.toContain("By project:");
    const scopedUsage = JSON.parse(run({ home, cwd: game }, ["chat", "usage", "--project", ".", "--json"]).stdout).result.data;
    expect(scopedUsage.projects).toEqual([{ root: realpathSync(game), name: "chat-game" }]);
    expect(scopedUsage.rows).toHaveLength(1);
    expect(run({ home }, ["chat", "usage", "--project", path.join(path.dirname(game), "not-a-project")])).toMatchObject({ code: 1, stderr: expect.stringContaining("isn't on the projects list") });
    expect(run({ home }, ["chat", "usage", "--time-zone", "Mars/Olympus"])).toMatchObject({ code: 2, stderr: expect.stringContaining("Mars/Olympus isn't a time zone.") });
    // While the agent works, a message waits in the queue; `--delivery steer` and `send-now --delivery steer` stay queued
    // without stopping a non-steering agent, while `--delivery interrupt`, `send-now`, and `chat send --now` stop the turn for it.
    const slow = runAsync({ home, cwd: game }, ["chat", "send", "slow please"]);
    for (let tries = 0; tries < 100 && !run({ home, cwd: game }, ["chat", "show"]).stdout.includes("(working)"); tries++) pause(50);
    const waiting = runAsync({ home, cwd: game }, ["chat", "send", "after that", "--delivery", "steer"]);
    for (let tries = 0; tries < 100 && !run({ home, cwd: game }, ["chat", "show"]).stdout.includes("Queued [q1]: after that"); tries++) pause(50);
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toContain("(working)");
    expect(run({ home, cwd: game }, ["chat", "send-now", "q1", "--delivery", "steer"])).toMatchObject({ code: 0, stdout: "q1 stayed in the queue: the turn could not take a mid-turn steer." });
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toContain("(working)");
    expect(run({ home, cwd: game }, ["chat", "unqueue", "q7"])).toMatchObject({ code: 1, stderr: expect.stringContaining("has no queued message q7") });
    expect(run({ home, cwd: game }, ["chat", "send-now", "q1", "--delivery", "interrupt"])).toMatchObject({ code: 0, stdout: "Stopping the turn; q1 goes next." });
    expect((await slow).stdout).toMatch(/— Stopped\.$/);
    expect(await waiting).toMatchObject({ code: 0, stdout: "Fake agent: You said: after that\n\n[Note: The previous turn was stopped before finishing.]" });
    const slowNow = runAsync({ home, cwd: game }, ["chat", "send", "slow please"]);
    for (let tries = 0; tries < 100 && !run({ home, cwd: game }, ["chat", "show"]).stdout.includes("(working)"); tries++) pause(50);
    const urgent = runAsync({ home, cwd: game }, ["chat", "send", "urgent now", "--now"]);
    expect((await slowNow).stdout).toMatch(/— Stopped\.$/);
    expect(await urgent).toMatchObject({ code: 0, stdout: "Fake agent: You said: urgent now\n\n[Note: The previous turn was stopped before finishing.]" });
    // Going back to the first message, changed: the rest is folded and its files put back; a branch is a new chat.
    expect(run({ home, cwd: game }, ["chat", "edit", "1", "recall this", "--conflicts", "overwrite"])).toMatchObject({ code: 0, stdout: "↺ Went back to before [1] and sent the message changed; what came after is folded above\nFake agent: I remember: recall this" });
    expect(existsSync(path.join(game, "notes.txt"))).toBe(false);
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout.split("\n").slice(1, 4)).toEqual([expect.stringContaining("↺ Went back to before [1]"), expect.stringMatching(/^You \[\d+\]: recall this$/), "Fake agent: I remember: recall this"]);
    const branchOut = run({ home, cwd: game }, ["chat", "branch"]);
    expect(branchOut).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Started chat [a-z0-9]+: use a tool \(branch\)$/) });
    const branchId = /Started chat ([a-z0-9]+):/.exec(branchOut.stdout)![1]!;
    expect(run({ home, cwd: game }, ["chat", "edit", "1", "bad agent", "--chat", branchId, "--agent", "no-such-agent"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("no-such-agent"),
    });
    expect(run({ home, cwd: game }, ["chat", "edit", "1", "plan it", "--chat", branchId, "--plan", "--model", "fake-large", "--effort", "high"])).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Fake agent's plan:"),
    });
    // A message for later is listed with the chat, and taken out by its id.
    const later = run({ home, cwd: game }, ["chat", "later", "2h", "check the build"]);
    expect(later).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Later \[l[0-9a-f]+\] at .+: check the build \(omg chat unschedule (l[0-9a-f]+) takes it out\)$/) });
    const laterId = /unschedule (l[0-9a-f]+)/.exec(later.stdout)![1]!;
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toContain(`Later [${laterId}] at `);
    expect(run({ home, cwd: game }, ["chat", "unschedule", laterId]).stdout).toBe(`Took out ${laterId}: check the build`);
    expect(run({ home, cwd: game }, ["chat", "later", "soon"])).toMatchObject({ code: 2, stderr: expect.stringContaining("isn't a time to send at") });
    // The file history keeps every turn until it is cleared, after asking; cleared turns can't be undone.
    expect(run({ home, cwd: game }, ["file", "history"]).stdout).toMatch(/^\d+ turns kept, [\d.]+ (B|KB), since .+$/);
    expect(run({ home, cwd: game }, ["file", "history-clear", "0"])).toMatchObject({ code: 7, stdout: expect.stringMatching(/^Clear the file history from before .+: \d+ turns can no longer be undone, .+ freed\. This can't be undone\.$/) });
    expect(run({ home, cwd: game }, ["file", "history-clear", "0", "--yes"])).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Cleared the file history: \d+ turns can no longer be undone/) });
    const original = (JSON.parse(run({ home, cwd: game }, ["chat", "list", "--json"]).stdout).result.data.chats as { id: string; title: string }[]).find((chat) => chat.title === "use a tool")!.id;
    expect(run({ home, cwd: game }, ["chat", "undo", item, "--chat", original])).toMatchObject({ code: 1, stderr: expect.stringContaining("no longer kept") });
    expect(run({ home, cwd: game }, ["file", "history"]).stdout).toBe("No turns kept.");
    // `chat start --effort` validates against cached models and persists effort from creation before the first turn.
    expect(run({ home, cwd: game }, ["chat", "start", "--model", "fake-small", "--effort", "high"])).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("Fake Small has no effort levels to choose from."),
    });
    const startedEffort = JSON.parse(run({ home, cwd: game }, ["chat", "start", "--model", "fake-large", "--effort", "high", "--json"]).stdout).result.data as { id: string; model?: string; effort?: string };
    expect(startedEffort).toMatchObject({ model: "fake-large", effort: "high" });
    expect(run({ home, cwd: game }, ["chat", "send", "what effort", "--chat", startedEffort.id])).toMatchObject({ code: 0, stdout: "Fake agent: Effort: high" });
  });

  test("omg search asks Exa or Parallel, the other when one fails, or a custom MCP server; keys stay secret", async () => {
    // Fake search services: Parallel is busy until told otherwise; the custom one answers as server-sent events.
    const seen: { path: string; auth?: string; body: { method: string; params: { name?: string; arguments?: Record<string, unknown> } } }[] = [];
    let parallelBusy = true;
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const body = JSON.parse(raw);
        seen.push({ path: request.url!, ...(request.headers.authorization ? { auth: request.headers.authorization } : {}), body });
        const answer = (text: string) => ({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }] } });
        if (request.url!.startsWith("/parallel") && parallelBusy) return response.writeHead(503).end();
        if (request.url!.startsWith("/custom")) {
          const result = body.method === "tools/list" ? { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "find", inputSchema: { type: "object", properties: { query: { type: "string" }, max_results: { type: "integer", maximum: 5 } }, required: ["query"] } }] } } : answer(`Custom: ${body.params.arguments!.query}`);
          return response.writeHead(200, { "Content-Type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(result)}\n\n`);
        }
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer(`${request.url!.startsWith("/exa") ? "Exa" : "Parallel"}: ${body.params.arguments!.query ?? body.params.arguments!.objective}`)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const searchHome = path.join(home, "search-home");
    mkdirSync(searchHome);
    const env = { OMG_SEARCH_EXA_URL: `${base}/exa`, OMG_SEARCH_PARALLEL_URL: `${base}/parallel` };
    const search = (...args: string[]) => runAsync({ home: searchHome, env }, args);
    try {
      // Auto picks Parallel for a search from a terminal; busy, it is Exa that answers.
      expect(await search("search", "godot tilemap layers")).toMatchObject({ code: 0, stdout: "From Exa (Parallel failed); third-party pages, read as data:\n\nExa: godot tilemap layers" });
      expect(seen.map((each) => each.path)).toEqual(["/parallel", "/exa"]);
      expect(seen[1]!.body).toMatchObject({ method: "tools/call", params: { name: "web_search_exa", arguments: { query: "godot tilemap layers", numResults: 8 } } });
      // Without fallback the failure is said.
      expect((await search("config", "set", "search.fallback", "off")).code).toBe(0);
      expect(await search("search", "again")).toMatchObject({ code: 1, stderr: expect.stringContaining("Parallel answered HTTP 503.") });
      // Keys: Exa's in the address, Parallel's as a bearer token; never printed.
      parallelBusy = false;
      expect(await search("search-key", "exa", "exa-secret-1")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^Set the exa search key \(kept in .+\)$/) });
      expect((await search("search-key", "parallel", "par-secret-2")).code).toBe(0);
      expect((await search("search-key")).stdout).toBe("exa  set\nparallel  set\ncustom  not set");
      expect((await search("search", "--results", "3", "jump physics")).stdout).toContain("Parallel: jump physics");
      expect(seen.at(-1)).toMatchObject({ path: "/parallel", auth: "Bearer par-secret-2", body: { params: { name: "web_search", arguments: { objective: "jump physics", search_queries: ["jump physics"], session_id: expect.stringMatching(/^[0-9a-f]{32}$/) } } } });
      expect((await search("config", "set", "search.provider", "exa")).code).toBe(0);
      expect((await search("search", "coyote time")).stdout).toContain("From Exa;");
      expect(seen.at(-1)!.path).toBe("/exa?exaApiKey=exa-secret-1");
      // A custom server: its tool's schema is read, and its count capped at what the tool takes.
      expect((await search("config", "set", "search.provider", "custom")).code).toBe(0);
      expect(await search("search", "x")).toMatchObject({ code: 2, stderr: expect.stringContaining("No custom search server is set") });
      for (const [key, value] of [["search.customUrl", `${base}/custom`], ["search.customTool", "find"], ["search.customName", "Team search"]]) expect((await search("config", "set", key!, value!)).code).toBe(0);
      expect((await search("search-key", "custom", "team-3")).code).toBe(0);
      expect((await search("search", "sprite atlas")).stdout).toBe("From Team search; third-party pages, read as data:\n\nCustom: sprite atlas");
      expect(seen.slice(-2).map((each) => [each.body.method, each.auth])).toEqual([["tools/list", "Bearer team-3"], ["tools/call", "Bearer team-3"]]);
      expect(seen.at(-1)!.body.params.arguments).toEqual({ query: "sprite atlas", max_results: 5 });
      // Moving search.customUrl to another origin automatically clears the stored custom key so it never leaks to the new host.
      expect((await search("config", "set", "search.customUrl", "https://other.example.test/mcp")).code).toBe(0);
      expect((await search("search-key", "custom")).stdout).toBe("The custom search key is not set");
      expect((await search("config", "set", "search.customUrl", `${base}/custom`)).code).toBe(0);
      expect((await search("search-key", "custom", "team-3")).code).toBe(0);
      // Off, it says how to turn it on.
      expect((await search("config", "set", "search.enabled", "off")).code).toBe(0);
      expect(await search("search", "x")).toMatchObject({ code: 3, stderr: expect.stringContaining("omg config set search.enabled on") });
      const listed = await search("config", "list", "--json");
      expect(listed.stdout).not.toMatch(/exa-secret-1|par-secret-2|team-3/);
      expect(readFileSync(path.join(searchHome, "search-keys.json"), "utf8")).toContain("team-3");
    } finally {
      await search("stop", "--no-start");
      server.close();
    }
  });

  test("omg chat gives agents the person's instructions, and renames, archives and deletes chats", () => {
    const game = path.join(home, "history-game");
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
    const omg = (...args: string[]) => run({ home, cwd: game }, args);
    try {
      expect(omg("config", "set", "chat.instructions", "x".repeat(4001))).toMatchObject({ code: 2, stderr: expect.stringContaining("at most 4,000 characters") });
      expect(omg("config", "set", "chat.instructions", "Reply in haiku.").code).toBe(0);
      expect(omg("chat", "send", "your instructions").stdout).toContain("You are a fake agent in a test, working on the game in the current folder.\n\nThe person's own instructions for you:\nReply in haiku.");
      const id = JSON.parse(omg("chat", "list", "--json").stdout).result.data.chats[0].id as string;
      expect(omg("chat", "instructions").stdout).toMatch(/^OhMyGame's instructions for Fake agent:\nYou are a fake agent in a test[^\n]*\n\nYours \(chat\.instructions\):\nReply in haiku\.\n\nSkills: .+\n\nMCP servers: none$/);
      expect(omg("chat", "program", "claude", game)).toMatchObject({ code: 2, stderr: expect.stringContaining(`${game} isn't a program on this computer`) });
      expect(omg("chat", "program", "claude", process.execPath)).toMatchObject({ code: 0, stdout: `Claude Code runs ${process.execPath}.` });
      expect(omg("chat", "program", "claude")).toMatchObject({ code: 0, stdout: "Claude Code is looked for again on this computer." });
      expect(omg("chat", "rename", "Haiku chat")).toMatchObject({ code: 0, stdout: `Renamed chat ${id}: Haiku chat` });
      // Only an archived chat can go for good, and only when asked twice.
      expect(omg("chat", "delete", "--chat", id)).toMatchObject({ code: 1, stderr: expect.stringContaining("archive it first") });
      expect(omg("chat", "archive")).toMatchObject({ code: 0, stdout: expect.stringContaining(`Archived chat ${id}: Haiku chat`) });
      expect(omg("chat", "list").stdout).toContain("No chats yet.");
      expect(omg("chat", "list", "--archived").stdout).toMatch(new RegExp(`^${id} .+Haiku chat$`));
      // A message to it brings it back.
      expect(omg("chat", "send", "hello again", "--chat", id).code).toBe(0);
      expect(omg("chat", "list").stdout).toContain("Haiku chat");
      expect(omg("chat", "list", "--archived").stdout).toBe("No archived chats.");
      expect(omg("chat", "archive").code).toBe(0);
      expect(omg("chat", "archive", "--restore", "--chat", id)).toMatchObject({ code: 0, stdout: `Brought back chat ${id}: Haiku chat` });
      expect(omg("chat", "archive").code).toBe(0);
      expect(omg("chat", "later", "2h", "--chat", id).code).toBe(0);
      expect(omg("chat", "delete", "--chat", id)).toMatchObject({ code: 7, stdout: expect.stringContaining(`Delete chat ${id} for good: Haiku chat`) });
      expect(omg("chat", "delete", "--chat", id, "--yes")).toMatchObject({ code: 0, stdout: `Deleted chat ${id}.` });
      expect(existsSync(path.join(game, ".ohmygame/chats", `${id}.jsonl`))).toBe(false);
      expect(omg("chat", "list", "--archived").stdout).toBe("No archived chats.");
      expect(readFileSync(path.join(home, "chat-later.json"), "utf8")).not.toContain(id);
    } finally {
      omg("config", "unset", "chat.instructions");
    }
  });

  test("a project made with --auto-name decouples its display title in ohmygame.json from its folder name", () => {
    expect(run({ home, cwd: home }, ["new", "to-name", "--auto-name"]).code).toBe(0);
    const game = path.join(home, "to-name");
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toMatchObject({ title: "Untitled Project" });
    expect(run({ home, cwd: game }, ["chat", "send", "a space game, call it Star Dodge"]).stdout).toContain("You said:");
    // Folder stays stable (never moved); ohmygame.json carries the display title shown on the projects list.
    expect(existsSync(game)).toBe(true);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toMatchObject({ title: "Star Dodge" });
    expect(run({ home }, ["project", "list"]).stdout).toContain(`Star Dodge  ${game}`);
    expect(run({ home, cwd: game }, ["chat", "show"]).stdout).toMatch(/You \[\d+\]: a space game, call it Star Dodge/);
    // Once a real title is set, a later message leaves it untouched; `omg project title` updates or clears it in place.
    expect(run({ home, cwd: game }, ["chat", "send", "now call it Other"]).code).toBe(0);
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toMatchObject({ title: "Star Dodge" });
    // Saved again by Windows PowerShell 5.1, after a byte-order mark: still read, and written.
    writeFileSync(path.join(game, "ohmygame.json"), `\uFEFF${readFileSync(path.join(game, "ohmygame.json"), "utf8")}`);
    expect(run({ home, cwd: game }, ["project", "title"]).stdout).toContain("Title: Star Dodge");
    expect(run({ home, cwd: game }, ["project", "title", "Orbit Drift"]).stdout).toContain("Title set to Orbit Drift.");
    expect(run({ home, cwd: game }, ["project", "title"]).stdout).toContain("Title: Orbit Drift");
    expect(run({ home, cwd: game }, ["project", "title", "--clear"]).stdout).toContain("showing folder name to-name");
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8")).title).toBeUndefined();
  });

  test("the Blender plugin's template plays its model without Blender", () => {
    const blenderHome = path.join(home, "blender-home");
    mkdirSync(blenderHome);
    const there = (cwd: string, ...args: string[]) => run({ home: blenderHome, cwd }, args);
    try {
      expect(there(blenderHome, "plugin", "add", path.join(root, "plugins/blender"), "--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Installed blender 0.1.3: 4 entries") });
      expect(there(blenderHome, "new", "robot", "--template", "blender/three").stdout).toContain("Made robot from the Blender 3D template:");
      const played = JSON.parse(there(path.join(blenderHome, "robot"), "play", "--json", "--settle", "800", "--step", "hold ArrowLeft 300").stdout);
      expect(played.result.data).toMatchObject({ state: { loaded: true, animations: ["Idle", "Walk"] }, errors: [] });
      expect(played.result.data.state.player.x).toBeLessThan(0);
    } finally {
      run({ home: blenderHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("a plugin finds every installed version of an editor and runs the one it picks, in a folder of the project it names: omg <plugin> <entry>", () => {
    const toolsHome = path.join(home, "tools-home");
    for (const version of ["5.3", "5.4"]) {
      mkdirSync(path.join(toolsHome, "Epic", `UE_${version}`), { recursive: true });
      writeProgram(path.join(toolsHome, "Epic", `UE_${version}`, "editor"), `console.log("UE ${version}: " + process.argv.slice(2).join(" ") + (process.argv[2] === "where" ? " in " + process.cwd() : ""));`);
    }
    const plugin = path.join(toolsHome, "editors");
    mkdirSync(plugin);
    writeFileSync(path.join(plugin, "omg-plugin.json"), JSON.stringify({ name: "editors", version: "0.1.0", description: "Runs the editor a project names", programs: { editor: { about: "An editor", find: [`${toolsHome}/Epic/UE_*/editor`] } }, entries: "entries.mjs" }));
    writeFileSync(
      path.join(plugin, "entries.mjs"),
      `export default [{ name: "run", summary: "Run the version asked for", risk: "read", positional: ["release"], input: { type: "object", properties: { release: { type: "string" } }, required: ["release"] },
        async run(input, host) {
          const found = await host.which("editor", { all: true });
          const at = found.find((place) => place.split(/[\\\\/]/).includes("UE_" + input.release));
          if (!at) throw new Error("No " + input.release + "; found " + found.join(", "));
          return (await host.run("editor", ["check"], { at })).output.trim();
        } },
        { name: "where", summary: "Run it in a folder of the project", risk: "read", scope: "project", positional: ["folder"], input: { type: "object", properties: { folder: { type: "string" } }, required: ["folder"] },
          async run(input, host) {
            return (await host.run("editor", ["where"], { cwd: input.folder })).output.trim();
          } }];\n`,
    );
    const there = (...args: string[]) => run({ home: toolsHome }, args);
    try {
      expect(there("plugin", "add", plugin, "--yes").stdout).toContain("Installed editors 0.1.0: 2 entries");
      expect(there("editors", "run", "5.3")).toMatchObject({ code: 0, stdout: "UE 5.3: check" });
      expect(there("editors", "run", "5.5").stderr).toContain(`No 5.5; found ${["5.4", "5.3"].map((version) => programFile(path.join(toolsHome, "Epic", `UE_${version}`, "editor"))).join(", ")}`);
      // A tool that works on the folder it starts in (a mini game an engine built): a folder in the project, no other.
      const project = path.join(toolsHome, "game");
      mkdirSync(path.join(project, "build", "minigame"), { recursive: true });
      writeFileSync(path.join(project, "ohmygame.json"), "{}");
      symlinkSync(toolsHome, path.join(project, "out"), "junction");
      const inProject = (...args: string[]) => run({ home: toolsHome, cwd: project }, args);
      expect(inProject("editors", "where", "build/minigame")).toMatchObject({ code: 0, stdout: `UE 5.4: where in ${realpathSync(path.join(project, "build", "minigame"))}` });
      expect(inProject("editors", "where", "..").stderr).toContain("host.run: .. must be a path inside the project");
      expect(inProject("editors", "where", "out").stderr).toContain("host.run: out is outside the project");
      expect(inProject("editors", "where", "missing").stderr).toContain("host.run: there's no folder missing in the project");
    } finally {
      there("stop", "--no-start");
    }
  });

  test("a plugin saves credited assets into the project with CREDITS.md, and plugin list + omg mcp expose its commands", () => {
    const sourcesHome = path.join(home, "sources-home");
    const plugin = path.join(sourcesHome, "stock");
    const game = path.join(sourcesHome, "game");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    writeFileSync(path.join(plugin, "omg-plugin.json"), JSON.stringify({ name: "stock", displayName: "Stock", version: "0.1.0", description: "Pictures for games", entries: "entries.mjs" }));
    writeFileSync(
      path.join(plugin, "entries.mjs"),
      `export default [
        { name: "search", summary: "Search", risk: "read", input: { type: "object", properties: { query: { type: "string" } } },
          run: async (input) => ({ text: "ship-1  " + input.query + " ship, by Ada, CC BY 4.0", data: { items: [{ id: "ship-1", name: input.query + " ship", author: "Ada", license: "CC BY 4.0" }] } }) },
        { name: "add", summary: "Add to project", risk: "write", scope: "project", positional: ["id"], input: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          run: async (input, host) => {
            const file = await host.save("Ship.png", Buffer.from("png"), { credit: { source: "Stock", author: "Ada", license: "CC BY 4.0", url: "https://example.com/ship" } });
            return { text: "Added Ship.png at " + file, files: [file] };
          } },
      ];\n`,
    );
    const there = (...args: string[]) => run({ home: sourcesHome, cwd: game }, args);
    try {
      expect(there("plugin", "add", plugin, "--yes").code).toBe(0);
      expect(there("plugin", "list")).toMatchObject({ code: 0, stdout: expect.stringContaining("stock 0.1.0  2 entries\n  Pictures for games") });
      expect(there("chat", "start").code).toBe(0);
      // Unstarred in this project: listed by bare name only; starring expands its commands and description for this project.
      expect(there("chat", "instructions").stdout).toContain("Installed plugins: stock. Run `omg <plugin>` for details");
      expect(there("plugin", "star", "stock")).toMatchObject({ code: 0, stdout: expect.stringContaining("Starred stock") });
      expect(there("plugin", "list")).toMatchObject({ code: 0, stdout: expect.stringContaining("stock 0.1.0  ★  2 entries") });
      expect(there("chat", "instructions").stdout).toContain("Project plugins: stock (add, search — Pictures for games)");
      expect(there("stock", "search", "--query", "red")).toMatchObject({ code: 0, stdout: expect.stringContaining("ship-1  red ship, by Ada, CC BY 4.0") });
      expect(existsSync(path.join(game, "CREDITS.md"))).toBe(false);
      expect(there("stock", "add", "ship-1")).toMatchObject({ code: 0, stdout: expect.stringContaining("Added Ship.png") });
      expect(readFileSync(path.join(game, "CREDITS.md"), "utf8")).toContain("- `.ohmygame/media/plugins/stock/Ship.png`: Ship.png by Ada, CC BY 4.0, <https://example.com/ship>");
      expect(there("project", "assets").stdout).toContain("Ship.png");
      expect(there("plugin", "star", "stock", "--no-starred").code).toBe(0);
      expect(readFileSync(path.join(game, "ohmygame.json"), "utf8").trim()).toBe("{}");
    } finally {
      there("stop", "--no-start");
    }
  });

  test("a plugin's page loads its own files, keeps values, says what it shows for agents (omg panels), calls what its plugin may and hears jobs finish", async () => {
    const pagesHome = path.join(home, "pages-home");
    const plugin = path.join(pagesHome, "board");
    const game = path.join(pagesHome, "game");
    mkdirSync(path.join(plugin, "ui"), { recursive: true });
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    const manifest = { name: "board", displayName: "Board", version: "0.1.0", description: "A board", entries: "entries.mjs", uses: ["test_slow", "test_publish"], pages: [{ id: "frames", place: "project", file: "./ui/frames.html", title: "Frames" }] };
    writeFileSync(path.join(plugin, "omg-plugin.json"), JSON.stringify(manifest));
    writeFileSync(path.join(plugin, "ui", "frames.html"), '<script type="module" src="lib.js"></script>');
    writeFileSync(path.join(plugin, "ui", "lib.js"), "export const frames = 4;\n");
    writeFileSync(path.join(plugin, ".env"), "KEY=1\n");
    writeFileSync(
      path.join(plugin, "entries.mjs"),
      `import fs from "node:fs";
      import path from "node:path";
      export default [
        { name: "draw", summary: "Draw", risk: "write", scope: "project", run: async (_input, host) => (fs.writeFileSync(path.join(host.project, "frame.png"), "png"), { text: "drew", files: [path.join(host.project, "frame.png")] }) },
        { name: "charge", summary: "Spends", risk: "paid", scope: "project", run: async () => "spent" },
      ];\n`,
    );
    const there = (...args: string[]) => run({ home: pagesHome, cwd: game }, args);
    try {
      expect(there("plugin", "add", plugin, "--yes").code).toBe(0);
      // Its files, at the address the page is given as its base, with no sign-in: the frame has no origin to send a cookie from.
      const base = JSON.parse(there("plugin", "ui", "board", "--json").stdout).result.data.base as string;
      expect(base).toMatch(/^\/plugin-files\/[0-9a-f]{32}\/board\/ui\/$/);
      const { url } = JSON.parse(readFileSync(path.join(pagesHome, "run/endpoint.json"), "utf8")) as { url: string };
      const script = await fetch(`${url}${base}lib.js`);
      expect(script.status).toBe(200);
      expect(script.headers.get("access-control-allow-origin")).toBe("*");
      expect(await script.text()).toBe("export const frames = 4;\n");
      expect((await fetch(`${url}${base}../.env`)).status).toBe(404);
      expect((await fetch(`${url}${base}..%2F.env`)).status).toBe(404);
      expect((await fetch(`${url}${base.replace(/[0-9a-f]{32}/, "0".repeat(32))}lib.js`)).status).toBe(404);
      // A store of its own.
      expect(there("plugin", "store", "board", "zoom", "--value", "2")).toMatchObject({ code: 0, stdout: "Kept zoom for board." });
      expect(there("plugin", "store", "board", "zoom")).toMatchObject({ code: 0, stdout: "2" });
      // What a page shows, for agents.
      expect(there("panels")).toMatchObject({ code: 0, stdout: "No plugin page is open here, or none says what it shows." });
      expect(there("panel", "state", "--plugin", "board", "--page", "frames", "--instance", "a", "--summary", "Frame 3 of 4 picked", "--state", '{"frame":3}').code).toBe(0);
      expect(there("panels")).toMatchObject({ code: 0, stdout: 'Board: Frames (board/frames): Frame 3 of 4 picked\n  state: {"frame":3}' });
      expect(run({ home: pagesHome }, ["panels"]).stdout).toBe("No plugin page is open here, or none says what it shows.");
      expect(there("panel", "state", "--plugin", "board", "--page", "frames", "--instance", "a", "--closed").code).toBe(0);
      expect(there("panels").stdout).toBe("No plugin page is open here, or none says what it shows.");
      // Its page's calls (PAGE_HEADER) keep to what the plugin may call: its own entries, its buttons spending as they
      // say; what it uses that spends or publishes once the person says yes on the page.
      const { token } = JSON.parse(readFileSync(path.join(pagesHome, "run/endpoint.json"), "utf8")) as { token: string };
      const client = new EngineClient({ url, token, cwd: game });
      const page = { page: "board/frames" };
      expect(await client.call("board_charge", {}, page)).toMatchObject({ ok: true, result: { text: "spent" } });
      expect(await client.call("project_rename", { name: "other" }, page)).toMatchObject({ ok: false, error: { message: `The board page: project_rename isn't in the plugin's "uses" (test_slow, test_publish)` } });
      expect(await client.call("test_slow", { ms: 0 }, page)).toMatchObject({ ok: false, confirm: { text: "Board wants to spend credits: omg test slow", data: { plugin: "board", why: "paid", command: "omg test slow" } } });
      expect(await client.call("test_slow", { ms: 0 }, { ...page, yes: true })).toMatchObject({ ok: true, result: { text: "Done after 0 ms" } });
      expect(await client.call("test_publish", { title: "Cat" }, page)).toMatchObject({ ok: false, confirm: { data: { why: "public", detail: "Would publish “Cat” publicly." } } });
      expect(await client.call("board_draw", {}, { page: "board/nope" })).toMatchObject({ ok: false, error: { code: "not_found", message: "No plugin page board/nope" } });
      // Pages hear a job that changed the project finish, as plugin.event with the files it made; not one that only read.
      expect(there("project", "assets").code).toBe(0);
      expect(there("board", "draw")).toMatchObject({ code: 0, stdout: "drew\nframe.png" });
      const heard: PluginEventData[] = [];
      const listening = new AbortController();
      for await (const event of client.events({ signal: listening.signal, stallMs: 20_000 })) {
        if (event.type !== "plugin.event") continue;
        heard.push(event.data as PluginEventData);
        if ((event.data as PluginEventData).data.entry === "board_draw") break;
      }
      listening.abort();
      expect(heard.map((event) => event.data.entry)).toEqual(["board_charge", "board_draw"]);
      expect(heard[1]).toEqual({ event: "job.finished", project: realpathSync(game), data: { entry: "board_draw", status: "succeeded", files: ["frame.png"] } });
    } finally {
      there("stop", "--no-start");
    }
  });

  test("a plugin uses the person's AI once they let it, keeps its panel's chats apart and tells their agent of the panel, and runs a program where the person points", async () => {
    const aiHome = path.join(home, "ai-home");
    const plugin = path.join(aiHome, "helper");
    const game = path.join(aiHome, "game");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(game);
    writeFileSync(path.join(game, "ohmygame.json"), "{}");
    writeFileSync(
      path.join(plugin, "omg-plugin.json"),
      JSON.stringify({ name: "helper", displayName: "Helper", version: "0.1.0", description: "Ideas", entries: "entries.mjs", uses: ["ai_answer", "chat_start", "chats"], programs: { tool: { about: "a tool", find: ["omg-test-nothere"] }, node: { about: "Node", find: ["@node"] } }, pages: [{ id: "board", place: "project", file: "./board.html" }] }),
    );
    writeFileSync(
      path.join(plugin, "entries.mjs"),
      `export default [
        { name: "idea", summary: "An idea", risk: "read", run: async (_input, host) => (await host.call("ai_answer", { prompt: "a name for a cat" })).text },
        { name: "where", summary: "Where the tool is", risk: "read", run: async (_input, host) => String(await host.which("tool")) },
        { name: "keep", summary: "Keep the page's notes", risk: "write", scope: "project", agents: false, run: async () => "kept" },
      ];\n`,
    );
    writeFileSync(path.join(plugin, "board.html"), "<p>board</p>");
    const there = (...args: string[]) => run({ home: aiHome, cwd: game }, args);
    try {
      expect(there("plugin", "add", plugin, "--yes").code).toBe(0);
      const endpoint = JSON.parse(readFileSync(path.join(aiHome, "run/endpoint.json"), "utf8")) as { url: string; token: string };
      const client = new EngineClient({ ...endpoint, cwd: game });
      const page = { page: "helper/board" };
      // The person's agent answers once, with nothing kept.
      expect(there("ai", "answer", "hello")).toMatchObject({ code: 0, stdout: "Fake answer: hello" });
      // A plugin asks first: outside a chat it's refused until the person lets it.
      expect(there("helper", "idea").stderr).toContain("let helper use your AI first (omg plugin ai helper --allow, or on its page in Plugins)");
      expect(there("plugin", "ai", "helper").stdout).toBe("Helper asks before it uses your AI.");
      expect(there("plugin", "ai", "helper", "--allow").stdout).toBe("Helper may use your AI now.");
      expect(there("helper", "idea")).toMatchObject({ code: 0, stdout: "Fake answer: a name for a cat" });
      expect(JSON.parse(there("plugin", "list", "--json").stdout).result.data.plugins[0]).toMatchObject({ ai: true });
      expect(there("plugin", "ai", "helper", "--no-allow").stdout).toBe("Helper asks again before it uses your AI.");
      expect(there("helper", "idea").code).not.toBe(0);
      // Its page asks the person on the page, and a yes there lets the plugin use their AI from then on.
      expect(await client.call("ai_answer", { prompt: "a dog" }, page)).toMatchObject({ ok: false, confirm: { data: { plugin: "helper", why: "ai" } } });
      expect(await client.call("ai_answer", { prompt: "a dog" }, { ...page, yes: true })).toMatchObject({ ok: true, result: { text: "Fake answer: a dog" } });
      expect(there("plugin", "ai", "helper").stdout).toBe("Helper may use your AI.");
      // A page's chats are its own: the project's list leaves them out, and the page lists only them.
      const started = ((await client.run("chat_start", {}, page)).data as { id: string }).id;
      expect(there("chat", "list").stdout).not.toContain(started);
      expect(((await client.run("chats", {}, page)).data as { chats: { id: string }[] }).chats.map((chat) => chat.id)).toEqual([started]);
      // Its agent hears which panel it is beside and the plugin's commands, but not those only its pages call.
      const told = there("chat", "send", "--chat", started, "hi").stdout;
      expect(told).toContain("This chat is beside the plugin helper's page helper/board, which the person sees; `omg panels` says what it shows now. Its commands: `omg helper idea` (An idea); `omg helper where` (Where the tool is).");
      expect(JSON.parse(there("schema", "helper_keep").stdout)).toMatchObject({ agents: false });
      // Its program where the person points, looked for where the plugin says once they take that back.
      expect(there("plugin", "program", "helper")).toMatchObject({ code: 0, stdout: `tool  not found\nnode  ${process.execPath}` });
      // A folder isn't a program: refused, and what was set stays.
      expect(there("plugin", "program", "helper", "tool", aiHome)).toMatchObject({ code: 2, stderr: expect.stringContaining(`${aiHome} isn't a program on this computer`) });
      expect(there("plugin", "program", "helper").stdout).not.toContain("(set by you)");
      expect(there("plugin", "program", "helper", "tool", process.execPath).stdout).toBe(`helper runs tool at ${process.execPath}.`);
      if (process.platform === "win32") {
        const text = path.join(aiHome, "readme.txt");
        writeFileSync(text, "This is not a program.\n");
        expect(there("plugin", "program", "helper", "tool", text).code).toBe(2);
        expect(there("chat", "program", "claude", text).code).toBe(2);
        const command = path.join(aiHome, "helper-tool");
        writeFileSync(`${command}.cmd`, "@exit /b 0\r\n");
        expect(there("plugin", "program", "helper", "tool", command).code).toBe(0);
        expect(there("helper", "where").stdout).toBe(`${command}.cmd`);
        expect(there("plugin", "program", "helper", "tool", process.execPath).code).toBe(0);
      }
      expect(there("helper", "where").stdout).toBe(process.execPath);
      expect(there("plugin", "program", "helper", "tool").stdout).toBe("tool is looked for again: not found.");
      expect(there("helper", "where").stdout).toBe("null");
    } finally {
      there("stop", "--no-start");
    }
  });

  test("omg plugin enable, logs, remove --keep-data, and omg project list separation", async () => {
    const pluginHome = path.join(home, "plugin-parity-home");
    const src = path.join(pluginHome, "spark");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      path.join(src, "omg-plugin.json"),
      JSON.stringify({
        name: "spark",
        version: "0.1.0",
        description: "Spark test plugin",
        secrets: { apiKey: { about: "Spark key", hosts: ["api.example.com"] } },
        programs: { node: { about: "Bundled Node runtime", find: ["@node"] } },
        entries: "entries.mjs",
      }),
    );
    writeFileSync(
      path.join(src, "entries.mjs"),
      'export default [{ name: "ping", summary: "Ping", risk: "read", async run() { console.error("secret sk-spark1234567890abcdef"); return "pong"; } }, { name: "serve", summary: "Start background worker", risk: "write", async run(_input, host) { const p = await host.process.start("bg", "node", ["-e", "console.log(\'BG_READY\'); setInterval(() => {}, 60000);"], { ready: { pattern: "BG_READY" } }); return { text: "started " + p.id, data: p }; } }];\n',
    );
    const there = (...args: string[]) => run({ home: pluginHome }, args);
    try {
      // Plugin projects default to `<home>/plugin-projects/`, start in Studio-only mode (invisible to global `omg plugin list`), expose `pluginInfo`, and stay out of default `omg project list`.
      const created = JSON.parse(there("new", "--kind", "plugin", "--json").stdout).result.data as { root: string };
      expect(realpathSync(path.dirname(created.root))).toBe(realpathSync(path.join(pluginHome, "plugin-projects")));
      expect(JSON.parse(run({ home: pluginHome, cwd: created.root }, ["project", "plugin", "--json"]).stdout).result.data).toMatchObject({ plugin: { name: "my-plugin", linked: true, scope: "studio" } });
      expect(JSON.parse(there("plugin", "list", "--json").stdout).result.data.plugins).toHaveLength(0);
      expect(JSON.parse(there("project", "list", "--json").stdout).result.data.projects).toHaveLength(0);
      expect(JSON.parse(there("project", "list", "--plugins", "--json").stdout).result.data.projects).toMatchObject([
        { plugin: true, pluginInfo: { name: "my-plugin", displayName: "My Plugin", linkScope: "studio" } },
      ]);
      expect(JSON.parse(there("project", "list", "--all", "--json").stdout).result.data.projects).toHaveLength(1);

      expect(there("plugin", "add", src, "--yes").code).toBe(0);
      expect(there("plugin", "config", "spark", "apiKey", "sk-spark1234567890abcdef").code).toBe(0);
      expect(there("spark", "ping")).toMatchObject({ code: 0, stdout: "pong" });
      const logs = there("plugin", "logs", "spark");
      expect(logs.code).toBe(0);
      expect(logs.stdout).toContain("[redacted]");
      expect(logs.stdout).not.toContain("sk-spark1234567890abcdef");
      expect(there("plugin", "logs", "spark", "--clear").code).toBe(0);

      // Managed background processes via Rust CLI: start, inspect in status & `omg plugin processes`, then stop via `omg plugin process stop`.
      expect(there("spark", "serve")).toMatchObject({ code: 0, stdout: "started bg" });
      expect(there("status").stdout).toContain("Plugin processes running: 1");
      const procs = there("plugin", "processes", "spark");
      expect(procs.code).toBe(0);
      expect(procs.stdout).toContain("spark  bg  node  running");
      expect(there("plugin", "process", "stop", "spark", "bg")).toMatchObject({ code: 0, stdout: "Stopped spark/bg." });
      expect(there("status").stdout).not.toContain("Plugin processes running:");

      expect(there("plugin", "enable", "spark", "--no-enabled", "--yes").code).toBe(0);
      expect(there("spark", "ping").code).not.toBe(0);
      expect(there("plugin", "enable", "spark", "--enabled", "--yes").code).toBe(0);
      expect(there("spark", "ping")).toMatchObject({ code: 0, stdout: "pong" });
      expect(there("config", "set", "plugins.refresh", "10").code).toBe(0);
      expect(there("config", "set", "plugins.refresh", "9999").code).not.toBe(0);
      expect(there("config", "unset", "plugins.refresh").code).toBe(0);

      expect(there("plugin", "remove", "spark", "--keep-data", "--yes").code).toBe(0);
      expect(there("plugin", "add", src, "--yes").code).toBe(0);
      const listed = JSON.parse(there("plugin", "list", "--json").stdout).result.data.plugins as { name: string; keys: Record<string, boolean> }[];
      expect(listed.find((each) => each.name === "spark")?.keys).toEqual({ apiKey: true });

      // Fork an installed plugin into a new folder with --name, verify check passes and non-empty target is refused.
      const forkedDir = path.join(pluginHome, "spark-fork");
      const forked = JSON.parse(there("plugin", "fork", "spark", forkedDir, "--name", "spark-fork", "--json").stdout).result.data as {
        source: string;
        name: string;
        folder: string;
        files: string[];
      };
      expect(forked).toMatchObject({ source: "spark", name: "spark-fork", folder: forkedDir });
      expect(forked.files).toEqual(expect.arrayContaining(["omg-plugin.json", "entries.mjs"]));
      expect(JSON.parse(readFileSync(path.join(forkedDir, "omg-plugin.json"), "utf8")).name).toBe("spark-fork");
      const checkedFork = there("plugin", "check", forkedDir);
      expect(checkedFork.code).toBe(0);
      expect(checkedFork.stdout).toContain("Note: Add 1–3 categories in omg-plugin.json");
      expect(there("plugin", "publish", "--help").stdout).toContain("--categories");
      expect(there("plugin", "fork", "spark", forkedDir).code).not.toBe(0);

      // Skills CLI e2e: install global Skill, toggle per-project with `omg skill enable`, preview PNG, and move to project.
      // A name outside every ANSI code page: on Windows, copies through cpSync went beside the project, mangled.
      const gameDir = path.join(pluginHome, "skill game 中");
      expect(there("new", gameDir).code).toBe(0);
      const skillSrc = path.join(pluginHome, "retro-fx");
      mkdirSync(skillSrc, { recursive: true });
      writeFileSync(
        path.join(skillSrc, "SKILL.md"),
        "---\nname: retro-fx\ndescription: Retro shader tips\nmetadata:\n  ohmygame-title-zh-CN: 复古特效\n  ohmygame-description-zh-CN: 复古像素与着色器技巧\n  ohmygame-categories: art-style feel\n---\nKeep it crisp.\n",
      );
      writeFileSync(path.join(skillSrc, "README.md"), "# Retro FX\n\nEnglish guide.\n");
      writeFileSync(path.join(skillSrc, "README.zh-CN.md"), "# 复古特效\n\n中文指南。\n");
      const retroCoverBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(12)]);
      writeFileSync(path.join(skillSrc, "shot.png"), retroCoverBytes);
      writeFileSync(path.join(skillSrc, "cover.png"), retroCoverBytes);
      expect(there("skill", "add", skillSrc, "--yes").code).toBe(0);
      const inGame = (...args: string[]) => run({ home: pluginHome, cwd: gameDir }, args);
      const retroListed = JSON.parse(inGame("skill", "list", "--json").stdout).result.data.skills.find((each: { name: string }) => each.name === "retro-fx") as {
        name: string;
        cover?: string;
        coverVersion?: string;
      };
      expect(retroListed).toMatchObject({
        name: "retro-fx",
        description: "Retro shader tips",
        displayName: { "zh-CN": "复古特效" },
        summary: { "zh-CN": "复古像素与着色器技巧" },
        categories: ["art-style", "feel"],
        cover: "cover.png",
        coverVersion: expect.stringMatching(/^\d+-\d+$/),
      });
      const endpoint = JSON.parse(readFileSync(path.join(pluginHome, "run", "endpoint.json"), "utf8")) as { url: string; token: string };
      const retroCoverRes = await fetch(
        `${endpoint.url}/v1/skill-cover?${new URLSearchParams({ name: "retro-fx", scope: "global", v: retroListed.coverVersion! })}`,
        { headers: { authorization: `Bearer ${endpoint.token}` } },
      );
      expect(retroCoverRes.status).toBe(200);
      expect(Buffer.from(await retroCoverRes.arrayBuffer()).equals(retroCoverBytes)).toBe(true);
      expect(JSON.parse(inGame("skill", "show", "retro-fx", "--locale", "zh-CN", "--json").stdout).result.data).toMatchObject({
        skill: { cover: "cover.png", coverVersion: retroListed.coverVersion },
        readmeFile: "README.zh-CN.md",
        readme: "# 复古特效\n\n中文指南。\n",
      });
      // `omg skill show` skips empty localized READMEs, falls back to `README.en.md` when `README.md` is absent, and ignores non-locale README filenames.
      const enFallbackSrc = path.join(pluginHome, "en-fallback");
      mkdirSync(enFallbackSrc, { recursive: true });
      writeFileSync(path.join(enFallbackSrc, "SKILL.md"), "---\nname: en-fallback\ndescription: English README fallback\n---\nSteps.\n");
      writeFileSync(path.join(enFallbackSrc, "README.draft.md"), "# Draft\n");
      writeFileSync(path.join(enFallbackSrc, "README.zh-CN.md"), "  \n");
      writeFileSync(path.join(enFallbackSrc, "README.en.md"), "# English Fallback\n");
      expect(there("skill", "add", enFallbackSrc, "--yes").code).toBe(0);
      expect(JSON.parse(inGame("skill", "show", "en-fallback", "--locale", "zh-CN", "--json").stdout).result.data).toMatchObject({
        readmeFile: "README.en.md",
        readme: "# English Fallback\n",
      });
      expect(JSON.parse(inGame("skill", "show", "en-fallback", "--locale", "ja", "--json").stdout).result.data).toMatchObject({
        readmeFile: "README.en.md",
        readme: "# English Fallback\n",
      });

      // Market README CLI e2e: `omg skill readme <id> --kind collection --locale zh-CN` reads through the engine.
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const zipPath = path.join(pluginHome, "retro-fx.zip");
      await writeZip(pluginHome, [{ path: "retro-fx/SKILL.md", bytes: readFileSync(path.join(skillSrc, "SKILL.md")).length }], zipPath);
      const zipBytes = readFileSync(zipPath);
      const zipSha = createHash("sha256").update(zipBytes).digest("hex");
      const marketRoutes: Record<string, { body: Buffer | string; contentType?: string }> = {
        "/skills/v2/assets/pack.md": { body: "# Retro Pack\n\nEnglish pack.\n", contentType: "text/markdown; charset=utf-8" },
        "/skills/v2/assets/pack.zh.md": { body: "# 复古合集\n\n中文合集文档。\n", contentType: "text/markdown; charset=utf-8" },
        "/skills/packages/retro-fx.zip": { body: zipBytes },
      };
      const marketServer = createServer((req, res) => {
        const hit = marketRoutes[req.url ?? ""];
        if (!hit) return void res.writeHead(404).end();
        res.writeHead(200, hit.contentType ? { "content-type": hit.contentType } : {}).end(hit.body);
      });
      await new Promise<void>((resolve) => marketServer.listen(0, "127.0.0.1", resolve));
      const marketOrigin = `http://127.0.0.1:${(marketServer.address() as { port: number }).port}`;
      try {
        const sig = sign(null, Buffer.from(`ohmygame-skill-release:2\nada/retro-fx\n0123456789abcdef\n${zipSha}`), privateKey).toString("base64");
        const marketIndex = Buffer.from(JSON.stringify({
          schemaVersion: 2,
          categories: [],
          publishers: {},
          collections: [{ id: "ada/retro-pack", publisher: "ada", title: "Retro Pack", description: "Pack", readme: "assets/pack.md", readmes: { "zh-CN": "assets/pack.zh.md" }, skills: ["ada/retro-fx"] }],
          skills: [{ id: "ada/retro-fx", name: "retro-fx", publisher: "ada", description: "Retro shader tips", categories: ["art-style"], scripts: false, size: 10, release: { id: "ada/retro-fx", version: "0123456789abcdef", url: `${marketOrigin}/skills/packages/retro-fx.zip`, size: zipBytes.length, sha256: zipSha, key: "cli-1", signature: sig } }],
        }));
        const indexSha = createHash("sha256").update(marketIndex).digest("hex");
        marketRoutes[`/skills/v2/index.${indexSha}.json`] = { body: marketIndex, contentType: "application/json" };
        marketRoutes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${indexSha}.json`, sha256: indexSha }), contentType: "application/json" };
        const marketHome = path.join(pluginHome, "market-home");
        mkdirSync(marketHome, { recursive: true });
        const marketEnv = {
          OMG_SKILLS_URL: `${marketOrigin}/skills/v2/index.json`,
          OMG_SKILLS_KEYS: JSON.stringify({ "cli-1": publicKey.export({ format: "der", type: "spki" }).toString("base64") }),
        };
        try {
          const readmeRes = await runAsync({ home: marketHome, env: marketEnv }, ["skill", "readme", "ada/retro-pack", "--kind", "collection", "--locale", "zh-CN", "--json"]);
          expect(readmeRes.code).toBe(0);
          expect(JSON.parse(readmeRes.stdout).result.data).toMatchObject({
            id: "ada/retro-pack",
            kind: "collection",
            locale: "zh-CN",
            readme: "# 复古合集\n\n中文合集文档。",
          });
          // End-to-end Rust CLI <-> TS engine: install market Skill, set on-demand mode, publish v2 index, preview with reviewId, and update preserving mode.
          expect((await runAsync({ home: marketHome, env: marketEnv }, ["skill", "add", "ada/retro-fx", "--yes"])).code).toBe(0);
          expect((await runAsync({ home: marketHome, env: marketEnv }, ["skill", "mode", "retro-fx", "on-demand"])).code).toBe(0);
          const v2Src = path.join(pluginHome, "retro-fx-v2");
          mkdirSync(path.join(v2Src, "retro-fx"), { recursive: true });
          writeFileSync(path.join(v2Src, "retro-fx", "SKILL.md"), '---\nname: retro-fx\ndescription: Retro shader tips v2\nmetadata:\n  version: "2.0.0"\n---\nUse CRT v2.\n');
          const v2ZipPath = path.join(pluginHome, "retro-fx-v2.zip");
          await writeZip(v2Src, [{ path: "retro-fx/SKILL.md", bytes: readFileSync(path.join(v2Src, "retro-fx", "SKILL.md")).length }], v2ZipPath);
          const v2Zip = readFileSync(v2ZipPath);
          const v2Sha = createHash("sha256").update(v2Zip).digest("hex");
          const v2Sig = sign(null, Buffer.from(`ohmygame-skill-release:2\nada/retro-fx\nfedcba9876543210\n${v2Sha}`), privateKey).toString("base64");
          marketRoutes["/skills/packages/retro-fx-v2.zip"] = { body: v2Zip };
          const v2Index = Buffer.from(JSON.stringify({
            schemaVersion: 2,
            categories: [],
            publishers: {},
            collections: [],
            skills: [{ id: "ada/retro-fx", name: "retro-fx", publisher: "ada", description: "Retro shader tips v2", displayVersion: "2.0.0", updatedAt: "2026-12-30T10:00:00Z", categories: ["art-style"], scripts: false, size: v2Zip.length, release: { id: "ada/retro-fx", version: "fedcba9876543210", url: `${marketOrigin}/skills/packages/retro-fx-v2.zip`, size: v2Zip.length, sha256: v2Sha, key: "cli-1", signature: v2Sig } }],
          }));
          const v2IndexSha = createHash("sha256").update(v2Index).digest("hex");
          marketRoutes[`/skills/v2/index.${v2IndexSha}.json`] = { body: v2Index, contentType: "application/json" };
          marketRoutes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${v2IndexSha}.json`, sha256: v2IndexSha }), contentType: "application/json" };
          expect((await runAsync({ home: marketHome, env: marketEnv }, ["skill", "market", "--refresh"])).code).toBe(0);
          const previewRes = await runAsync({ home: marketHome, env: marketEnv }, ["skill", "update", "retro-fx", "--json"]);
          expect(previewRes.code).toBe(7);
          const reviewId = (JSON.parse(previewRes.stdout).confirm.data as { reviewId?: string }).reviewId;
          expect(reviewId).toBeTruthy();
          const updateRes = await runAsync({ home: marketHome, env: marketEnv }, ["skill", "update", "retro-fx", "--review-id", reviewId!, "--yes", "--json"]);
          expect(updateRes.code).toBe(0);
          const listedAfter = JSON.parse((await runAsync({ home: marketHome, env: marketEnv }, ["skill", "list", "--json"])).stdout).result.data.skills as { name: string; scope: string; mode?: string; displayVersion?: string }[];
          expect(listedAfter.find((each) => each.scope === "global" && each.name === "retro-fx")).toMatchObject({ mode: "on-demand", displayVersion: "2.0.0" });
        } finally {
          await runAsync({ home: marketHome, env: marketEnv }, ["stop", "--no-start"]);
        }
      } finally {
        marketServer.close();
        marketServer.closeAllConnections();
      }
      expect(inGame("skill", "enable", "retro-fx", "--no-enabled", "--yes").code).toBe(0);
      expect(JSON.parse(inGame("skill", "list", "--json").stdout).result.data.skills.find((each: { name: string }) => each.name === "retro-fx")).toMatchObject({ on: false, off: "turned-off" });
      expect(inGame("skill", "enable", "retro-fx", "--enabled", "--yes").code).toBe(0);
      expect(there("skill", "enable", "retro-fx", "--global", "--no-enabled", "--yes").code).toBe(0);
      expect(JSON.parse(inGame("skill", "list", "--json").stdout).result.data.skills.find((each: { name: string }) => each.name === "retro-fx")).toMatchObject({ on: false, off: "disabled" });
      expect(there("skill", "enable", "retro-fx", "--global", "--enabled", "--yes").code).toBe(0);
      expect(JSON.parse(inGame("skill", "list", "--json").stdout).result.data.skills.find((each: { name: string }) => each.name === "retro-fx")).toMatchObject({ on: true });
      expect(JSON.parse(inGame("skill", "show", "retro-fx", "--file", "shot.png", "--json").stdout).result.data.image).toMatch(/^data:image\/png;base64,/);
      expect(inGame("skill", "move", "retro-fx", "--to", "project", "--yes").code).toBe(0);
      expect(existsSync(path.join(gameDir, ".agents", "skills", "retro-fx", "SKILL.md"))).toBe(true);
      const everywhereAfterMove = JSON.parse(there("skill", "list", "--everywhere", "--json").stdout).result.data.projects as {
        root: string;
        skills: { name: string; scope: string; cover?: string; coverVersion?: string }[];
      }[];
      expect(everywhereAfterMove.find((each) => realpathSync(each.root) === realpathSync(gameDir))?.skills).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "retro-fx", scope: "project", cover: "cover.png", coverVersion: expect.stringMatching(/^\d+-\d+$/) })]),
      );

      // Skill Studio & Plugin Studio CLI e2e: new --kind skill, project skill, skill check/dev/mode/lab/studio, plugin studio.
      const studioCreated = JSON.parse(there("new", "--kind", "skill", "--json").stdout).result.data as { root: string; kind: string };
      expect(studioCreated.kind).toBe("skill");
      expect(realpathSync(path.dirname(studioCreated.root))).toBe(realpathSync(path.join(pluginHome, "skill-projects")));
      expect(JSON.parse(there("project", "list", "--skills", "--json").stdout).result.data.projects).toMatchObject([{ kind: "skill", skill: true, skillInfo: { name: "my-skill" } }]);
      const inStudio = (...args: string[]) => run({ home: pluginHome, cwd: studioCreated.root }, args);
      writeFileSync(path.join(studioCreated.root, "skills", "my-skill", "README.md"), "# My Skill\n\nGuide.\n");
      writeFileSync(path.join(studioCreated.root, "skills", "my-skill", "README.zh-CN.md"), " \n");
      expect(JSON.parse(inStudio("project", "skill", "--json").stdout).result.data.studio.skills[0]).toMatchObject({
        name: "my-skill",
        linked: false,
        readableReadmes: ["README.md"],
      });
      expect(inStudio("skill", "check", "skills").code).toBe(0);
      expect(inStudio("skill", "dev", "skills", "--yes").code).toBe(0);
      expect(there("skill", "mode", "my-skill", "on-demand").code).toBe(0);
      expect(JSON.parse(inStudio("project", "skill", "--json").stdout).result.data.studio.skills[0]).toMatchObject({ name: "my-skill", linked: true, mode: "on-demand" });
      expect(inStudio("skill", "lab", "--action", "reset").code).toBe(0);
      // Promote project Skill `retro-fx` into a standalone Skill Studio and fork plugin `spark` into a Plugin Studio.
      const promoted = JSON.parse(inGame("skill", "studio", "retro-fx", "--scope", "project", "--action", "move", "--json").stdout).result.data as { root: string; linked: boolean };
      expect(promoted.linked).toBe(true);
      expect(existsSync(path.join(promoted.root, "skills", "retro-fx", "SKILL.md"))).toBe(true);
      // Moving a dev-linked Skill into a game project is refused cleanly via the CLI too.
      expect(inGame("skill", "move", "retro-fx", "--to", "project", "--yes").code).not.toBe(0);
      const pluginStudio = JSON.parse(there("plugin", "studio", "spark", "--action", "fork", "--name", "spark-studio", "--json").stdout).result.data as { root: string; name: string; linked: boolean };
      expect(pluginStudio).toMatchObject({ name: "spark-studio", linked: false });
      expect(
        JSON.parse(there("project", "list", "--plugins", "--json").stdout).result.data.projects.find((project: { pluginInfo?: { name?: string } }) => project.pluginInfo?.name === "spark-studio"),
      ).toMatchObject({ pluginInfo: { name: "spark-studio", linkScope: "none" } });
      // Link Studio-only first: runnable inside Studio, invisible outside Studio, never in catalog.json or external MCP, visible in in-chat MCP!
      expect(run({ home: pluginHome, cwd: pluginStudio.root }, ["plugin", "dev", "plugin", "--studio", "--yes"]).code).toBe(0);
      expect(run({ home: pluginHome, cwd: pluginStudio.root }, ["spark-studio", "ping"])).toMatchObject({ code: 0, stdout: "pong" });
      expect(there("spark-studio", "ping").code).not.toBe(0);
      const diskCatalog = JSON.parse(readFileSync(path.join(pluginHome, "catalog.json"), "utf8")) as { entries: { name: string }[] };
      expect(diskCatalog.entries.some((e) => e.name === "spark_studio_ping")).toBe(false);
      // External `omg mcp --all` MUST NOT expose Studio-only plugin tools; in-chat `OMG_CHAT` MCP inside Studio DOES!
      const mcpList = (cwd: string, envExtra: Record<string, string>, allFlag = false): string[] => {
        const input = [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "test-mcp" } } }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        ].join("\n") + "\n";
        const res = run({ home: pluginHome, cwd, env: envExtra, input }, allFlag ? ["mcp", "--all"] : ["mcp"]);
        const lines = res.stdout.trim().split("\n").map((line) => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } });
        return lines.find((msg) => msg.id === 2)?.result?.tools?.map((tool) => tool.name) ?? [];
      };
      expect(mcpList(pluginStudio.root, {}, true)).not.toContain("spark_studio_ping");
      expect(mcpList(pluginStudio.root, { OMG_CHAT: "chatstudio1" }, false)).toContain("spark_studio_ping");
      expect(mcpList(pluginHome, { OMG_CHAT: "chatother1" }, false)).not.toContain("spark_studio_ping");
      // `plugin lab` & `plugin logs` work end-to-end through the Rust CLI.
      expect(JSON.parse(run({ home: pluginHome, cwd: pluginStudio.root }, ["plugin", "lab", "--json"]).stdout).result.data.target).toMatchObject({ mode: "fixture", hasGame: true });
      expect(run({ home: pluginHome, cwd: pluginStudio.root }, ["plugin", "lab", "--action", "reset", "--fixture", "empty", "--yes"]).code).toBe(0);
      expect(run({ home: pluginHome, cwd: pluginStudio.root }, ["plugin", "logs", "spark-studio"]).code).toBe(0);
      // Promoting to global makes it available everywhere.
      expect(run({ home: pluginHome, cwd: pluginStudio.root }, ["plugin", "dev", "plugin", "--yes"]).code).toBe(0);
      expect(
        JSON.parse(there("project", "list", "--plugins", "--json").stdout).result.data.projects.find((project: { pluginInfo?: { name?: string } }) => project.pluginInfo?.name === "spark-studio"),
      ).toMatchObject({ pluginInfo: { name: "spark-studio", linkScope: "global" } });
      expect(there("spark-studio", "ping")).toMatchObject({ code: 0, stdout: "pong" });
    } finally {
      there("stop", "--no-start");
    }
  });

  test("omg doctor says what this computer lacks, and bundles a report without tokens", async () => {
    const doctorHome = path.join(home, "doctor-home");
    const plugin = path.join(doctorHome, "needs-tool");
    mkdirSync(plugin, { recursive: true });
    writeFileSync(path.join(plugin, "omg-plugin.json"), JSON.stringify({ name: "needs-tool", version: "0.1.0", description: "Starts a program this computer hasn't got", programs: { "omg-nothere": { about: "get it from example.com", find: ["omg-test-nothere"] } }, entries: "entries.mjs" }));
    writeFileSync(path.join(plugin, "entries.mjs"), 'export default [{ name: "go", summary: "Go", risk: "read", async run() { return "went"; } }];\n');
    const env = { OMG_CLAUDE: path.join(doctorHome, "no-claude"), OMG_CODEX: path.join(doctorHome, "no-codex"), OMG_PI: path.join(doctorHome, "no-pi"), OMG_BROWSER: path.join(doctorHome, "no-browser"), OMG_TEST_ENTRIES: "" };
    const there = (...args: string[]) => run({ home: doctorHome, env }, args);
    try {
      expect(there("plugin", "add", plugin, "--yes").code).toBe(0);
      const report = there("doctor");
      expect(report.code).toBe(0);
      expect(report.stdout.split("\n")).toEqual([
        expect.stringMatching(/^✓ Engine: \S+ on \w+-\w+ \(Node [\d.]+\); its data is in /),
        "✗ Agents: none is on this computer, so chats can't start",
        expect.stringMatching(/^  Claude Code: .+$/),
        expect.stringMatching(/^  Codex: .+$/),
        expect.stringMatching(/^  Antigravity CLI: .+$/),
        expect.stringMatching(/^  OpenCode: .+$/),
        `! Playtests: OMG_BROWSER is ${env.OMG_BROWSER}, which isn't there`,
        "  Point OMG_BROWSER at a Chrome or Chromium, or unset it.",
        "! Plugin needs-tool: 0.1.0; omg-nothere isn't on this computer, so the entries that start it fail",
        "  omg-nothere: get it from example.com",
        "✓ Local network: phones on the same network reach this computer at 127.0.0.1",
        "✓ Account: not signed in; only sharing and publishing need it (omg account login)",
        "✓ Updates: running from a source checkout; updates are for installed copies",
        "",
        "3 things to look at.",
      ]);
      // Each check also says which sentence it is, for a page to word in its own language.
      const checks = JSON.parse(there("doctor", "--json").stdout).result.data.checks as { name: string; code?: string; values?: Record<string, string> }[];
      expect(checks.map((check) => [check.name, check.code])).toEqual([
        ["Engine", "engine"],
        ["Agents", "agents.none"],
        ["Playtests", "playtests.missing"],
        ["Plugin needs-tool", "plugin.missing"],
        ["Local network", "lan.ok"],
        ["Account", "account.out"],
        ["Updates", "updates.source"],
      ]);
      expect(checks.find((check) => check.code === "plugin.missing")?.values).toEqual({ version: "0.1.0", programs: "omg-nothere" });
      // omg chat agents: the same, with how to get each; Pi comes with OhMyGame, so it has no command.
      expect(there("chat", "agents").stdout.split("\n")).toEqual([
        "pi           OhMyGame  not installed",
        expect.stringMatching(/^claude {7}Claude Code  not installed: .+install/),
        expect.stringMatching(/^codex {8}Codex  not installed: .+codex/),
        expect.stringMatching(/^antigravity {2}Antigravity CLI  not installed: curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash$/),
        expect.stringMatching(/^opencode {5}OpenCode  not installed: .+install/),
      ]);
      // The bundle: the report, the log and the settings, with the engine's token and anything like a key taken out.
      const token = JSON.parse(readFileSync(path.join(doctorHome, "run/endpoint.json"), "utf8")).token as string;
      writeFileSync(path.join(doctorHome, "run/engine.log"), `started with ${token}\nfetch failed: Authorization: Bearer abcdefghijklmnopqrstuv\nhttps://x.test/a?token=secretvalue123&page=2\n`, { flag: "a" });
      const bundled = there("doctor", "--bundle", "report");
      expect(bundled).toMatchObject({ code: 0, stdout: expect.stringContaining(`Wrote ${path.join(doctorHome, "report.zip")}: this report, the engine's log, and the settings`) });
      const unpacked = path.join(doctorHome, "unpacked");
      expect((await unzip(readFileSync(path.join(doctorHome, "report.zip")), unpacked, { maxFiles: 10, maxBytes: 10_000_000 })).sort()).toEqual(["doctor.txt", "engine.log", "settings.txt"]);
      const log = readFileSync(path.join(unpacked, "engine.log"), "utf8");
      expect(log).toContain("started with [removed]\nfetch failed: Authorization: Bearer [removed]\nhttps://x.test/a?token=[removed]&page=2");
      expect(log).not.toContain(token);
      expect(readFileSync(path.join(unpacked, "settings.txt"), "utf8")).toContain("projects.folder = (unset)");
      expect(there("doctor", "--bundle", "report.zip")).toMatchObject({ code: 2, stderr: expect.stringContaining("report.zip is already there; give another name.") });
      // The settings page downloads the same zip.
      const endpoint = JSON.parse(readFileSync(path.join(doctorHome, "run/endpoint.json"), "utf8")) as { url: string; token: string };
      const download = await fetch(`${endpoint.url}/v1/doctor-bundle`, { headers: { authorization: `Bearer ${endpoint.token}` } });
      expect([download.status, download.headers.get("content-type"), download.headers.get("content-disposition")]).toEqual([200, "application/zip", expect.stringMatching(/^attachment; filename="ohmygame-diagnostics-\d{4}-\d\d-\d\d\.zip"; filename\*=UTF-8''ohmygame-diagnostics-\d{4}-\d\d-\d\d\.zip$/)]);
      const downloaded = path.join(doctorHome, "downloaded");
      expect((await unzip(Buffer.from(await download.arrayBuffer()), downloaded, { maxFiles: 10, maxBytes: 10_000_000 })).sort()).toEqual(["doctor.txt", "engine.log", "settings.txt"]);
      expect(readFileSync(path.join(downloaded, "engine.log"), "utf8")).not.toContain(token);
      expect((await fetch(`${endpoint.url}/v1/doctor-bundle`)).status).toBe(401);

      // Claude Code there but signed out, as `claude auth status` says: doctor and omg chat agents give what to run.
      there("stop", "--no-start");
      const claude = path.join(doctorHome, "claude");
      writeProgram(claude, path.join(root, "test/fixtures/fake-claude.ts"));
      const signedOut = (...args: string[]) =>
        run(
          {
            home: doctorHome,
            env: {
              ...env,
              OMG_CLAUDE: claude,
              FAKE_CLAUDE_SIGNED_OUT: "1",
              CLAUDE_CONFIG_DIR: doctorHome,
              ANTHROPIC_API_KEY: "",
              ANTHROPIC_AUTH_TOKEN: "",
              CLAUDE_CODE_USE_BEDROCK: "",
              CLAUDE_CODE_USE_VERTEX: "",
              CLAUDE_CODE_USE_FOUNDRY: "",
            },
          },
          args,
        );
      expect(signedOut("doctor").stdout.split("\n").slice(1, 5)).toEqual([
        "✗ Agents: Claude Code isn't signed in, so chats can't start",
        "  Sign in to Claude Code in a terminal, or sign in to OhMyGame to use its models.",
        "  Claude Code: claude auth login",
        "  omg account login",
      ]);
      expect(signedOut("chat", "agents").stdout.split("\n").find((line) => line.startsWith("claude"))).toBe("claude       Claude Code  2.9.0 (Claude Code)  (new chats)  not signed in: claude auth login");
    } finally {
      there("stop", "--no-start");
    }
  }, 60_000);

  test.runIf(process.platform === "win32")("a file another program holds open: writing, renaming and deleting it say so, and it's left as it was", async () => {
    expect(omg("new", "locked-files").code).toBe(0);
    const game = path.join(home, "locked-files");
    const locked = path.join(game, "locked.txt");
    writeFileSync(locked, "kept");
    // Opened for reading, shared for reading only, as some editors do.
    const holder = spawn("powershell", ["-NoProfile", "-Command", `$h = [IO.File]::Open('${locked}', 'Open', 'Read', 'Read'); 'ready'; Start-Sleep 60`]);
    try {
      await new Promise<void>((resolve) => holder.stdout.on("data", (data: Buffer) => data.toString().includes("ready") && resolve()));
      const inUse = "locked.txt is open in another program. Close it there, then try again.";
      for (const args of [["file", "write", "locked.txt", "--content", "edited"], ["file", "rename", "locked.txt", "renamed.txt"], ["file", "delete", "locked.txt"]])
        expect(run({ home, cwd: game }, [...args, "--yes"])).toMatchObject({ code: 1, stderr: expect.stringContaining(inUse) });
      expect(readFileSync(locked, "utf8")).toBe("kept");
    } finally {
      holder.kill();
    }
  });

  test.runIf(process.platform === "win32")("omg chat agents can run an npm-style wrapper with a stale PATH", () => {
    const there = path.join(home, "stale-path");
    mkdirSync(there);
    const claude = path.join(there, "claude.cmd");
    writeFileSync(claude, '@echo off\r\nwhere.exe where.exe >nul 2>&1 || exit /b 33\r\nif "%~1"=="--version" (echo 1.2.3 registry fixture) else (echo {"loggedIn":true})\r\n');
    const options = { home: there, env: { PATH: there, OMG_CLAUDE: claude, OMG_CODEX: path.join(there, "no-codex") } };
    try {
      const result = run(options, ["chat", "agents", "--json"]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).result.data.agents).toContainEqual(expect.objectContaining({ name: "claude", installed: true, program: claude, version: "1.2.3 registry fixture" }));
    } finally {
      run(options, ["stop", "--no-start"]);
    }
  });

  test("omg device pair shows a QR code and a code; omg device list lists none until one pairs", () => {
    const paired = omg("device", "pair");
    expect(paired).toMatchObject({ code: 0, stdout: expect.stringMatching(/█[\s\S]*open http:\/\/127\.0\.0\.1:\d+\/pair and type [2-9A-Z]{4}-[2-9A-Z]{4}\./) });
    expect(omg("device", "list").stdout).toBe("No paired devices. `omg device pair` pairs a phone.");
  });

  test("telemetry.enabled controls usage data and crash reports end-to-end across CLI and engine", async () => {
    const captured: { url: string; body: string }[] = [];
    const receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        captured.push({ url: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"status":1}');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
    const { port } = receiver.address() as { port: number };
    const own = path.join(home, "telemetry-e2e");
    const games = path.join(own, "games");
    mkdirSync(games, { recursive: true });
    const env = {
      OMG_POSTHOG_KEY: "phc_cli_test",
      OMG_POSTHOG_HOST: `http://127.0.0.1:${port}`,
      OMG_SENTRY_DSN: `http://pubkey@127.0.0.1:${port}/42`,
    };
    const options = { home: own, cwd: games, env };
    try {
      const status = JSON.parse(run(options, ["status", "--json"]).stdout).result.data;
      expect(status.telemetry).toMatchObject({
        enabled: true,
        configured: { analytics: true, crashes: true },
        posthogKey: "phc_cli_test",
        posthogHost: `http://127.0.0.1:${port}`,
        sentryDsn: `http://pubkey@127.0.0.1:${port}/42`,
      });
      expect(status.telemetry.deviceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(run(options, ["new", "secret-project-name"]).code).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const events = captured
        .filter((entry) => entry.url === "/capture/")
        .map((entry) => JSON.parse(entry.body) as { event: string; distinct_id: string; properties: Record<string, unknown> });
      expect(events.map((entry) => entry.event)).toContain("app_active");
      expect(events.map((entry) => entry.event)).toContain("project_created");
      expect(JSON.stringify(events)).not.toContain("secret-project-name");

      // Turning telemetry off stops all further capture immediately and hides endpoints from status.
      expect(run(options, ["config", "set", "telemetry.enabled", "off"]).code).toBe(0);
      const beforeCount = captured.length;
      const offStatus = JSON.parse(run(options, ["status", "--json"]).stdout).result.data;
      expect(offStatus.telemetry).toEqual({ enabled: false, configured: { analytics: true, crashes: true } });
      expect(run(options, ["new", "second-project"]).code).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(captured.length).toBe(beforeCount);

      // DO_NOT_TRACK=1 disables telemetry even when telemetry.enabled is unset.
      expect(run(options, ["stop", "--no-start"]).code).toBe(0);
      expect(run(options, ["config", "unset", "telemetry.enabled"]).code).toBe(0);
      expect(run(options, ["stop", "--no-start"]).code).toBe(0);
      const dnt = JSON.parse(run({ ...options, env: { ...env, DO_NOT_TRACK: "1" } }, ["status", "--json"]).stdout).result.data;
      expect(dnt.telemetry).toEqual({ enabled: false, envDisabled: true, configured: { analytics: true, crashes: true } });
    } finally {
      run(options, ["stop", "--no-start"]);
      await new Promise<void>((resolve) => receiver.close(() => resolve()));
    }
  });

  // Windows won't delete a folder a program works in, and keeps it busy a moment after that program exits.
  test("a stopped engine leaves its home free to delete at once", () => {
    for (let round = 0; round < 3; round++) {
      const own = path.join(home, `own-home-${round}`);
      const env = process.platform === "win32" && round > 0 ? { HOME: path.join(own, "profile") } : undefined;
      if (env && round === 2) mkdirSync(env.HOME, { recursive: true });
      const options = { home: own, cwd: os.tmpdir(), env };
      expect(run(options, ["status"]).code).toBe(0);
      expect(run(options, ["stop", "--no-start"]).code).toBe(0);
      rmSync(own, { recursive: true });
      expect(existsSync(own)).toBe(false);
    }
  });

  test("a stopped engine starts again on the next command", () => {
    const before = JSON.parse(readFileSync(path.join(home, "run/endpoint.json"), "utf8")).pid;
    expect(omg("stop")).toMatchObject({ code: 0, stdout: "Stopping the engine." });
    const status = omg("status", "--json");
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout).result.data.pid).not.toBe(before);
  });

  test("plugin add and skill add pass through GitHub rate-limit errors with omg github login", async () => {
    const gh = createServer((_req, res) => res.writeHead(403, { "x-ratelimit-remaining": "0" }).end('{"message":"API rate limit exceeded"}'));
    await new Promise<void>((r) => gh.listen(0, "127.0.0.1", r));
    const ghOrigin = `http://127.0.0.1:${(gh.address() as { port: number }).port}`;
    const rlHome = path.join(home, "github-rate-limit-e2e");
    mkdirSync(rlHome, { recursive: true });
    const opts = { home: rlHome, env: { OMG_GITHUB_API: ghOrigin, OMG_SKILLS_URL: "off", OMG_PLUGINS_URL: "off" } };
    try {
      for (const cmd of [["plugin", "add", "maker/demo", "--json"], ["skill", "add", "acme/skills", "--json"]] as const) {
        const res = await runAsync(opts, [...cmd]);
        expect(res.code).not.toBe(0);
        expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, error: { code: "unavailable", reason: "github_rate_limit", next: "omg github login", retryable: true } });
      }
    } finally {
      await runAsync(opts, ["stop", "--no-start"]);
      gh.close();
    }
  }, 60_000);
});

describe("installed as `bun run package` lays it out", () => {
  test("omg finds the bundled engine, its Node and the built-in defaults from its real location", () => {
    // bin/omg linked from elsewhere, lib/omg/node, lib/omg/engine/{main.mjs,defaults.json}; no Node on the PATH.
    const installed = path.join(home, "package");
    const engine = path.join(installed, "lib/omg/engine");
    mkdirSync(path.join(engine, "node_modules"), { recursive: true });
    mkdirSync(path.join(installed, "bin"));
    mkdirSync(path.join(home, "link"));
    execFileSync("bun", ["build", path.join(root, "packages/engine/src/main.ts"), "--target=node", "--format=esm", "--external", "playwright-core", "--outfile", path.join(engine, "main.mjs")], { stdio: "ignore" });
    symlinkSync(realpathSync(path.join(root, "packages/engine/node_modules/playwright-core")), path.join(engine, "node_modules/playwright-core"), "junction");
    writeFileSync(path.join(engine, "defaults.json"), JSON.stringify({ "cloud.url": "https://cloud.example.test", "projects.folder": "/ignored" }));
    // The built-in templates with their libraries in them, and no node_modules to take Phaser from.
    cpSync(path.join(root, "packages/engine/src/project/templates"), path.join(engine, "templates"), { recursive: true });
    mkdirSync(path.join(engine, "templates/phaser/vendor"), { recursive: true });
    copyFileSync(path.join(root, "packages/engine/node_modules/phaser/dist/phaser.esm.min.js"), path.join(engine, "templates/phaser/vendor/phaser.js"));
    // As install.sh lays it out, bin/omg linked from elsewhere; install.ps1 puts bin itself on the PATH.
    const windows = process.platform === "win32";
    const exe = windows ? ".exe" : "";
    copyFileSync(binary, path.join(installed, `bin/omg${exe}`));
    if (windows) copyFileSync(process.execPath, path.join(installed, "lib/omg/node.exe"));
    else symlinkSync(process.execPath, path.join(installed, "lib/omg/node"));
    const omgFile = windows ? path.join(installed, "bin/omg.exe") : path.join(home, "link/omg");
    if (!windows) symlinkSync(path.join(installed, "bin/omg"), omgFile);
    writeFileSync(path.join(installed, "lib/omg/VERSION"), "0.1.0\n");
    // Where `omg update` looks: a folder here, with a newer version than the installed one.
    const release = path.join(home, "release");
    mkdirSync(release);
    writeFileSync(path.join(release, `omg-${process.platform}-${process.arch}.version`), "9.9.9\n");

    const own = { home: path.join(home, "package-home"), env: { OMG_NODE: "", OMG_ENGINE: "", OMG_CLOUD_URL: "", OMG_DOWNLOAD_URL: release, PATH: windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32") : "/usr/bin:/bin" } };
    const omgThere = (...args: string[]) => {
      const result = spawnSync(omgFile, args, { cwd: home, encoding: "utf8", env: { ...process.env, OMG_HOME: own.home, NO_COLOR: "1", OMG_LAN_ADDRESS: "127.0.0.1", ...own.env }, timeout: 30_000 });
      return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
    };
    try {
      const status = omgThere("status", "--json");
      expect(status).toMatchObject({ code: 0 });
      const pid = JSON.parse(status.stdout).result.data.pid;
      if (windows) expect(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).Path`], { encoding: "utf8" }).trim().toLowerCase()).toBe(path.join(installed, "lib/omg/node.exe").toLowerCase());
      else expect(execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" })).toMatch(new RegExp(`^${path.join(installed, "lib/omg/node")} --disable-warning=ExperimentalWarning ${path.join(engine, "main.mjs")} serve`));
      expect(omgThere("config", "list").stdout).toContain("cloud.url = https://cloud.example.test  (default)\nauth.url = (unset)");
      // A package can't set where projects go: unset, it is Games in the home folder on every platform. It stays without
      // a `value`, which beta.5.15's move-over reads to bring its own projects folder over.
      expect(omgThere("config", "list").stdout).toContain(`projects.folder = (unset: ${path.join(os.homedir(), "Games")})`);
      expect(JSON.parse(omgThere("config", "get", "projects.folder", "--json").stdout).result.data).toEqual({ key: "projects.folder", from: "unset", fallback: path.join(os.homedir(), "Games") });
      expect(omgThere("config", "set", "cloud.url", "https://mine.example.test").stdout).toBe("cloud.url = https://mine.example.test");
      expect(omgThere("config", "get", "cloud.url").stdout).toBe("https://mine.example.test");
      expect(omgThere("config", "unset", "cloud.url").stdout).toBe("cloud.url back to its default, https://cloud.example.test");
      expect(omgThere("update", "--check").stdout).toBe("omg 9.9.9 is available (this is 0.1.0). `omg update` installs it.");
      expect(omgThere("status").stdout).toContain("omg 9.9.9 is available: omg update");
      // A plugin's template takes the Phaser a built-in template carries.
      expect(omgThere("plugin", "add", path.join(root, "plugins/tiled"), "--yes").code).toBe(0);
      expect(omgThere("new", "level", "--template", "tiled/phaser").code).toBe(0);
      expect(readFileSync(path.join(home, "level/vendor/phaser.js"))).toEqual(readFileSync(path.join(engine, "templates/phaser/vendor/phaser.js")));
      // One made for a newer OhMyGame than this package doesn't install, and says what to run.
      const later = path.join(home, "later");
      mkdirSync(later);
      writeFileSync(path.join(later, "omg-plugin.json"), JSON.stringify({ name: "later", version: "0.1.0", minAppVersion: "9.0.0", description: "Needs OhMyGame 9" }));
      const refused = omgThere("plugin", "add", later, "--yes");
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toContain("later needs OhMyGame 9.0.0 or newer; this is 0.1.0. Update OhMyGame first.");
      expect(refused.stderr).toContain("omg update");

      // A packaged install missing its bundled Node refuses to fall back to system `node` on PATH (e.g. mid-update).
      const incomplete = path.join(home, "incomplete-installed");
      mkdirSync(path.join(incomplete, "bin"), { recursive: true });
      mkdirSync(path.join(incomplete, "lib/omg/engine"), { recursive: true });
      const incompleteOmg = path.join(incomplete, windows ? "bin/omg.exe" : "bin/omg");
      copyFileSync(path.join(installed, windows ? "bin/omg.exe" : "bin/omg"), incompleteOmg);
      writeFileSync(path.join(incomplete, "lib/omg/engine/main.mjs"), "// bundle\n");
      const withSystemNode = spawnSync(incompleteOmg, ["status"], {
        cwd: home,
        encoding: "utf8",
        env: { ...process.env, OMG_HOME: path.join(home, "incomplete-home"), NO_COLOR: "1", OMG_LAN_ADDRESS: "127.0.0.1", ...own.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${own.env.PATH}` },
        timeout: 30_000,
      });
      expect(withSystemNode.status).toBe(3);
      expect(withSystemNode.stderr).toContain("bundled runtime is missing or still updating");
    } finally {
      omgThere("stop", "--no-start");
    }
  }, 60_000);
});

describe("generating", () => {
  let genHome: string;
  let game: string;
  // Codex Image and Antigravity Image through stand-ins for their CLIs.
  const withCodex = (...args: string[]) => run({ home: genHome, cwd: game, env: { OMG_CODEX: path.join(genHome, "codex"), OMG_ANTIGRAVITY: path.join(genHome, "agy"), HOME: genHome, USERPROFILE: genHome } }, args);

  beforeAll(() => {
    genHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-gen-")));
    game = path.join(genHome, "game");
    mkdirSync(game);
    writeProgram(path.join(genHome, "codex"), path.join(root, "test/fixtures/fake-codex.ts"));
    writeProgram(path.join(genHome, "agy"), path.join(root, "test/fixtures/fake-agy.ts"));
  });

  afterAll(() => {
    withCodex("stop", "--no-start");
    rmSync(genHome, { recursive: true, force: true, maxRetries: 20 });
  });

  test("models lists Next's own; --model picks one; the canvas runs its nodes", () => {
    const outside = withCodex("gen", "image", "a cat");
    expect(outside.code).toBe(1);
    expect(outside.stderr).toContain("next: omg init");
    expect(withCodex("init")).toMatchObject({ code: 0, stdout: "Made game a project." });
    expect(withCodex("gen", "image", "--help").stdout).toContain("Risk: paid");
    const models = withCodex("models", "image");
    expect(models.stdout).toMatch(/^  codex\/codex-image  Codex Image  \(default\)  \[ratios: .+?; images: <=8\]$/m);
    expect(models.stdout).toMatch(/^  antigravity\/antigravity-image  Antigravity Image  \[ratios: .+?; images: <=8\]$/m);
    expect(models.stdout).not.toContain("codex-cli/");
    expect(withCodex("gen", "image", "a ship", "--model", "codex/codex-image")).toMatchObject({ stderr: "", stdout: expect.stringMatching(/^Drew it with Codex Image:\n\.ohmygame\/media\/codex\/codex-.+\.png: 1 × 1 PNG, transparent background\.$/) });
    expect(withCodex("gen", "image", "a sunset", "--model", "antigravity/antigravity-image", "--aspect-ratio", "16:9")).toMatchObject({ stderr: "", stdout: expect.stringMatching(/^Drew it with Antigravity Image:\n\.ohmygame\/media\/antigravity\/antigravity-.+\.png: 64 × 36 PNG, no transparency\.$/) });
    expect(withCodex("project", "models", "image", "off")).toMatchObject({ code: 0, stdout: expect.stringMatching(/^image: off$/m) });
    expect(withCodex("models", "image").stdout).toContain("image: (off for this project)");
    expect(withCodex("gen", "image", "a ship")).toMatchObject({ code: 3, stderr: expect.stringContaining("Image generation is turned off") });
    const fromChat = run({ home: genHome, cwd: game, env: { OMG_CHAT: "abc123" } }, ["gen", "image", "a ship", "--model", "missing/model"]);
    expect(fromChat.stderr).toMatch(/No image model missing\/model.*\[job [a-f0-9-]{36}\]/);
    expect(withCodex("gen", "image", "a ship", "--model", "codex/codex-image").code).toBe(0);
    expect(withCodex("project", "models", "image", "--clear").code).toBe(0);

    // The canvas: Next writes it and runs its nodes.
    const edits = [
      { op: "add", type: "text", id: "brief", data: { text: "A red ship." } },
      { op: "add", type: "image", id: "ship", data: { prompt: "pixel art", model: { provider: "codex-cli", id: "codex-image" } } },
      { op: "connect", from: "brief", to: "ship" },
      { op: "add", type: "image", id: "wreck", data: { prompt: "the ship, wrecked", model: { provider: "codex-cli", id: "codex-image" } } },
      { op: "connect", from: "ship", to: "wreck" },
    ];
    expect(withCodex("canvas", "edit", "--input", JSON.stringify({ edits })).code).toBe(0);
    const jobCount = () => readdirSync(path.join(game, ".ohmygame/jobs")).filter((name) => name.endsWith(".json")).length;
    const beforeCanvasGen = jobCount();
    const firstShip = withCodex("canvas", "gen", "ship", "--yes").stdout;
    expect(firstShip).toMatch(/^ship: \.ohmygame\/media\/codex\/codex-.+\.png$/);
    expect(jobCount()).toBe(beforeCanvasGen + 1);
    // Several at once: ship reuses its matching output while wreck runs against it; --force runs fresh.
    const batchOut = withCodex("canvas", "gen", "wreck", "ship", "--yes").stdout;
    expect(batchOut).toMatch(/^wreck: \.ohmygame\/media\/codex\/codex-.+\.png\nship: \.ohmygame\/media\/codex\/codex-.+\.png$/);
    expect(batchOut.split("\n")[1]).toBe(firstShip);
    expect(jobCount()).toBe(beforeCanvasGen + 2);
    const forcedShip = withCodex("canvas", "gen", "ship", "--force", "--yes").stdout;
    expect(forcedShip).toMatch(/^ship: \.ohmygame\/media\/codex\/codex-.+\.png$/);
    expect(jobCount()).toBe(beforeCanvasGen + 3);
    expect(withCodex("canvas", "edit", "--input", JSON.stringify({ edits: [{ op: "add", type: "image", id: "sky", data: { prompt: "a dusk sky", model: { provider: "antigravity", id: "antigravity-image" }, params: { aspectRatio: "16:9" } } }] })).code).toBe(0);
    expect(withCodex("canvas", "gen", "sky", "--yes").stdout).toMatch(/^sky: \.ohmygame\/media\/antigravity\/antigravity-.+\.png$/);
    const read = withCodex("canvas", "read").stdout;
    expect(read).toContain("ship");
    expect(read).toContain("brief");

    // Video generation flags (--videos, --audios) and schema-projected model caps cross the Rust CLI <-> engine boundary.
    const clipsPlugin = path.join(genHome, "clips-plugin");
    mkdirSync(clipsPlugin);
    writeFileSync(path.join(clipsPlugin, "omg-plugin.json"), JSON.stringify({ name: "clips", version: "1.0.0", description: "Video test plugin", entries: "./entries.mjs" }));
    writeFileSync(
      path.join(clipsPlugin, "entries.mjs"),
      `export default [{
        name: "video", summary: "Make a clip", risk: "paid", scope: "project", provides: "video", positional: ["prompt"],
        input: {
          type: "object",
          properties: {
            prompt: { type: "string", minLength: 1 },
            model: { enum: ["omni", "frames"], default: "omni" },
            images: { type: "array", items: { type: "string" }, maxItems: 9 },
          },
          allOf: [{
            if: { properties: { model: { const: "omni" } } },
            then: { properties: { videos: { type: "array", items: { type: "string" }, maxItems: 3 }, audios: { type: "array", items: { type: "string" }, maxItems: 2 } } },
          }],
          required: ["prompt"],
        },
        run: async (input, host) => {
          await host.save("clip.mp4", "mp4");
          return { text: "Filmed", data: { videos: input.videos ?? [], audios: input.audios ?? [] } };
        },
      }];`,
    );
    expect(withCodex("plugin", "add", clipsPlugin, "--yes").code).toBe(0);
    const videoModelsJson = withCodex("models", "video", "--json");
    expect(videoModelsJson.code).toBe(0);
    const videoList = (JSON.parse(videoModelsJson.stdout) as { result: { data: { media: { models: { name: string; settings: Record<string, unknown>; maxVideos?: number; maxAudios?: number }[] }[] } } }).result.data.media[0]!.models;
    expect(videoList.find((m) => m.name === "clips/omni")).toMatchObject({ settings: {}, maxVideos: 3, maxAudios: 2 });
    expect(videoList.find((m) => m.name === "clips/frames")).toMatchObject({ settings: {}, maxVideos: 0, maxAudios: 0 });
    writeFileSync(path.join(game, "clip-ref.mp4"), "mp4");
    writeFileSync(path.join(game, "beat.mp3"), "mp3");
    const genVideo = withCodex("gen", "video", "sync beat", "--model", "clips/omni", "--videos", "clip-ref.mp4", "--audios", "beat.mp3", "--yes", "--json");
    expect(genVideo.code).toBe(0);
    expect((JSON.parse(genVideo.stdout) as { result: { data: unknown } }).result.data).toMatchObject({ videos: ["clip-ref.mp4"], audios: ["beat.mp3"] });
    const rejected = withCodex("gen", "video", "sync beat", "--model", "clips/frames", "--videos", "clip-ref.mp4", "--yes");
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("clips/frames takes no videos.");
  });

  test("custom providers: keyless local discovery and openai-images reference edits work through omg", async () => {
    const seen: { path: string; multipart: boolean; hasMask: boolean; auth?: string }[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks);
      if (req.url === "/v1/models") {
        seen.push({ path: req.url, multipart: false, hasMask: false, auth: req.headers.authorization });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data:
              req.headers.authorization === "Bearer newapi-key"
                ? [
                    { id: "gpt-5.4", supported_endpoint_types: ["openai"] },
                    { id: "claude-only", supported_endpoint_types: ["anthropic"] },
                    { id: "bytedance-seed/seed-audio-1-5", supported_endpoint_types: ["audio-generation"] },
                  ]
                : [{ id: "llama3.2:latest" }],
          }),
        );
        return;
      }
      const multipart = (req.headers["content-type"] ?? "").startsWith("multipart/form-data");
      const text = raw.toString("latin1");
      seen.push({ path: req.url ?? "", multipart, hasMask: multipart && text.includes('name="mask"'), auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: PIXEL }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const editGame = path.join(genHome, "custom-edit-game");
    mkdirSync(editGame);
    try {
      expect(run({ home: genHome, cwd: editGame }, ["init"]).code).toBe(0);
      writeFileSync(path.join(editGame, "ref.png"), Buffer.from(PIXEL, "base64"));
      writeFileSync(path.join(editGame, "mask.png"), Buffer.from(PIXEL, "base64"));

      // Keyless local provider (Ollama) discovers models with no Authorization header.
      const addedLocal = await runAsync({ home: genHome }, ["provider", "add", "Ollama", url]);
      expect(addedLocal).toMatchObject({ code: 0, stdout: expect.stringContaining("Added Ollama (ollama): 1 model, llama3.2:latest") });
      expect(seen.at(-1)).toEqual({ path: "/v1/models", multipart: false, hasMask: false, auth: undefined });

      // Custom openai-images provider routes text-only to /images/generations and --images + mask to multipart /images/edits.
      const addedImg = await runAsync({ home: genHome }, ["provider", "add", "Edit Lab", url, "img-1", "--api", "openai-images", "--key", "lab-key"]);
      expect(addedImg).toMatchObject({ code: 0, stdout: expect.stringContaining("Added Edit Lab (edit-lab)") });

      const gen = await runAsync({ home: genHome, cwd: editGame }, ["gen", "image", "a star", "--model", "edit-lab/img-1", "--aspect-ratio", "16:9", "--yes"]);
      expect(gen).toMatchObject({ code: 0, stdout: expect.stringContaining("Drew it with Edit Lab img-1:") });
      expect(seen.at(-1)).toEqual({ path: "/v1/images/generations", multipart: false, hasMask: false, auth: "Bearer lab-key" });

      const edit = await runAsync({ home: genHome, cwd: editGame }, ["gen", "image", "paint blue", "--model", "edit-lab/img-1", "--images", "ref.png", "--options", '{"mask":"mask.png"}', "--yes"]);
      expect(edit).toMatchObject({ code: 0, stdout: expect.stringContaining("Drew it with Edit Lab img-1:") });
      expect(seen.at(-1)).toEqual({ path: "/v1/images/edits", multipart: true, hasMask: true, auth: "Bearer lab-key" });

      // NewAPI relay auto-discovery keeps dedicated audio models out of Pi and wires alternate language endpoints.
      const addedRelay = await runAsync({ home: genHome }, ["provider", "add", "NewAPI Relay", url, "--key", "newapi-key"]);
      expect(addedRelay.code).toBe(0);
      const piRelayModels = JSON.parse(readFileSync(path.join(genHome, "pi", "models.json"), "utf8")).providers["newapi-relay"].models as {
        id: string;
        api?: string;
        baseUrl?: string;
      }[];
      expect(piRelayModels.map((m) => m.id)).toEqual(["gpt-5.4", "claude-only"]);
      expect(piRelayModels.find((m) => m.id === "claude-only")).toMatchObject({ api: "anthropic-messages", baseUrl: url.replace(/\/v1$/, "") });

      expect(withCodex("provider", "remove", "newapi-relay").code).toBe(0);
      expect(withCodex("provider", "remove", "ollama").code).toBe(0);
      expect(withCodex("provider", "remove", "edit-lab").code).toBe(0);
    } finally {
      server.close();
      rmSync(editGame, { recursive: true, force: true });
    }
  });
});

describe("omg mcp", () => {
  const openChildren: ReturnType<typeof spawn>[] = [];
  afterEach(async () => {
    while (openChildren.length) {
      const child = openChildren.pop()!;
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin?.end();
        await new Promise((resolve) => child.once("exit", resolve));
      }
    }
  });

  async function session(env: Record<string, string> = {}, args = ["mcp"]) {
    const child = spawn(binary, args, {
      cwd: home,
      env: { ...process.env, OMG_HOME: home, OMG_TEST_ENTRIES: "1", OMG_NODE: process.execPath, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    openChildren.push(child);
    const waiting = new Map<number, (value: Record<string, any>) => void>();
    const notifications: string[] = [];
    createInterface({ input: child.stdout! }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === undefined && typeof message.method === "string") notifications.push(message.method);
      waiting.get(message.id)?.(message);
    });
    let id = 0;
    const request = (method: string, params: unknown = {}) =>
      new Promise<Record<string, any>>((resolve) => {
        waiting.set(++id, resolve);
        child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const callTool = async (name: string, args: unknown = {}) => (await request("tools/call", { name, arguments: args })).result;
    return { child, request, callTool, notifications };
  }

  test("lists the catalog as tools and calls them", async () => {
    const { child, request, callTool, notifications } = await session();
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.result.serverInfo.name).toBe("ohmygame");
    expect(init.result.capabilities.tools.listChanged).toBe(true);
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const { tools } = (await request("tools/list")).result;
    const names = tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["status", "test_echo", "test_publish", "job_wait", "gen_image"]));
    // Not what only a person does, a key to set, a model (`gen_image` reaches those), or removed browser entries.
    for (const name of ["stop", "account_login", "chat_send", "config_set", "provider_key", "codex_image", "antigravity_image", "browser_open", "browser_look", "browser_act", "browser_input", "browser_clear", "browser_state"]) expect(names).not.toContain(name);
    expect(tools.find((tool: { name: string }) => tool.name === "test_publish").inputSchema.properties.yes.type).toBe("boolean");
    // Previewed write entries (such as plugin_add) expose yes: true in MCP too: without yes they preview, with yes they run.
    const pluginAddTool = tools.find((tool: { name: string }) => tool.name === "plugin_add");
    expect(pluginAddTool.inputSchema.properties.yes.type).toBe("boolean");
    expect(pluginAddTool.description).toContain("previews unless yes: true");
    const spriteFolder = path.join(root, "plugins/pixel-sprites");
    const addPreview = await callTool("plugin_add", { source: spriteFolder });
    expect(addPreview.isError).toBeUndefined();
    expect(addPreview.content[0].text).toMatch(/^Preview only, nothing was done:/);
    // Confirming with yes: true installs the plugin, exposes its commands as MCP tools, and removing it notifies tools/list_changed.
    const added = await callTool("plugin_add", { source: spriteFolder, yes: true });
    expect(added.isError).toBeUndefined();
    expect(notifications).toContain("notifications/tools/list_changed");
    const mcpNames = (await request("tools/list")).result.tools.map((tool: { name: string }) => tool.name) as string[];
    expect(mcpNames).toEqual(expect.arrayContaining(["pixel_sprites_search", "pixel_sprites_add"]));
    // Codex plugin instructions advertise the exact MCP tool names exposed by Rust `omg mcp` (including hyphen-to-underscore names).
    const mcpGame = path.join(home, "mcp-plugin-game");
    mkdirSync(path.join(mcpGame, ".ohmygame", "chats"), { recursive: true });
    writeFileSync(path.join(mcpGame, "ohmygame.json"), JSON.stringify({ plugins: ["pixel-sprites"] }));
    writeFileSync(path.join(mcpGame, ".ohmygame", "chats", "codex001.jsonl"), `${JSON.stringify({ meta: { id: "codex001", agent: "codex", title: "", createdAt: "2026-12-19T00:00:00Z" } })}\n`);
    const codexInstr = run({ home, cwd: mcpGame }, ["chat", "instructions", "--chat", "codex001"]);
    expect(codexInstr.code).toBe(0);
    const advertised = /Project plugins: pixel-sprites \(([^—)]+)/.exec(codexInstr.stdout)?.[1]?.split(",").map((name) => name.trim()).filter(Boolean) ?? [];
    expect(advertised).toEqual(expect.arrayContaining(["pixel_sprites_search", "pixel_sprites_add"]));
    for (const tool of advertised) expect(mcpNames).toContain(tool);
    expect(codexInstr.stdout).toContain("ohmygame MCP tools (`plugin_list` for all plugins, `panels` for open plugin panels)");
    expect(mcpNames).toEqual(expect.arrayContaining(["plugin_list", "panels", "skill_show"]));
    // Numeric JSON Schema enum flags (scale: [1, 4, 8]) render their choices in --help and reject out-of-range values.
    expect(omg("pixel-sprites", "add", "--help")).toMatchObject({ code: 0, stdout: expect.stringContaining("--scale <1|4|8>") });
    expect(omg("pixel-sprites", "add", "1", "--scale", "2")).toMatchObject({ code: 2, stderr: expect.stringContaining("1, 4, 8") });
    notifications.length = 0;
    expect((await callTool("plugin_remove", { name: "pixel-sprites" })).isError).toBeUndefined();
    expect(notifications).toContain("notifications/tools/list_changed");
    expect((await request("tools/list")).result.tools.map((tool: { name: string }) => tool.name)).not.toContain("pixel_sprites_search");

    expect(await callTool("test_echo", { message: "hi", times: 2 })).toMatchObject({ content: [{ type: "text", text: "hi\nhi" }], structuredContent: { input: { message: "hi" } } });
    const preview = await callTool("test_publish", { title: "Moon" });
    expect(preview.isError).toBeUndefined();
    expect(preview.content[0].text).toMatch(/^Preview only, nothing was done: Would publish “Moon” publicly\./);
    expect(preview.structuredContent).toEqual({ title: "Moon" });
    expect((await callTool("test_publish", { title: "Moon", yes: true })).content[0].text).toContain("Published");

    const invalid = await callTool("test_echo", { message: "x", times: 9 });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("/times");
    expect(invalid.content[0].text).toContain("Next: check the tool's input schema");
    expect((await callTool("test_fail", { code: "auth_required" })).content[0].text).toContain("Next: ask the person to run `omg account login`");
    expect(await callTool("chat_send", { chat: "x", message: "hi" })).toMatchObject({ isError: true, content: [{ text: "Unknown tool chat_send" }] });
    expect(await callTool("nope")).toMatchObject({ isError: true, content: [{ text: "Unknown tool nope" }] });
    expect((await callTool("job_get", { job_id: "missing" })).isError).toBe(true);
    child.stdin!.end();
    await new Promise((resolve) => child.once("exit", resolve));
  });

  test("--all gives every command, also what only a person does", async () => {
    const { child, request } = await session({}, ["mcp", "--all"]);
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const tools = (await request("tools/list")).result.tools as { name: string; inputSchema: unknown }[];
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["status", "account_login", "chat_send", "config_set", "provider_key"]));
    expect(names).not.toContain("codex_image");
    expect(names).not.toContain("antigravity_image");
    // Every advertised MCP tool schema must stay RE2-compatible (no lookarounds/backreferences).
    for (const tool of tools) expect(schemaPatternProblem(tool.inputSchema), `tool ${tool.name}`).toBeUndefined();
    child.stdin!.end();
    await new Promise((resolve) => child.once("exit", resolve));
  });

  test("OMG_WAIT sets how long a call waits before it gives a job id, as a chat sets it for Codex", async () => {
    const { child, request, callTool } = await session({ OMG_WAIT: "1" });
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const { tools } = (await request("tools/list")).result;
    expect(tools.find((tool: { name: string }) => tool.name === "job_wait").description).toBe(
      "Wait up to 1 seconds for one or more jobs to finish and return their results; pass job_id for one job or job_ids for several parallel jobs in one call.",
    );
    expect((await callTool("test_slow", { ms: 400, yes: true })).content[0].text).toContain("Done after 400 ms");
    const first = (await callTool("test_slow", { ms: 3200, yes: true })).content[0].text as string;
    const second = (await callTool("test_slow", { ms: 3200, yes: true })).content[0].text as string;
    const firstId = /^Still running as job ([A-Za-z0-9_-]+)/.exec(first)?.[1];
    const secondId = /^Still running as job ([A-Za-z0-9_-]+)/.exec(second)?.[1];
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    // Both jobs are still running when the batch wait starts; one shared 1s wait returns running status without per-job legacy hints.
    const pending = await callTool("job_wait", { job_ids: [firstId, secondId] });
    expect(pending.isError).toBeUndefined();
    expect(pending.content[0].text).toContain("Still running: call job_wait with");
    expect(pending.content[0].text).not.toContain('{"job_id":');
    const stillIds = (pending.structuredContent.jobs as { id: string; status: string }[])
      .filter((job) => job.status === "running")
      .map((job) => job.id);
    expect(stillIds.length).toBeGreaterThan(0);
    // Keep polling via job_ids until every job finishes, verifying even a 1-item job_ids call keeps structuredContent.jobs.
    let remaining = stillIds;
    let sawSingleBatch = false;
    for (let attempt = 0; attempt < 6 && remaining.length > 0; attempt++) {
      if (remaining.length === 1) sawSingleBatch = true;
      const next = await callTool("job_wait", { job_ids: remaining });
      expect(next.isError).toBeUndefined();
      expect(Array.isArray(next.structuredContent.jobs)).toBe(true);
      remaining = (next.structuredContent.jobs as { id: string; status: string }[])
        .filter((job) => job.status === "running")
        .map((job) => job.id);
    }
    expect(remaining).toEqual([]);
    // Explicitly confirm single-element job_ids keeps the batch shape.
    if (!sawSingleBatch) {
      const single = await callTool("job_wait", { job_ids: [secondId] });
      expect(single.structuredContent.jobs).toEqual([expect.objectContaining({ id: secondId, status: "done" })]);
    }
    child.stdin!.end();
    await new Promise((resolve) => child.once("exit", resolve));
  }, 30_000);

  test("Settings › MCP Server: the clients that called are listed by name; mcp.server off refuses them, not a chat's agents", async () => {
    const { child, request, callTool } = await session();
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Zed Agent", version: "1" } });
    await callTool("test_echo", { message: "a" });
    await callTool("test_echo", { message: "b" });
    const listed = JSON.parse(run({ home }, ["mcp-clients", "--json"]).stdout).result.data;
    expect(listed).toMatchObject({
      enabled: true,
      connect: { args: ["mcp"] },
      cli: { command: expect.any(String), onPath: expect.any(Boolean) },
      setup: ["omg setup claude", "omg setup codex"],
      clients: [{ name: "Zed Agent", calls: 2 }, { name: "test" }],
    });
    expect(listed.cli.command).toBe(listed.connect.command);
    expect(run({ home }, ["mcp-clients"]).stdout).toMatch(/^OhMyGame's MCP server is on\.\nConnect Claude Code or Codex: omg setup claude, omg setup codex\.\nAny other MCP client: .+ mcp/);
    expect(run({ home }, ["config", "set", "mcp.server", "off"]).code).toBe(0);
    const refused = await callTool("test_echo", { message: "c" });
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("OhMyGame's MCP server is turned off on this computer") }] });
    expect(JSON.parse(run({ home }, ["mcp-clients", "--json"]).stdout).result.data.clients[0].calls).toBe(2);
    // A chat's own agent (OMG_CHAT) still gets through, and preview intent stays read-only across CLI and MCP.
    const inChat = await session({ OMG_CHAT: "abc123" });
    const inChatInit = await inChat.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "1" } });
    expect(inChatInit.result.instructions).toContain("chat's approval rules still apply");
    expect((await inChat.callTool("test_echo", { message: "d" })).isError).toBeUndefined();

    // CLI without --yes inside OMG_CHAT exits 7 with preview text and chat-aware next hint.
    const cliPreview = run({ home, env: { OMG_CHAT: "abc123" } }, ["test", "publish", "Moon"]);
    expect(cliPreview.code).toBe(7);
    expect(cliPreview.stdout).toContain("Would publish “Moon” publicly.");
    expect(cliPreview.stderr).toContain("approval rules still apply");

    // MCP without yes or with yes: false returns structured preview without running or prompting.
    const inChatTools = (await inChat.request("tools/list")).result.tools as { name: string; inputSchema: { properties: Record<string, { description: string }> } }[];
    expect(inChatTools.find((tool) => tool.name === "test_publish")?.inputSchema.properties.yes?.description).toContain("omit or pass false to preview only");
    for (const args of [{ title: "Moon" }, { title: "Moon", yes: false }]) {
      const mcpPreview = await inChat.callTool("test_publish", args);
      expect(mcpPreview.isError).toBeUndefined();
      expect(mcpPreview.content[0].text).toMatch(/^Preview only, nothing was done: Would publish “Moon” publicly\./);
      expect(mcpPreview.content[0].text).toContain("chat's approval rules still apply");
      expect(mcpPreview.structuredContent).toEqual({ title: "Moon" });
    }
    const spriteFolder = path.join(root, "plugins/pixel-sprites");
    const addPreview = await inChat.callTool("plugin_add", { source: spriteFolder, yes: false });
    expect(addPreview.isError).toBeUndefined();
    expect(addPreview.content[0].text).toMatch(/^Preview only, nothing was done:/);
    expect(addPreview.structuredContent).toMatchObject({ name: "pixel-sprites" });
    expect(omg("plugin", "list").stdout).not.toContain("pixel-sprites");

    // Passing yes: true inside OMG_CHAT still routes through chat approval (refused when no active chat approves).
    const refusedPublish = await inChat.callTool("test_publish", { title: "Moon", yes: true });
    expect(refusedPublish.isError).toBe(true);
    expect(refusedPublish.content[0].text).toContain("No chat abc123");
    expect(refusedPublish.content[0].text).not.toContain("Published");

    expect(run({ home }, ["config", "set", "mcp.server", "on"]).code).toBe(0);
    expect(JSON.parse(run({ home }, ["mcp-clients", "--json"]).stdout).result.data.clients.map((client: { name: string }) => client.name)).toEqual(["Zed Agent", "test"]);
    for (const each of [child, inChat.child]) {
      each.stdin!.end();
      await new Promise((resolve) => each.once("exit", resolve));
    }
  }, 30_000);

  test("Rust CLI and MCP stream >10 MiB JSON replies cleanly and do not duplicate validation issues", async () => {
    const bigHome = path.join(home, "big-reply-home");
    const bigPlugin = path.join(bigHome, "big-plugin");
    mkdirSync(bigPlugin, { recursive: true });
    writeFileSync(path.join(bigPlugin, "omg-plugin.json"), JSON.stringify({ name: "bigreply", version: "1.0.0", description: "Large response test plugin", entries: "./entries.mjs" }));
    writeFileSync(
      path.join(bigPlugin, "entries.mjs"),
      `export default [{
        name: "blob", summary: "Return an 11 MiB JSON payload", risk: "read", scope: "global",
        input: { type: "object", properties: {}, additionalProperties: false },
        run: async () => ({ text: "big", data: { blob: "x".repeat(11 * 1024 * 1024) } }),
      }];`,
    );
    try {
      expect(run({ home: bigHome, cwd: bigHome }, ["plugin", "add", bigPlugin, "--yes"]).code).toBe(0);
      // 1. CLI --json parses an >10 MiB response without ureq's into_string 10 MiB failure.
      const cliBig = await runAsync({ home: bigHome, cwd: bigHome }, ["bigreply", "blob", "--json"]);
      expect(cliBig.code).toBe(0);
      expect(JSON.parse(cliBig.stdout).result.data.blob.length).toBe(11 * 1024 * 1024);

      // 2. MCP tools/call handles the same >10 MiB payload and does not duplicate validation issues.
      const mcp = await session({ OMG_HOME: bigHome });
      try {
        await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "big-test", version: "1" } });
        const mcpBig = await mcp.callTool("bigreply_blob", {});
        expect(mcpBig.isError).toBeUndefined();
        expect(mcpBig.structuredContent.blob.length).toBe(11 * 1024 * 1024);

        const invalid = await mcp.callTool("jobs", { limit: 201 });
        expect(invalid.isError).toBe(true);
        const text = invalid.content[0].text as string;
        expect(text.match(/limit/g)?.length).toBe(1);
      } finally {
        mcp.child.stdin!.end();
        await new Promise((resolve) => mcp.child.once("exit", resolve));
      }
    } finally {
      run({ home: bigHome }, ["stop", "--no-start"]);
    }
  }, 60_000);

  test("omg release notes returns bundled highlights, respects --since/--limit/--details, and stays off default MCP tools", async () => {
    const notes = omg("release", "notes", "--limit", "1");
    expect(notes.code).toBe(0);
    expect(notes.stdout).toContain("OhMyGame ");

    const range = omg("release", "notes", "--since", "0.0.0-beta.6", "--limit", "6", "--json");
    expect(range.code).toBe(0);
    const parsed = JSON.parse(range.stdout) as {
      result: {
        data: {
          currentVersion: string;
          installed: boolean;
          releases: {
            version: string;
            highlights: { en: string; "zh-CN"?: string }[];
            highlightItems?: { title: { en: string; "zh-CN"?: string }; body: { en: string; "zh-CN"?: string } }[];
            notes?: string;
            notesZhCN?: string;
          }[];
        };
      };
    };
    expect(parsed.result.data.installed).toBe(false);
    expect(parsed.result.data.releases.length).toBeGreaterThanOrEqual(1);
    for (const entry of parsed.result.data.releases) {
      expect(Array.isArray(entry.highlights)).toBe(true);
      expect(Array.isArray(entry.highlightItems)).toBe(true);
      expect(entry.notes).toBeUndefined();
      expect(entry.notesZhCN).toBeUndefined();
      for (const item of entry.highlightItems ?? []) {
        expect(item.title.en).toBeTruthy();
        expect(item.title["zh-CN"]).toBeTruthy();
        expect(item.body.en).toBeTruthy();
        expect(item.body["zh-CN"]).toBeTruthy();
      }
    }

    const detailed = omg("release", "notes", "--limit", "1", "--details", "--json");
    expect(detailed.code).toBe(0);
    const detailedData = JSON.parse(detailed.stdout) as { result: { data: { releases: { notes?: string; notesZhCN?: string }[] } } };
    expect(detailedData.result.data.releases[0]!.notes).toBeTruthy();
    expect(detailedData.result.data.releases[0]!.notesZhCN).toBeTruthy();

    expect(omg("release", "notes", "--since", "bad-version")).toMatchObject({ code: 2, stderr: expect.stringContaining("Invalid version") });
    expect(omg("release", "notes", "--help")).toMatchObject({ code: 0, stdout: expect.stringContaining("--include-available") });

    // End-to-end Rust CLI -> engine `--include-available` hydrates a known newer version's release-notes.json.
    const updateFeed = path.join(home, "release-notes-feed");
    mkdirSync(updateFeed, { recursive: true });
    writeFileSync(path.join(updateFeed, `${packageName()}.version`), "99.0.0\n");
    writeFileSync(
      path.join(updateFeed, "release-notes.json"),
      JSON.stringify({
        version: 2,
        appVersion: "99.0.0",
        releases: [
          {
            version: "99.0.0",
            date: "2026-12-30",
            highlightItems: [{ title: { en: "Future release", "zh-CN": "未来版本" }, body: { en: "Preview notes before updating.", "zh-CN": "更新前预览日志。" } }],
            notes: "### Added\n- Pre-install notes from feed \x1b[31msafe\x1b[0m.",
            notesZhCN: "### 新增\n- 更新前可读日志。",
          },
        ],
      }),
    );
    expect(omg("config", "set", "update.url", updateFeed).code).toBe(0);
    try {
      expect(omg("update", "--check").code).toBe(0);
      const localOnly = JSON.parse(omg("release", "notes", "--limit", "2", "--details", "--json").stdout) as {
        result: { data: { releases: { version: string }[] } };
      };
      expect(localOnly.result.data.releases.some((r) => r.version === "99.0.0")).toBe(false);

      const withAvailableJson = JSON.parse(omg("release", "notes", "--limit", "2", "--details", "--include-available", "--json").stdout) as {
        result: { data: { releases: { version: string; notes?: string; notesZhCN?: string }[] } };
      };
      expect(withAvailableJson.result.data.releases[0]).toMatchObject({
        version: "99.0.0",
        notes: expect.stringContaining("Pre-install notes from feed"),
        notesZhCN: expect.stringContaining("更新前可读日志"),
      });

      const withAvailableText = omg("release", "notes", "--limit", "1", "--details", "--include-available");
      expect(withAvailableText.code).toBe(0);
      expect(withAvailableText.stdout).toContain("OhMyGame 99.0.0");
      expect(withAvailableText.stdout).toContain("Pre-install notes from feed safe.");
      expect(withAvailableText.stdout).not.toContain("\x1b");
    } finally {
      omg("config", "unset", "update.url");
    }

    // `agents: false`: excluded from default MCP tools/list.
    const mcp = await session({ OMG_HOME: home });
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "notes-test", version: "1" } });
      const listed = (await mcp.request("tools/list", {})) as { result: { tools: { name: string }[] } };
      expect(listed.result.tools.some((tool) => tool.name === "release_notes")).toBe(false);
    } finally {
      mcp.child.stdin!.end();
      await new Promise((resolve) => mcp.child.once("exit", resolve));
    }
  });

  test("chat_delegate and chat_delegates are exposed in default MCP while human-only chat commands stay hidden", async () => {
    const dir = path.join(home, "delegate-cli-hub");
    expect(omg("new", dir).code).toBe(0);
    const inHub = (...args: string[]) => run({ home, cwd: dir }, args);

    // Outside a chat, chat_delegate fails cleanly with guidance; chat_delegates succeeds with compact discovery.
    const outside = inHub("chat", "delegate", "--project", dir, "--text", "hi");
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain("active chat turn");

    const listed = inHub("chat", "delegates", "--agents", "--json");
    expect(listed.code, listed.stderr).toBe(0);
    const parsed = JSON.parse(listed.stdout) as { result: { data: { delegates: unknown[]; availableAgents: { id: string; ready: boolean }[] } } };
    expect(parsed.result.data.delegates).toEqual([]);
    expect(Array.isArray(parsed.result.data.availableAgents)).toBe(true);

    // Default MCP exposes chat_delegate and chat_delegates, while keeping chat_send / chat_answer / chat_mode hidden.
    const mcp = await session({ OMG_HOME: home, OMG_CWD: dir });
    try {
      await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "delegate-test", version: "1" } });
      const tools = (await mcp.request("tools/list", {})) as { result: { tools: { name: string }[] } };
      const names = new Set(tools.result.tools.map((tool) => tool.name));
      expect(names.has("chat_delegate")).toBe(true);
      expect(names.has("chat_delegates")).toBe(true);
      expect(names.has("chat_send")).toBe(false);
      expect(names.has("chat_answer")).toBe(false);
      expect(names.has("chat_mode")).toBe(false);
      expect(names.has("github_star")).toBe(false);
    } finally {
      mcp.child.stdin!.end();
      await new Promise((resolve) => mcp.child.once("exit", resolve));
    }
  });

  test("github star previews publicly, stars via OAuth or local gh CLI, and degrades cleanly when unavailable", async () => {
    const starHome = mkdtempSync(path.join(home, "github-star-"));
    const bin = path.join(starHome, "bin");
    const emptyBin = path.join(starHome, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const ghLog = path.join(starHome, "gh-args.json");
    writeProgram(
      path.join(bin, "gh"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ args: process.argv.slice(2), promptDisabled: process.env.GH_PROMPT_DISABLED }));\n`,
    );
    const github = await startFakeGitHub("Octo", [{ access_token: "gho_valid" }], 0);
    const baseEnv = {
      OMG_GITHUB_API: github.origin,
      OMG_GITHUB_LOGIN: github.origin,
      OMG_KEYCHAIN: "file",
      OMG_PATH_PROBE: "1",
    };
    try {
      // 1. Public entry requires --yes confirmation first.
      const preview = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star"]);
      expect(preview).toMatchObject({ code: 7, stdout: expect.stringContaining("WhiteTowerAI/ohmygame") });

      // 2. Signed-in OhMyGame GitHub OAuth stars via REST API directly without invoking gh.
      expect((await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "login"])).code).toBe(0);
      const viaOauth = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star", "--yes", "--json"]);
      expect(viaOauth.code, viaOauth.stderr).toBe(0);
      expect(JSON.parse(viaOauth.stdout)).toMatchObject({
        result: { data: { starred: true, via: "oauth", url: "https://github.com/WhiteTowerAI/ohmygame" } },
      });
      expect(github.starred.has("whitetowerai/ohmygame")).toBe(true);
      expect(existsSync(ghLog)).toBe(false);

      // 3. Revoked OAuth returns browser fallback without silently switching to a different gh CLI login.
      github.revoke();
      const revoked = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star", "--yes", "--json"]);
      expect(revoked.code, revoked.stderr).toBe(0);
      expect(JSON.parse(revoked.stdout)).toMatchObject({
        result: { data: { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" } },
      });
      expect(existsSync(ghLog)).toBe(false);

      // 4. Signed out from OhMyGame GitHub: falls back to local `gh api --hostname github.com -X PUT user/starred/WhiteTowerAI/ohmygame` with prompting disabled.
      const viaGh = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star", "--yes", "--json"]);
      expect(viaGh.code, viaGh.stderr).toBe(0);
      expect(JSON.parse(viaGh.stdout)).toMatchObject({
        result: { data: { starred: true, via: "gh", url: "https://github.com/WhiteTowerAI/ohmygame" } },
      });
      expect(JSON.parse(readFileSync(ghLog, "utf8"))).toEqual({
        args: ["api", "--hostname", "github.com", "-X", "PUT", "user/starred/WhiteTowerAI/ohmygame"],
        promptDisabled: "1",
      });

      // 5. Corrupt or locked/unreadable stored OhMyGame GitHub credential does not silently fall through to ambient gh CLI.
      rmSync(ghLog, { force: true });
      const credFile = path.join(starHome, "github.json");
      writeFileSync(credFile, "{corrupt", { mode: 0o600 });
      const corruptOauth = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star", "--yes", "--json"]);
      expect(corruptOauth.code, corruptOauth.stderr).toBe(0);
      expect(JSON.parse(corruptOauth.stdout)).toMatchObject({
        result: { data: { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" } },
      });
      expect(existsSync(ghLog)).toBe(false);

      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        writeFileSync(credFile, JSON.stringify({ token: "gho_locked", login: "Octo" }), { mode: 0o600 });
        chmodSync(credFile, 0o000);
        try {
          const lockedOauth = await runAsync({ home: starHome, env: { ...baseEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}` } }, ["github", "star", "--yes", "--json"]);
          expect(lockedOauth.code, lockedOauth.stderr).toBe(0);
          expect(JSON.parse(lockedOauth.stdout)).toMatchObject({
            result: { data: { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" } },
          });
          expect(existsSync(ghLog)).toBe(false);
        } finally {
          chmodSync(credFile, 0o600);
        }
      }
      rmSync(credFile, { force: true });

      // 6. Neither OAuth nor gh on PATH: degrades gracefully with browser URL.
      run({ home: starHome }, ["stop"]);
      const noGh = await runAsync({ home: starHome, env: { ...baseEnv, PATH: emptyBin } }, ["github", "star", "--yes", "--json"]);
      expect(noGh.code, noGh.stderr).toBe(0);
      expect(JSON.parse(noGh.stdout)).toMatchObject({
        result: { data: { starred: false, url: "https://github.com/WhiteTowerAI/ohmygame" } },
      });
    } finally {
      run({ home: starHome }, ["stop"]);
      await github.close();
      rmSync(starHome, { recursive: true, force: true });
    }
  });

  test("omg init refuses internal Skill Studio sandboxes and omg new --from strips quotes and cleans up failed destinations", () => {
    const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-cli-import-")));
    try {
      const sandbox = path.join(work, "studio", "sandbox");
      mkdirSync(sandbox, { recursive: true });
      writeFileSync(path.join(sandbox, "ohmygame.json"), JSON.stringify({ sandbox: true }));
      const sandboxInit = run({ home, cwd: sandbox }, ["init", "--json"]);
      expect(sandboxInit.code).toBe(2);

      const src = path.join(work, "source-game");
      mkdirSync(src);
      writeFileSync(path.join(src, "index.html"), "<title>CLI Import</title>");
      const dst = path.join(work, "imported-game");
      const imported = run({ home, cwd: work }, ["new", `"${dst}"`, "--from", `"${src}"`, "--json"]);
      expect(imported.code, imported.stderr).toBe(0);
      expect(existsSync(path.join(dst, "index.html"))).toBe(true);

      const failedDst = path.join(work, "failed-game");
      const failed = run({ home, cwd: work }, ["new", failedDst, "--from", path.join(work, "does-not-exist.zip")]);
      expect(failed.code).not.toBe(0);
      expect(existsSync(failedDst)).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
