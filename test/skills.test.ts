// Skills: the ones agents get in a project and outside one, and installing them from a folder, a zip, the market and
// GitHub (skills/library.ts, install.ts, market.ts, module.ts).
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SKILL_CATEGORY_IDS } from "../packages/protocol/src/index.ts";
import { rankLocalSkillReadmes, rankMarketSkillReadmes } from "../packages/protocol/src/index.ts";
import { EngineClient } from "../packages/client/src/index.ts";
import { chatModule, fakeDriver, githubModule, previewModule, projectModule, skillsModule, startEngine, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";
import { TAR } from "../packages/engine/src/core/process.ts";
import { readCommitTree } from "../packages/engine/src/github/commit.ts";
import { hashSkillFolder, install as installSkills } from "../packages/engine/src/skills/install.ts";
import { readSkill, sameSkillFolder, sessionSkills, stageSkills } from "../packages/engine/src/skills/library.ts";
import { readMarket, trustedSkillKeys } from "../packages/engine/src/skills/market.ts";
import { publish as publishToGitHub } from "../packages/engine/src/skills/publish.ts";
import { linkIfAllowed } from "./fakes.ts";
import { startFakeGitHub } from "./fixtures/fake-github.ts";

let temp: string;
let home: string;
let game: string;
let engine: RunningEngine;

const skill = (folder: string, name: string, front: string) => {
  mkdirSync(path.join(folder, name), { recursive: true });
  writeFileSync(path.join(folder, name, "SKILL.md"), `---\n${front}\n---\nDo it.\n`);
};

beforeEach(async () => {
  temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-skills-")));
  home = path.join(temp, "home");
  game = path.join(temp, "game");
  mkdirSync(game);
  engine = await startEngine({ home, modules: [projectModule(), skillsModule(), githubModule()] });
});

afterEach(async () => {
  await engine.close();
  server?.close();
  server = undefined;
  for (const name of ["OMG_SKILLS_URL", "OMG_SKILLS_KEYS", "OMG_GITHUB_API", "OMG_GITHUB_LOGIN"]) delete process.env[name];
  rmSync(temp, { recursive: true, force: true, maxRetries: 20 });
});

let server: Server | undefined;
/** A web server answering `routes` by path; returns its address. */
async function serve(routes: Record<string, { status?: number; body?: Buffer | string; location?: string; contentType?: string }>): Promise<string> {
  server = createServer((request, response) => {
    const route = routes[request.url!.split("?")[0]!];
    if (!route) return void response.writeHead(404).end();
    const headers: Record<string, string> = {};
    if (route.location) headers.location = route.location;
    if (route.contentType) headers["content-type"] = route.contentType;
    response.writeHead(route.status ?? 200, headers).end(route.body ?? "");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });
const add = (input: Record<string, unknown>, cwd = game) => client(cwd).run("skill_add", input, { yes: true });

const list = async (cwd: string) => {
  const result = await new EngineClient({ url: engine.url, token: engine.token, cwd }).run("skill_list");
  return {
    text: result.text,
    skills: (
      result.data as {
        skills: {
          name: string;
          scope: string;
          on: boolean;
          off?: string;
          agents: string[];
          description: string;
          displayName?: Record<string, string>;
          summary?: Record<string, string>;
          categories?: string[];
        }[];
      }
    ).skills,
  };
};

test("lists OhMyGame's own, the ones for every project and the project's, and which apply there", async () => {
  skill(
    path.join(home, "skills"),
    "hit-feel",
    [
      "name: hit-feel",
      "description: >",
      "  Makes hits feel heavy:",
      "  shake, pause, flash.",
      "metadata: # display fields",
      "  # comments and nested lists under metadata do not drop following keys",
      "  tags:",
      "    - action",
      '  ohmygame-title: "Hit Feel"',
      "  ohmygame-title-zh-CN: 打击感",
      "  ohmygame-description-zh-CN: >",
      "    让每次命中更有份量：",
      "    震屏、顿帧、闪白。",
      "  ohmygame-categories: feel art-style feel",
      '  version: "1.2.0"',
    ].join("\n"),
  );
  skill(path.join(home, "skills"), "pixel", "name: pixel\ndescription: 'Pixel art, the ''proper'' way'");
  skill(path.join(home, "skills"), "muted", 'name: muted\ndescription: "Off in the game"');
  // Not Skills: no SKILL.md name, a hidden folder.
  skill(path.join(home, "skills"), "nameless", "description: none");
  skill(path.join(home, "skills"), ".staging", "name: staging");
  writeFileSync(path.join(game, "ohmygame.json"), JSON.stringify({ skills: { muted: false, pixel: true } }));
  skill(path.join(game, ".agents/skills"), "pixel", "name: pixel\ndescription: This game's pixels");
  skill(path.join(game, ".claude/skills"), "only-claude", "name: only-claude\ndescription: Claude's");

  const inside = await list(path.join(game));
  expect(inside.skills.map(({ name, scope, on, off, agents }) => ({ name, scope, on, ...(off ? { off } : {}), agents: agents.join(" ") }))).toEqual([
    { name: "ohmygame", scope: "builtin", on: true, agents: "claude codex pi" },
    { name: "hit-feel", scope: "global", on: true, agents: "claude codex pi" },
    { name: "muted", scope: "global", on: false, off: "turned-off", agents: "claude codex pi" },
    { name: "pixel", scope: "global", on: false, off: "shadowed", agents: "claude codex pi" },
    { name: "pixel", scope: "project", on: true, agents: "claude codex pi" },
    { name: "only-claude", scope: "project", on: true, agents: "claude" },
  ]);
  expect(inside.skills.find((each) => each.name === "hit-feel")).toMatchObject({
    name: "hit-feel",
    description: "Makes hits feel heavy: shake, pause, flash.",
    displayName: { en: "Hit Feel", "zh-CN": "打击感" },
    summary: { "zh-CN": "让每次命中更有份量： 震屏、顿帧、闪白。" },
    categories: ["feel", "art-style"],
    displayVersion: "1.2.0",
  });
  expect(inside.skills.filter((each) => each.name === "pixel").map((each) => each.description)).toEqual(["Pixel art, the 'proper' way", "This game's pixels"]);
  expect(inside.text).toContain("muted  every project (off here)");
  expect(inside.text).toContain("only-claude  this project, Claude Code only");

  // Outside a project: OhMyGame's and the ones for every project, all on.
  const outside = await list(temp);
  expect(outside.skills.map((each) => `${each.name}:${each.on}`)).toEqual(["ohmygame:true", "hit-feel:true", "muted:true", "pixel:true"]);
});

test("every known project's own, for the Skills page, and one Skill's SKILL.md and files", async () => {
  skill(path.join(home, "skills"), "glow", "name: glow\ndescription: Glows");
  mkdirSync(path.join(home, "skills/glow/assets"));
  writeFileSync(path.join(home, "skills/glow/assets/ref.png"), "png");
  writeFileSync(path.join(home, "skills/glow/.hidden"), "x");
  await client(game).run("project_init", {}, { yes: true });
  skill(path.join(game, ".agents/skills"), "glow", "name: glow\ndescription: This game's glow");
  const other = path.join(temp, "other");
  mkdirSync(other);
  await client(other).run("project_init", {}, { yes: true });

  const listed = (await client(temp).run("skill_list", { everywhere: true })).data as { skills: { name: string; scope: string }[]; projects: { name: string; root: string; skills: { name: string; scope: string }[] }[] };
  expect(listed.skills.map((each) => `${each.scope}:${each.name}`)).toEqual(["builtin:ohmygame", "global:glow"]);
  expect(listed.projects.map((each) => ({ name: each.name, root: each.root, skills: each.skills.map((one) => `${one.scope}:${one.name}`) }))).toEqual([{ name: "game", root: game, skills: ["project:glow"] }]);

  const shown = async (input: Record<string, unknown>, cwd = game) => (await client(cwd).run("skill_show", input)).data as { skill: { scope: string; folder: string }; text: string; files: string[] };
  // The one in effect here is the project's; --scope picks the other.
  expect(await shown({ name: "glow" })).toMatchObject({ skill: { scope: "project" }, text: expect.stringContaining("This game's glow"), files: ["SKILL.md"] });
  expect(await shown({ name: "glow", scope: "global" })).toMatchObject({ skill: { scope: "global" }, files: ["SKILL.md", "assets/ref.png"] });
  expect((await shown({ name: "glow" }, temp)).skill.scope).toBe("global");
  await expect(client().run("skill_show", { name: "nope" })).rejects.toMatchObject({ body: { code: "not_found" } });
  // One of its files: text as text, anything else by its size; only what it lists.
  writeFileSync(path.join(home, "skills/glow/assets/notes.md"), "# Notes");
  expect(await shown({ name: "glow", scope: "global", file: "assets/notes.md" }, temp)).toMatchObject({ text: "# Notes" });
  writeFileSync(path.join(home, "skills/glow/assets/ref.png"), Buffer.from([137, 80, 0, 71]));
  expect(await shown({ name: "glow", scope: "global", file: "assets/ref.png" }, temp)).not.toHaveProperty("text");
  await expect(client(temp).run("skill_show", { name: "glow", file: ".hidden" })).rejects.toMatchObject({ body: { code: "not_found" } });
  await expect(client(temp).run("skill_show", { name: "glow", file: "../../plugins.json" })).rejects.toMatchObject({ body: { code: "not_found" } });
});

describe("installing", () => {
  beforeEach(() => writeFileSync(path.join(game, "ohmygame.json"), "{}\n"));

  test("from a folder: all its Skills or the ones named, for every project or this one; a name there goes only with --replace", async () => {
    const source = path.join(temp, "pack");
    skill(path.join(source, "skills"), "glow", "name: glow\ndescription: Glows");
    skill(path.join(source, "skills"), "shake", "name: shake\ndescription: Shakes");
    writeFileSync(path.join(source, "skills/shake/run.sh"), "echo hi\n");
    const preview = await client().call("skill_add", { source });
    expect(preview).toMatchObject({ ok: false, confirm: expect.anything() });
    expect(JSON.stringify(preview)).toContain("has scripts an agent may run");
    expect((await add({ source })).text).toBe("Installed glow, shake for every project");
    expect(existsSync(path.join(home, "skills/glow/SKILL.md"))).toBe(true);
    await expect(add({ source, names: ["glow"] })).rejects.toMatchObject({ body: { code: "conflict" } });
    writeFileSync(path.join(source, "skills/glow/SKILL.md"), "---\nname: glow\ndescription: Glows brighter\n---\n");
    await add({ source, names: ["glow"], replace: true });
    expect(readFileSync(path.join(home, "skills/glow/SKILL.md"), "utf8")).toContain("brighter");
    await add({ source, names: ["shake"], project: true });
    expect(existsSync(path.join(game, ".agents/skills/shake/run.sh"))).toBe(true);
    const { skills } = (await client().run("skill_list")).data as { skills: { name: string; scope: string; source?: string }[] };
    expect(skills.filter((each) => each.name !== "ohmygame").map(({ name, scope, source: from }) => `${name} ${scope} ${from === source}`)).toEqual(["glow global true", "shake global true", "shake project true"]);
    await expect(add({ source, names: ["nope"] })).rejects.toMatchObject({ body: { code: "not_found", message: expect.stringContaining("it has glow, shake") } });
    // --project needs a project.
    await expect(add({ source, project: true }, temp)).rejects.toMatchObject({ body: { code: "invalid_input" } });

    // Moving: this project's to every project's, refused where one of the name is, then replacing it, with its record.
    await expect(client().run("skill_move", { name: "shake", to: "global" }, { yes: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    await client().run("skill_move", { name: "shake", to: "global", replace: true }, { yes: true });
    expect(existsSync(path.join(game, ".agents/skills/shake"))).toBe(false);
    expect(existsSync(path.join(home, "skills/shake/run.sh"))).toBe(true);
    await client().run("skill_move", { name: "shake", to: "project" }, { yes: true });
    expect(existsSync(path.join(home, "skills/shake"))).toBe(false);
    const moved = (await client().run("skill_list")).data as { skills: { name: string; scope: string; source?: string }[] };
    expect(moved.skills.find((each) => each.name === "shake")).toMatchObject({ scope: "project", source });
    await expect(client(temp).run("skill_move", { name: "shake", to: "global" }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await client().run("skill_move", { name: "shake", to: "global" }, { yes: true });
    await client().run("skill_move", { name: "shake", to: "project" }, { yes: true });

    await client().run("skill_remove", { name: "shake", project: true }, { yes: true });
    expect(existsSync(path.join(game, ".agents/skills/shake"))).toBe(false);
    expect(existsSync(path.join(home, "skills/shake"))).toBe(false);
    await expect(client().run("skill_remove", { name: "ohmygame" }, { yes: true })).rejects.toMatchObject({ body: { code: "not_found" } });

    // A Skill folder whose SKILL.md names none (or has no front matter) is named as that folder and listed afterwards.
    skill(temp, "dash", "description: Dashes");
    expect((await add({ source: path.join(temp, "dash") })).text).toBe("Installed dash for every project");
    mkdirSync(path.join(temp, "hit-feel"), { recursive: true });
    writeFileSync(path.join(temp, "hit-feel/SKILL.md"), "# Hit feel\nShake, pause, flash.\n");
    expect((await add({ source: path.join(temp, "hit-feel") })).text).toBe("Installed hit-feel for every project");
    const afterNameless = await list(temp);
    expect(afterNameless.skills.find((each) => each.name === "dash")).toMatchObject({ scope: "global", description: "Dashes" });
    expect(afterNameless.skills.find((each) => each.name === "hit-feel")).toMatchObject({ scope: "global", description: "" });
  });

  test("from a zip; a Skill with a link in it is refused", async () => {
    const source = path.join(temp, "zipped");
    skill(source, "pixel", "name: pixel\ndescription: Pixels");
    await writeZip(source, [{ path: "pixel/SKILL.md", bytes: readFileSync(path.join(source, "pixel/SKILL.md")).length }], path.join(temp, "pixel.zip"));
    await add({ source: path.join(temp, "pixel.zip") });
    expect(existsSync(path.join(home, "skills/pixel/SKILL.md"))).toBe(true);
    if (!linkIfAllowed("/etc/hosts", path.join(source, "pixel/hosts"))) return;
    await expect(add({ source, replace: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("link") } });
  });

  test("from the market by publisher/name, with the Skills it links to, only as its signature and digest say", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    process.env.OMG_SKILLS_KEYS = JSON.stringify({ "test-1": publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    const packs = path.join(temp, "packs");
    const routes: Record<string, { status?: number; body?: Buffer | string; location?: string; contentType?: string }> = {};
    const entry = async (name: string, links: string[] = [], tamper = false) => {
      skill(path.join(packs, name), name, `name: ${name}\ndescription: The ${name} Skill`);
      await writeZip(path.join(packs, name), [{ path: `${name}/SKILL.md`, bytes: readFileSync(path.join(packs, name, name, "SKILL.md")).length }], path.join(packs, `${name}.zip`));
      const zip = readFileSync(path.join(packs, `${name}.zip`));
      const sha256 = createHash("sha256").update(zip).digest("hex");
      routes[`/skills/packages/${name}.zip`] = { body: tamper ? Buffer.concat([zip, Buffer.from(" ")]) : zip };
      const release = { id: `ada/${name}`, version: "0123456789abcdef", url: "", size: zip.length, sha256, key: "test-1", signature: "" };
      release.signature = sign(null, Buffer.from(`ohmygame-skill-release:2\n${release.id}\n${release.version}\n${sha256}`), privateKey).toString("base64");
      return { id: `ada/${name}`, name, publisher: "ada", description: `The ${name} Skill`, categories: [], links, scripts: false, size: 10, release };
    };
    const skills = [
      {
        ...(await entry("juice", ["ada/feel"])),
        displayName: { en: "Juice", "zh-CN": "爽感", "bad locale": "drop" },
        summary: { "zh-CN": "增加画面与反馈张力", en: "" },
        displayVersion: "1.0.0",
        updatedAt: "2026-12-29T10:00:00Z",
        releaseTag: "2026.12.29",
        cover: "covers/juice.png",
        motion: "https://elsewhere.example/juice.mp4",
        readme: "https://elsewhere.example/juice.md",
      },
      {
        ...(await entry("feel")),
        readme: "docs/feel.md",
        readmes: { "zh-TW": "docs/feel.zh-TW.md", zh: "docs/feel.zh.md", "zh-CN": "docs/feel.zh-CN.md", en: "docs/feel.md", ja: "docs/missing.ja.md", bad: "https://elsewhere.example/bad.md", fr: "../../secret.txt" },
      },
      {
        ...(await entry("bent", [], true)),
        readme: "docs/html-error.md",
        readmes: { de: "docs/redirect.md", it: "docs/oversized.md", pt: "docs/rate-limited.md" },
      },
    ];
    const unsigned = await entry("sneaky");
    unsigned.release.signature = Buffer.alloc(64).toString("base64");
    routes["/skills/v2/docs/feel-pack.md"] = { body: "# Feel Pack\n\nDefault English pack guide.\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/feel-pack.zh-CN.md"] = { body: "# 手感套装\n\n中文合集说明。\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/feel.md"] = { body: "# Feel\n\nSkill English guide.\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/feel.zh.md"] = { body: "# 手感\n\n通用中文说明。\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/feel.zh-CN.md"] = { body: "# 手感\n\n技能中文说明。\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/feel.zh-TW.md"] = { body: "# 手感\n\n繁體說明。\n", contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/html-error.md"] = { body: "<html><body>Not markdown</body></html>", contentType: "text/html; charset=utf-8" };
    routes["/skills/v2/docs/redirect.md"] = { status: 302, location: "/skills/v2/docs/feel.md" };
    routes["/skills/v2/docs/oversized.md"] = { body: "x".repeat(300 * 1024), contentType: "text/markdown; charset=utf-8" };
    routes["/skills/v2/docs/rate-limited.md"] = { status: 429, body: "slow down", contentType: "text/plain" };
    routes["/secret.txt"] = { body: "should never be fetched", contentType: "text/plain" };
    const origin = await serve(routes);
    for (const each of [...skills, unsigned]) each.release.url = `${origin}/skills/packages/${each.name}.zip`;
    const collections = [
      {
        id: "ada/feel-pack",
        title: "Feel Pack",
        displayName: { "zh-CN": "手感套装", "bad!": "drop" },
        description: "Juice and feel together.",
        summary: { "zh-CN": "爽感与打击感合集" },
        readme: "docs/feel-pack.md",
        readmes: { "zh-CN": "docs/feel-pack.zh-CN.md", en: "docs/feel-pack.md", es: "https://elsewhere.example/es.md" },
        skills: ["ada/juice", "ada/feel"],
      },
      {
        // Shares id with Skill `ada/feel` to verify `kind` disambiguation in `skill_readme`.
        id: "ada/feel",
        title: "Feel Collection",
        description: "Collection sharing lead Skill id.",
        readme: "docs/feel-pack.md",
        skills: ["ada/feel"],
      },
    ];
    const index = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections, skills: [...skills, unsigned] }));
    const digest = createHash("sha256").update(index).digest("hex");
    routes[`/skills/v2/index.${digest}.json`] = { body: index };
    routes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${digest}.json`, sha256: digest }) };
    process.env.OMG_SKILLS_URL = `${origin}/skills/v2/index.json`;

    // The listing: signed Skills only, pictures from the market's own host as addresses, sanitized i18n, and installed flags.
    const market = async () =>
      (await client().run("skill_market", {})).data as {
        collections: { id: string; readme?: string; readmes?: Record<string, string>; displayName?: Record<string, string>; summary?: Record<string, string> }[];
        skills: { id: string; cover?: string; motion?: string; readme?: string; readmes?: Record<string, string>; displayName?: Record<string, string>; summary?: Record<string, string> }[];
        installed: string[];
        saved?: boolean;
      };
    const before = await market();
    expect(before.skills.map((each) => each.id)).toEqual(["ada/juice", "ada/feel", "ada/bent"]);
    expect(before.skills[0]).toMatchObject({
      cover: `${origin}/skills/v2/covers/juice.png`,
      displayName: { en: "Juice", "zh-CN": "爽感" },
      summary: { "zh-CN": "增加画面与反馈张力" },
      displayVersion: "1.0.0",
      updatedAt: "2026-12-29T10:00:00Z",
      releaseTag: "2026.12.29",
    });
    // Packaged bundles ignore OMG_SKILLS_KEYS so environment variables cannot override the market trust root.
    expect(trustedSkillKeys(false)).not.toHaveProperty("test-1");
    expect(trustedSkillKeys(false)).toHaveProperty("ohmygame-skills-1");
    expect(before.skills[1]).toMatchObject({
      id: "ada/feel",
      readme: `${origin}/skills/v2/docs/feel.md`,
      readmes: { "zh-CN": `${origin}/skills/v2/docs/feel.zh-CN.md`, en: `${origin}/skills/v2/docs/feel.md` },
    });
    expect(before.skills[1]?.readmes).not.toHaveProperty("bad");
    expect(before.skills[1]?.readmes).not.toHaveProperty("fr");
    expect(before.collections[0]).toMatchObject({
      id: "ada/feel-pack",
      readme: `${origin}/skills/v2/docs/feel-pack.md`,
      readmes: { "zh-CN": `${origin}/skills/v2/docs/feel-pack.zh-CN.md`, en: `${origin}/skills/v2/docs/feel-pack.md` },
      displayName: { "zh-CN": "手感套装" },
      summary: { "zh-CN": "爽感与打击感合集" },
    });
    expect(before.collections[0]?.readmes).not.toHaveProperty("es");
    expect(before.skills[0]).not.toHaveProperty("motion");
    expect(before.skills[0]).not.toHaveProperty("readme");
    expect(before.installed).toEqual([]);

    // `skill_readme` reads same-origin READMEs through the engine, honors locale fallback, disambiguates `kind`, and rejects HTML.
    expect((await client().run("skill_readme", { id: "ada/feel-pack", kind: "collection", locale: "zh-CN" })).data).toMatchObject({
      id: "ada/feel-pack",
      kind: "collection",
      locale: "zh-CN",
      readme: "# 手感套装\n\n中文合集说明。",
    });
    expect((await client().run("skill_readme", { id: "ada/feel-pack", kind: "collection", locale: "ja" })).data).toMatchObject({
      id: "ada/feel-pack",
      kind: "collection",
      readme: "# Feel Pack\n\nDefault English pack guide.",
    });
    expect((await client().run("skill_readme", { id: "ada/feel", kind: "skill", locale: "zh" })).data).toMatchObject({
      id: "ada/feel",
      kind: "skill",
      locale: "zh",
      readme: "# 手感\n\n通用中文说明。",
    });
    // Neutral `zh` is preferred ahead of regional `zh-TW` when requesting an unlisted regional variant `zh-HK`.
    expect((await client().run("skill_readme", { id: "ada/feel", kind: "skill", locale: "zh-HK" })).data).toMatchObject({
      id: "ada/feel",
      kind: "skill",
      locale: "zh",
      readme: "# 手感\n\n通用中文说明。",
    });
    // Cross-origin or path-escaped localized README entries are stripped before fallback, so the default README still loads.
    expect((await client().run("skill_readme", { id: "ada/feel-pack", kind: "collection", locale: "es" })).data).toMatchObject({
      id: "ada/feel-pack",
      kind: "collection",
      readme: "# Feel Pack\n\nDefault English pack guide.",
    });
    expect((await client().run("skill_readme", { id: "ada/feel", kind: "skill", locale: "fr" })).data).toMatchObject({
      id: "ada/feel",
      kind: "skill",
      readme: "# Feel\n\nSkill English guide.",
    });
    // A 404 localized market README falls through cleanly to the default README instead of returning empty.
    expect((await client().run("skill_readme", { id: "ada/feel", kind: "skill", locale: "ja" })).data).toMatchObject({
      id: "ada/feel",
      kind: "skill",
      readme: "# Feel\n\nSkill English guide.",
    });
    expect((await client().run("skill_readme", { id: "ada/feel", kind: "collection" })).data).toMatchObject({
      id: "ada/feel",
      kind: "collection",
      readme: "# Feel Pack\n\nDefault English pack guide.",
    });
    // Cross-origin readme on `ada/juice`, HTML content-type and oversized body on `ada/bent` are ignored cleanly; redirects and 429 fail as retryable without poisoning cache.
    expect((await client().run("skill_readme", { id: "ada/juice", kind: "skill" })).data).toEqual({ id: "ada/juice", kind: "skill" });
    expect((await client().run("skill_readme", { id: "ada/bent", kind: "skill" })).data).toEqual({
      id: "ada/bent",
      kind: "skill",
      url: `${origin}/skills/v2/docs/html-error.md`,
    });
    expect((await client().run("skill_readme", { id: "ada/bent", kind: "skill", locale: "it" })).data).toEqual({
      id: "ada/bent",
      kind: "skill",
      url: `${origin}/skills/v2/docs/oversized.md`,
    });
    await expect(client().run("skill_readme", { id: "ada/bent", kind: "skill", locale: "de" })).rejects.toMatchObject({ body: { code: "unavailable" } });
    await expect(client().run("skill_readme", { id: "ada/bent", kind: "skill", locale: "pt" })).rejects.toMatchObject({ body: { code: "unavailable" } });
    routes["/skills/v2/docs/rate-limited.md"] = { status: 200, body: "# Recovered\n", contentType: "text/markdown; charset=utf-8" };
    expect((await client().run("skill_readme", { id: "ada/bent", kind: "skill", locale: "pt" })).data).toMatchObject({
      id: "ada/bent",
      kind: "skill",
      locale: "pt",
      readme: "# Recovered",
    });
    await expect(client().run("skill_readme", { id: "ada/missing" })).rejects.toMatchObject({ body: { code: "not_found" } });

    expect((await add({ source: "ada/juice", project: true })).text).toBe("Installed juice, feel in game");
    expect((await market()).installed.sort()).toEqual(["ada/feel", "ada/juice"]);
    // Also install globally with `on-demand` activation mode to verify updates preserve global mode and install newly linked dependencies.
    await add({ source: "ada/juice" });
    await client(temp).run("skill_mode", { name: "juice", mode: "on-demand" });
    const { skills: listed } = (await client().run("skill_list")).data as { skills: { name: string; id?: string; source?: string; update?: string }[] };
    expect(listed.find((each) => each.name === "juice")).toMatchObject({ id: "ada/juice", source: "market:ada/juice" });

    // A newer release of ada/juice in the market surfaces `update` on `skill_list`, warns if edited locally, binds reviewId,
    // preserves global `on-demand` mode, and installs newly linked dependency `ada/spark`.
    const sparkEntry = await entry("spark");
    sparkEntry.release.url = `${origin}/skills/packages/spark.zip`;
    const v2Dir = path.join(packs, "juice-v2");
    skill(v2Dir, "juice", 'name: juice\ndescription: The updated juice Skill\nmetadata:\n  version: "1.1.0"');
    await writeZip(v2Dir, [{ path: "juice/SKILL.md", bytes: readFileSync(path.join(v2Dir, "juice/SKILL.md")).length }], path.join(packs, "juice-v2.zip"));
    const zipV2 = readFileSync(path.join(packs, "juice-v2.zip"));
    const shaV2 = createHash("sha256").update(zipV2).digest("hex");
    routes["/skills/packages/juice-v2.zip"] = { body: zipV2 };
    const releaseV2 = { id: "ada/juice", version: "fedcba9876543210", url: `${origin}/skills/packages/juice-v2.zip`, size: zipV2.length, sha256: shaV2, key: "test-1", signature: "" };
    releaseV2.signature = sign(null, Buffer.from(`ohmygame-skill-release:2\n${releaseV2.id}\n${releaseV2.version}\n${shaV2}`), privateKey).toString("base64");
    const skillsV2 = [
      { ...skills[0]!, description: "The updated juice Skill", displayVersion: "1.1.0", updatedAt: "2026-12-30T12:00:00Z", links: ["ada/feel", "ada/spark"], release: releaseV2 },
      ...skills.slice(1),
      sparkEntry,
      unsigned,
    ];
    const indexV2 = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections: [], skills: skillsV2 }));
    const digestV2 = createHash("sha256").update(indexV2).digest("hex");
    routes[`/skills/v2/index.${digestV2}.json`] = { body: indexV2 };
    routes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${digestV2}.json`, sha256: digestV2 }) };
    await client().run("skill_market", { refresh: true });
    const withUpdate = ((await client().run("skill_list")).data as { skills: { name: string; update?: string; updateDisplayVersion?: string; updateAt?: string }[] }).skills;
    expect(withUpdate.find((each) => each.name === "juice")).toMatchObject({
      update: "fedcba9876543210",
      updateDisplayVersion: "1.1.0",
      updateAt: "2026-12-30T12:00:00Z",
    });
    // OS clutter like Finder's `.DS_Store` must not falsely mark the Skill as edited locally.
    writeFileSync(path.join(game, ".agents/skills/juice/.DS_Store"), "finder");
    const cleanPreview = await client().call("skill_update", { name: "juice", project: true });
    expect(cleanPreview).toMatchObject({ confirm: { data: { reviewId: expect.any(String), updates: [{ name: "juice", modified: false, addedDependencies: ["spark"] }] } } });
    const staleReviewId = (cleanPreview as { confirm: { data: { reviewId: string } } }).confirm.data.reviewId;
    // Editing locally AFTER preview invalidates the previous reviewId and fails closed with `conflict`.
    writeFileSync(path.join(game, ".agents/skills/juice/SKILL.md"), "---\nname: juice\ndescription: Local edit\n---\nEdited locally.\n");
    await expect(client().run("skill_update", { name: "juice", project: true, reviewId: staleReviewId }, { yes: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    const updatePreview = await client().call("skill_update", { name: "juice", project: true });
    expect(updatePreview).toMatchObject({
      confirm: { data: { reviewId: expect.any(String), updates: [{ name: "juice", from: "0123456789abcdef", to: "fedcba9876543210", modified: true, addedDependencies: ["spark"] }] } },
    });
    const freshReviewId = (updatePreview as { confirm: { data: { reviewId: string } } }).confirm.data.reviewId;
    const updated = await client().run("skill_update", { name: "juice", project: true, reviewId: freshReviewId }, { yes: true });
    expect(updated.text).toContain("Updated juice");
    expect(readFileSync(path.join(game, ".agents/skills/juice/SKILL.md"), "utf8")).toContain("The updated juice Skill");
    // Newly linked dependency `spark` was installed alongside the updated Skill.
    expect(existsSync(path.join(game, ".agents/skills/spark/SKILL.md"))).toBe(true);
    // Global update preserves `mode: "on-demand"` instead of resetting it to `always`.
    await client(temp).run("skill_update", { name: "juice" }, { yes: true });
    const globalAfterUpdate = ((await client(temp).run("skill_list")).data as { skills: { name: string; scope: string; mode?: string; displayVersion?: string }[] }).skills;
    expect(globalAfterUpdate.find((each) => each.scope === "global" && each.name === "juice")).toMatchObject({ mode: "on-demand", displayVersion: "1.1.0" });
    const afterUpdate = ((await client().run("skill_list")).data as { skills: { name: string; update?: string }[] }).skills;
    expect(afterUpdate.find((each) => each.name === "juice")?.update).toBeUndefined();

    // Manually deleting a Skill folder on disk removes it from `skill_market`'s `installed` list.
    rmSync(path.join(game, ".agents/skills/spark"), { recursive: true, force: true });
    rmSync(path.join(home, "skills/spark"), { recursive: true, force: true });
    expect((await market()).installed).not.toContain("ada/spark");

    // Batch `skill_update` with `names` updates multiple Skills sharing one newly linked dependency in a single reviewId,
    // and bulk `skill_update` honestly reports unlisted Skills instead of claiming everything is up to date.
    const rootA = await entry("root-a");
    const rootB = await entry("root-b");
    const sharedDep = await entry("shared-dep");
    const goneSkill = await entry("gone-skill");
    for (const each of [rootA, rootB, sharedDep, goneSkill]) each.release.url = `${origin}/skills/packages/${each.name}.zip`;
    const batchV1 = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections: [], skills: [...skillsV2.filter((s) => s !== unsigned), rootA, rootB, goneSkill] }));
    const digestBatchV1 = createHash("sha256").update(batchV1).digest("hex");
    routes[`/skills/v2/index.${digestBatchV1}.json`] = { body: batchV1 };
    routes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${digestBatchV1}.json`, sha256: digestBatchV1 }) };
    await client().run("skill_market", { refresh: true });
    await add({ source: "ada/root-a" });
    await add({ source: "ada/root-b" });
    await add({ source: "ada/gone-skill" });
    const makeBump = async (name: string, ver: string) => {
      const dir = path.join(packs, `${name}-${ver}`);
      skill(dir, name, `name: ${name}\ndescription: Updated ${name} ${ver}`);
      await writeZip(dir, [{ path: `${name}/SKILL.md`, bytes: readFileSync(path.join(dir, name, "SKILL.md")).length }], path.join(packs, `${name}-${ver}.zip`));
      const zip = readFileSync(path.join(packs, `${name}-${ver}.zip`));
      const sha = createHash("sha256").update(zip).digest("hex");
      routes[`/skills/packages/${name}-${ver}.zip`] = { body: zip };
      const rel = { id: `ada/${name}`, version: ver, url: `${origin}/skills/packages/${name}-${ver}.zip`, size: zip.length, sha256: sha, key: "test-1", signature: "" };
      rel.signature = sign(null, Buffer.from(`ohmygame-skill-release:2\n${rel.id}\n${rel.version}\n${sha}`), privateKey).toString("base64");
      return rel;
    };
    const rootAV2 = { ...rootA, links: ["ada/shared-dep"], release: await makeBump("root-a", "aaaaaaaaaaaaaaaa") };
    const rootBV2 = { ...rootB, links: ["ada/shared-dep"], release: await makeBump("root-b", "bbbbbbbbbbbbbbbb") };
    // Publish v2 where root-a & root-b both newly depend on shared-dep and gone-skill is unlisted.
    const batchV2 = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections: [], skills: [...skillsV2.filter((s) => s !== unsigned), rootAV2, rootBV2, sharedDep] }));
    const digestBatchV2 = createHash("sha256").update(batchV2).digest("hex");
    routes[`/skills/v2/index.${digestBatchV2}.json`] = { body: batchV2 };
    routes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${digestBatchV2}.json`, sha256: digestBatchV2 }) };
    const batchPreview = await client(temp).call("skill_update", { names: ["root-a", "root-b"] });
    const batchData = (batchPreview as { confirm: { data: { reviewId: string; updates: { name: string; addedDependencies?: string[] }[] } } }).confirm.data;
    expect(batchData.updates).toHaveLength(2);
    // Shared new dependency `shared-dep` is planned exactly once across the batch so the two roots don't conflict.
    expect(batchData.updates.flatMap((u) => u.addedDependencies ?? [])).toEqual(["shared-dep"]);
    const batchUpdated = await client(temp).run("skill_update", { names: ["root-a", "root-b"], reviewId: batchData.reviewId }, { yes: true });
    expect((batchUpdated.data as { updated: { name: string }[] }).updated.map((u) => u.name)).toEqual(["root-a", "root-b"]);
    expect(existsSync(path.join(home, "skills/shared-dep/SKILL.md"))).toBe(true);
    // Bulk `skill_update` after all listed skills are current still surfaces `gone-skill` as unlisted rather than saying all are up to date.
    const bulkUnlisted = await client(temp).run("skill_update", {}, { yes: true });
    expect(bulkUnlisted.text).toContain("gone-skill");
    expect(bulkUnlisted.text).not.toContain("All market Skills");
    expect(bulkUnlisted.data).toMatchObject({ updated: [], unlisted: [{ name: "gone-skill", id: "ada/gone-skill" }] });

    // Deleting a market Skill folder from disk while leaving its record in skills.json fails honestly when targeted by name.
    rmSync(path.join(home, "skills/root-a"), { recursive: true, force: true });
    await expect(client(temp).run("skill_update", { name: "root-a" })).rejects.toMatchObject({ body: { code: "not_found" } });

    await expect(add({ source: "ada/bent" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("didn't download as the market signed it") } });
    // An unsigned Skill isn't in the market: ada/sneaky is taken for a GitHub repository, which there is none of.
    process.env.OMG_GITHUB_API = origin;
    await expect(add({ source: "ada/sneaky" })).rejects.toMatchObject({ body: { code: "not_found", message: expect.stringContaining("GitHub has no ada/sneaky") } });
    // Kept for when the market can't be reached, saying so; offline `skill_update` fails honestly instead of claiming up to date.
    server!.close();
    server!.closeAllConnections();
    const offline = await client().run("skill_market", { refresh: true });
    expect(offline.text).toContain("this is the one read last");
    expect(offline.data).toMatchObject({ saved: true });
    await expect(client().run("skill_update", { name: "juice", project: true })).rejects.toMatchObject({ body: { code: "unavailable" } });
    process.env.OMG_SKILLS_URL = "off";
    expect((await client().run("skill_market", {})).data).toEqual({ off: true });
  });

  test("from GitHub: a repository's latest release, or the folder a github.com address names", async () => {
    const repo = path.join(temp, "repo/acme-skills-abc123");
    skill(path.join(repo, "skills"), "dash", "name: dash\ndescription: Dashes");
    skill(path.join(repo, "skills"), "jump", "name: jump\ndescription: Jumps");
    execFileSync(TAR, ["-czf", path.join(temp, "repo.tar.gz"), "-C", path.join(temp, "repo"), "acme-skills-abc123"]);
    const tarball = readFileSync(path.join(temp, "repo.tar.gz"));
    const routes: Record<string, { body: Buffer | string }> = { "/repos/acme/skills/tarball/main": { body: tarball }, "/repos/acme/skills/tarball/v2": { body: tarball }, "/repos/acme/skills/tarball/2026.12.30": { body: tarball } };
    const origin = await serve(routes);
    // The release names where its tarball is.
    routes["/repos/acme/skills/releases/latest"] = { body: JSON.stringify({ tag_name: "v2", tarball_url: `${origin}/repos/acme/skills/tarball/v2` }) };
    routes["/repos/acme/skills/releases/tags/2026.12.30"] = { body: JSON.stringify({ tag_name: "2026.12.30", tarball_url: `${origin}/repos/acme/skills/tarball/2026.12.30` }) };
    process.env.OMG_GITHUB_API = origin;
    process.env.OMG_SKILLS_URL = "off";
    expect((await add({ source: "acme/skills" })).text).toBe("Installed dash, jump for every project");
    // Bare `owner/repo@tag` syntax (as documented in docs/skills.md) resolves the tagged release too.
    expect((await add({ source: "acme/skills@2026.12.30", names: ["dash"], replace: true })).text).toBe("Installed dash for every project");
    const { skills } = (await client().run("skill_list")).data as { skills: { name: string; source?: string }[] };
    expect(skills.find((each) => each.name === "dash")?.source).toBe("github:acme/skills@2026.12.30");
    expect((await add({ source: "https://github.com/acme/skills/tree/main/skills/jump", project: true })).text).toBe("Installed jump in game");
  });

  test("from GitHub surfaces rate limits and reuses the saved GitHubAccount token", async () => {
    const repo = path.join(temp, "auth-repo/acme-skills-abc123");
    skill(path.join(repo, "skills"), "dash", "name: dash\ndescription: Dashes");
    execFileSync(TAR, ["-czf", path.join(temp, "auth-repo.tar.gz"), "-C", path.join(temp, "auth-repo"), "acme-skills-abc123"]);
    const tarball = readFileSync(path.join(temp, "auth-repo.tar.gz"));
    let origin = "";
    server = createServer((req, res) => {
      if (req.url === "/login/device/code") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ device_code: "dev", user_code: "SKIL-1", verification_uri: "https://github.com/login/device", expires_in: 60, interval: 0 }));
      if (req.url === "/login/oauth/access_token") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: "gho_skill" }));
      if (req.url === "/user") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ login: "Octo" }));
      if (req.headers.authorization !== "Bearer gho_skill") return void res.writeHead(403, { "x-ratelimit-remaining": "0" }).end('{"message":"API rate limit exceeded"}');
      if (req.url === "/repos/acme/skills/releases/latest") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tag_name: "v1", tarball_url: `${origin}/repos/acme/skills/tarball/v1` }));
      res.writeHead(200).end(tarball);
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.OMG_GITHUB_API = origin;
    process.env.OMG_GITHUB_LOGIN = origin;
    process.env.OMG_SKILLS_URL = "off";
    await expect(add({ source: "acme/skills" })).rejects.toMatchObject({ body: { reason: "github_rate_limit", next: "omg github login", retryable: true } });
    await client().run("github_login", {});
    expect((await add({ source: "acme/skills" })).text).toBe("Installed dash for every project");
  });

  test("skill_enable toggles shared Skills in ohmygame.json, and skill_show returns size, scripts, and inline image preview", async () => {
    const global = path.join(home, "skills");
    skill(global, "fx", "name: fx\ndescription: Particle effects");
    mkdirSync(path.join(global, "fx", "scripts"));
    writeFileSync(path.join(global, "fx", "scripts", "gen.sh"), "echo ok\n");
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    writeFileSync(path.join(global, "fx", "README.md"), "# FX Guide\n\nHuman-facing usage guide.\n");
    writeFileSync(path.join(global, "fx", "README.zh-CN.md"), "# 特效指南\n\n中文使用说明。\n");
    writeFileSync(path.join(global, "fx", "preview.png"), png);
    skill(path.join(game, ".agents/skills"), "local-only", "name: local-only\ndescription: Only here");

    const defaultShow = (await client().run("skill_show", { name: "fx", scope: "global" })).data as { text?: string; readme?: string; readmeFile?: string };
    expect(defaultShow.text).toContain("name: fx");
    expect(defaultShow.readme).toContain("Human-facing usage guide.");
    expect(defaultShow.readmeFile).toBe("README.md");
    const localizedShow = (await client().run("skill_show", { name: "fx", scope: "global", locale: "zh-CN" })).data as { readme?: string; readmeFile?: string };
    expect(localizedShow.readme).toContain("中文使用说明。");
    expect(localizedShow.readmeFile).toBe("README.zh-CN.md");
    // Shared protocol ranking enforces valid locale tags, keeps regional fallbacks sorted, and avoids forcing unrelated locales on local readers.
    expect(rankLocalSkillReadmes(["SKILL.md", "README.draft.md", "README.foo.bar.md", "README.en.md", "README.zh-TW.md", "README.zh-HK.md"], "zh")).toEqual([
      "README.zh-HK.md",
      "README.zh-TW.md",
      "README.en.md",
    ]);
    expect(rankLocalSkillReadmes(["SKILL.md", "README.en.md", "README.zh-CN.md"], "ja")).toEqual(["README.en.md"]);
    expect(rankLocalSkillReadmes(["SKILL.md", "README.zh-CN.md", "references/README.md"], "en")).toEqual([]);
    expect(rankMarketSkillReadmes({ readmes: { "zh-CN": "a.md", ko: "b.md" } }, "en")).toEqual([{ file: "b.md", locale: "ko" }]);
    // `skill_show` skips empty/whitespace-only localized READMEs so a usable fallback README still renders.
    skill(global, "empty-zh", "name: empty-zh\ndescription: Empty localized README fallback");
    writeFileSync(path.join(global, "empty-zh", "README.zh-CN.md"), "   \n\t\n");
    writeFileSync(path.join(global, "empty-zh", "README.md"), "# Default Guide\n");
    expect((await client().run("skill_show", { name: "empty-zh", scope: "global", locale: "zh-CN" })).data).toMatchObject({
      readmeFile: "README.md",
      readme: "# Default Guide\n",
    });
    // `skill_show` falls back to `README.en.md` when `README.md` is absent and ignores invalid non-locale README filenames.
    skill(global, "en-only", "name: en-only\ndescription: Localized README fallback");
    writeFileSync(path.join(global, "en-only", "README.draft.md"), "# Draft\n");
    writeFileSync(path.join(global, "en-only", "README.en.md"), "# English Guide\n");
    expect((await client().run("skill_show", { name: "en-only", scope: "global", locale: "ja" })).data).toMatchObject({
      readmeFile: "README.en.md",
      readme: "# English Guide\n",
    });
    // Even with > 200 files at the root and inside an alphabetically earlier subfolder, `filesOf` retains primary docs.
    skill(global, "many-assets", "name: many-assets\ndescription: Many asset files");
    writeFileSync(path.join(global, "many-assets", "README.zh-CN.md"), "# 大量资源技能\n");
    for (let i = 0; i < 205; i++) writeFileSync(path.join(global, "many-assets", `00-${String(i).padStart(3, "0")}.txt`), "x");
    mkdirSync(path.join(global, "many-assets", "00-assets"), { recursive: true });
    for (let i = 0; i < 205; i++) writeFileSync(path.join(global, "many-assets", "00-assets", `f-${String(i).padStart(3, "0")}.txt`), "x");
    const manyShown = (await client().run("skill_show", { name: "many-assets", scope: "global", locale: "zh-CN" })).data as {
      readmeFile?: string;
      readme?: string;
      files: string[];
    };
    expect(manyShown.files).toContain("SKILL.md");
    expect(manyShown.files).toContain("README.zh-CN.md");
    expect(manyShown.readmeFile).toBe("README.zh-CN.md");
    expect(manyShown.readme).toBe("# 大量资源技能\n");
    // `skill_show` reports folder size, scripts flag, and inline PNG data URL.
    const shown = (await client().run("skill_show", { name: "fx", scope: "global", file: "preview.png" })).data as { skill: { size: number; scripts: boolean }; image?: string };
    expect(shown.skill.scripts).toBe(true);
    expect(shown.skill.size).toBeGreaterThan(png.length);
    expect(shown.image).toBe(`data:image/png;base64,${png.toString("base64")}`);

    // `skill_enable` toggles a shared Skill in ohmygame.json and refuses turning off a project's own Skill.
    await expect(client().run("skill_enable", { name: "local-only", enabled: false }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });
    await client().run("skill_enable", { name: "fx", enabled: false }, { yes: true });
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toEqual({ skills: { fx: false } });
    const afterOff = ((await client().run("skill_list")).data as { skills: { name: string; on: boolean; off?: string }[] }).skills;
    expect(afterOff.find((each) => each.name === "fx")).toMatchObject({ on: false, off: "turned-off" });

    await client().run("skill_enable", { name: "fx", enabled: true }, { yes: true });
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toEqual({});
    const afterOn = ((await client().run("skill_list")).data as { skills: { name: string; on: boolean }[] }).skills;
    expect(afterOn.find((each) => each.name === "fx")).toMatchObject({ on: true });

    // `skill_enable --global` pauses a global Skill across every project without deleting its files.
    await expect(client(temp).run("skill_enable", { name: "local-only", enabled: false, global: true }, { yes: true })).rejects.toMatchObject({ body: { code: "not_found" } });
    await client(temp).run("skill_enable", { name: "fx", enabled: false, global: true }, { yes: true });
    expect(JSON.parse(readFileSync(path.join(home, "skills.json"), "utf8"))).toMatchObject({ disabled: ["fx"] });
    const afterGlobalOff = ((await client().run("skill_list")).data as { skills: { name: string; on: boolean; off?: string }[] }).skills;
    expect(afterGlobalOff.find((each) => each.name === "fx")).toMatchObject({ on: false, off: "disabled" });
    expect(sessionSkills(home, game).some((folder) => folder.endsWith(`${path.sep}fx`))).toBe(false);
    await expect(client().run("skill_enable", { name: "fx", enabled: true }, { yes: true })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    await client(temp).run("skill_enable", { name: "fx", enabled: true, global: true }, { yes: true });
    expect(JSON.parse(readFileSync(path.join(home, "skills.json"), "utf8")).disabled).toBeUndefined();
    expect(sessionSkills(home, game).some((folder) => folder.endsWith(`${path.sep}fx`))).toBe(true);
  });
});

describe("publishing", () => {
  let github: Awaited<ReturnType<typeof startFakeGitHub>> | undefined;
  afterEach(async () => {
    await github?.close();
    github = undefined;
  });
  const signIn = async () => {
    github = await startFakeGitHub("Octo", [{ error: "authorization_pending" }, { access_token: "gho_valid" }]);
    process.env.OMG_GITHUB_API = github.origin;
    process.env.OMG_GITHUB_LOGIN = github.origin;
    return github;
  };
  const publish = (input: Record<string, unknown>, cwd = game) => client(cwd).run("skill_publish", input, { yes: true });

  test("one Skill becomes <login>/<name> on GitHub, with the market's topic and a release; again unchanged does nothing, a change releases again", async () => {
    const fake = await signIn();
    const global = path.join(home, "skills");
    skill(global, "hit-feel", "name: hit-feel\ndescription: Make hits feel heavy");
    mkdirSync(path.join(global, "hit-feel", "scripts"));
    writeFileSync(path.join(global, "hit-feel", "scripts", "shake.sh"), "echo shake\n", { mode: 0o755 });
    writeFileSync(path.join(global, "hit-feel", ".DS_Store"), "");

    // Signed out, it says how to sign in.
    await expect(client().run("skill_publish", { names: ["hit-feel"] })).rejects.toMatchObject({ body: { code: "auth_required", next: "omg github login" } });
    const login = await client().run("github_login", { background: true });
    expect(login.data).toMatchObject({ signIn: { code: "ABCD-1234", url: "https://github.com/login/device" } });
    expect(login.text).toBe("Enter ABCD-1234 at https://github.com/login/device to sign in to GitHub.");
    expect((await client().run("github_login", {})).text).toBe("Signed in to GitHub as Octo.");
    expect((await client().run("github_status")).data).toEqual({ login: "Octo" });
    // The token stays in the home's secret, never in what an entry says.
    expect(readFileSync(path.join(home, "github.json"), "utf8")).toContain("gho_valid");

    const preview = await client().call("skill_publish", { names: ["hit-feel"] });
    expect(preview).toMatchObject({
      confirm: {
        text: expect.stringMatching(/to the public repository github\.com\/Octo\/hit-feel \(2 files\)[\s\S]*no Discover categories are set/),
        data: { id: "octo/hit-feel" },
      },
    });
    const previewCategorized = await client().call("skill_publish", { names: ["hit-feel"], categories: ["feel"] });
    expect(previewCategorized).toMatchObject({ confirm: { text: expect.not.stringContaining("no Discover categories are set") } });
    // Unknown-only categories still warn in preview, while valid inherited SKILL.md categories suppress the warning.
    const previewUnknown = await client().call("skill_publish", { names: ["hit-feel"], categories: ["audio"] });
    expect(previewUnknown).toMatchObject({ confirm: { text: expect.stringContaining("no Discover categories are set") } });
    const first = await publish({ names: ["hit-feel"] });
    const firstTag = (first.data as { tag?: string }).tag;
    expect(firstTag).toMatch(/^\d{4}\.\d{2}\.\d{2}$/);
    expect(first.data).toEqual({
      id: "octo/hit-feel",
      repository: "https://github.com/Octo/hit-feel",
      tag: firstTag,
      release: `https://github.com/Octo/hit-feel/releases/tag/${firstTag}`,
    });
    const repo = fake.repos.get("octo/hit-feel")!;
    expect(repo.topics).toEqual(["ohmygame-skill"]);
    expect([...repo.files.keys()].sort()).toEqual(["SKILL.md", "scripts/shake.sh"]);
    expect(repo.releases).toHaveLength(1);
    expect(repo.releases[0]).toMatchObject({
      tag: firstTag,
      name: `hit-feel · ${firstTag}`,
      body: expect.stringContaining("Initial release (2 files)."),
    });

    // Re-publishing unchanged content is a no-op (even if the existing Release used a legacy content-hash tag).
    expect((await publish({ names: ["hit-feel"] })).data).toEqual({ id: "octo/hit-feel", repository: "https://github.com/Octo/hit-feel", unchanged: true });
    repo.releases[0]!.tag = "5703e3b1e6c1";
    expect((await publish({ names: ["hit-feel"] })).data).toEqual({ id: "octo/hit-feel", repository: "https://github.com/Octo/hit-feel", unchanged: true });
    repo.releases[0]!.tag = firstTag!;

    rmSync(path.join(global, "hit-feel", "scripts"), { recursive: true });
    const localWithMeta = '---\nname: hit-feel\ndescription: Make hits feel heavier\nmetadata:\n  version: "1.2.0"\n  ohmygame-title: Hit Feel\n  ohmygame-title-zh-CN: 打击感\n---\nShake less.\n';
    writeFileSync(path.join(global, "hit-feel", "SKILL.md"), localWithMeta);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const second = await publish({ names: ["hit-feel"], cover: `data:image/png;base64,${png.toString("base64")}`, categories: ["feel", "art-style"] });
    expect(second.data).toMatchObject({ tag: `${firstTag}-2`, release: `https://github.com/Octo/hit-feel/releases/tag/${firstTag}-2` });
    expect([...repo.files.keys()].sort()).toEqual(["SKILL.md", "cover.png"]);
    expect(repo.files.get("SKILL.md")!.toString("utf8")).toContain("ohmygame-title-zh-CN: 打击感");
    expect(repo.files.get("SKILL.md")!.toString("utf8")).toContain("ohmygame-categories: feel art-style");
    // Publishing categories does not mutate the local SKILL.md on disk.
    expect(readFileSync(path.join(global, "hit-feel", "SKILL.md"), "utf8")).toBe(localWithMeta);
    expect(repo.releases).toHaveLength(2);
    expect(repo.releases[1]).toMatchObject({
      tag: `${firstTag}-2`,
      name: `Hit Feel v1.2.0 · ${firstTag}-2`,
      body: expect.stringMatching(/Removed `scripts\/shake\.sh`[\s\S]*Compare changes/),
    });
    // Re-publishing with identical local content and no new `--cover` keeps the remote cover and stays a no-op.
    expect((await publish({ names: ["hit-feel"], categories: ["feel", "art-style"] })).data).toEqual({
      id: "octo/hit-feel",
      repository: "https://github.com/Octo/hit-feel",
      unchanged: true,
    });

    // Re-publishing without a new cover preserves cover.png on GitHub, and inline flow `metadata: { ... }` is recognized consistently across front-matter parsing, preview, and publish.
    writeFileSync(path.join(global, "hit-feel", "SKILL.md"), '---\nname: hit-feel\ndescription: Make hits feel heavier\nmetadata: { author: octo, version: "1.3.0", ohmygame-categories: feel }\n---\nShake just right.\n');
    expect(readSkill(path.join(global, "hit-feel"))).toMatchObject({ categories: ["feel"], displayVersion: "1.3.0" });
    const previewInherited = await client().call("skill_publish", { names: ["hit-feel"] });
    expect(previewInherited).toMatchObject({ confirm: { text: expect.not.stringContaining("no Discover categories are set") } });
    expect((await publish({ names: ["hit-feel"], categories: ["testing"] })).data).toMatchObject({ tag: `${firstTag}-3` });
    expect([...repo.files.keys()].sort()).toEqual(["SKILL.md", "cover.png"]);
    const updatedSkillMd = repo.files.get("SKILL.md")!.toString("utf8");
    expect(updatedSkillMd).toContain("author: octo");
    expect(updatedSkillMd).toContain("ohmygame-categories: testing");
    expect(updatedSkillMd).not.toContain("ohmygame-categories: feel");
    expect(updatedSkillMd.match(/^metadata:/gm)).toHaveLength(1);
    expect(repo.releases).toHaveLength(3);
    expect(repo.releases[2]).toMatchObject({ name: `hit-feel v1.3.0 · ${firstTag}-3` });
    // Interrupted release recovery: if the previous publish committed and tagged HEAD but failed before creating the Release,
    // retrying resumes the exact tag directly against HEAD without making a redundant commit or orphaned tag.
    repo.releases.pop();
    const headBeforeRetry = repo.head;
    const recovered = await publish({ names: ["hit-feel"], categories: ["testing"] });
    expect(recovered.data).toMatchObject({ tag: `${firstTag}-3` });
    expect(repo.head).toBe(headBeforeRetry);
    // Complex unsupported inline flow YAML (single-line or multiline) fails safely instead of silently discarding metadata or duplicating `metadata:`.
    const complexFlow = '---\nname: hit-feel\ndescription: Complex inline meta\nmetadata: { version: "1.4.0", "author name": "Ada" }\n---\nBody.\n';
    writeFileSync(path.join(global, "hit-feel", "SKILL.md"), complexFlow);
    await expect(publish({ names: ["hit-feel"], categories: ["testing"] })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("complex inline YAML") },
    });
    const multilineFlow = '---\nname: hit-feel\ndescription: Multiline flow meta\nmetadata: {\n  version: "1.4.0"\n}\n---\nBody.\n';
    writeFileSync(path.join(global, "hit-feel", "SKILL.md"), multilineFlow);
    await expect(publish({ names: ["hit-feel"], categories: ["testing"] })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("complex inline YAML") },
    });
    // Block `metadata:` containing quoted sibling keys after `ohmygame-categories` preserves the quoted keys intact.
    writeFileSync(
      path.join(global, "hit-feel", "SKILL.md"),
      '---\nname: hit-feel\ndescription: Make hits feel heavier\nmetadata:\n  ohmygame-categories: feel\n  "author name": "Ada"\n---\nShake with quoted metadata.\n',
    );
    expect((await publish({ names: ["hit-feel"], categories: ["testing"] })).data).toMatchObject({ tag: `${firstTag}-4` });
    expect(repo.files.get("SKILL.md")!.toString("utf8")).toContain('"author name": "Ada"');
    expect(repo.files.get("SKILL.md")!.toString("utf8")).toContain("ohmygame-categories: testing");
    writeFileSync(path.join(global, "hit-feel", "SKILL.md"), '---\nname: hit-feel\ndescription: Make hits feel heavier\nmetadata: { author: octo, version: "1.3.0", ohmygame-categories: feel }\n---\nShake just right.\n');
    await expect(publish({ names: ["hit-feel"], categories: ["Bad Category"] })).rejects.toMatchObject({ body: { code: "invalid_input" } });

    // Local LICENSE files stay idempotent on republish.
    skill(global, "licensed", "name: licensed\ndescription: Has local license");
    writeFileSync(path.join(global, "licensed", "LICENSE"), "MIT\n");
    const licFirst = await publish({ names: ["licensed"] });
    expect(licFirst.data).toMatchObject({ tag: firstTag });
    expect((await publish({ names: ["licensed"] })).data).toEqual({
      id: "octo/licensed",
      repository: "https://github.com/Octo/licensed",
      unchanged: true,
    });

    // A repository of the name that isn't this Skill is left alone.
    skill(global, "other", "name: other\ndescription: Another");
    fake.repos.set("octo/other", { ...repo, full_name: "Octo/other", html_url: "https://github.com/Octo/other", releases: [] });
    await expect(publish({ names: ["other"] })).rejects.toMatchObject({ body: { code: "conflict", message: expect.stringContaining("already has a repository named other") } });

    // A token GitHub no longer takes signs the person out.
    fake.revoke();
    await expect(publish({ names: ["hit-feel"] })).rejects.toMatchObject({ body: { code: "auth_required" } });
    expect((await client().run("github_status")).data).toEqual({});
    await signIn();
    await client().run("github_login", {});
    expect((await client().run("github_logout")).text).toBe("Signed out of GitHub.");
    expect(existsSync(path.join(home, "github.json"))).toBe(false);
  });

  test("several go as a collection in a repository named for it, with a README and cover; only the person's own, with the Skills they link to", async () => {
    const fake = await signIn();
    await client().run("github_login", {});
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
    const own = path.join(game, ".agents", "skills");
    skill(own, "boss-patterns", "name: boss-patterns\ndescription: How the boss fires");
    skill(own, "level-tips", "name: level-tips\ndescription: How levels get harder");
    writeFileSync(path.join(own, "level-tips", "SKILL.md"), "---\nname: level-tips\ndescription: How levels get harder\nmetadata:\n  ohmygame-categories: levels\n---\nSee ../boss-patterns/SKILL.md.\n");
    skill(own, "wrong-name", "name: something-else\ndescription: Misnamed");

    // Mixed collection preview (one categorized member + one uncategorized member) is considered categorized for Discover.
    const mixedPreview = await client(game).call("skill_publish", { names: ["level-tips", "boss-patterns"], project: true, repository: "Game-Skills", title: "Meteor Run" });
    expect(mixedPreview).toMatchObject({ confirm: { text: expect.not.stringContaining("no Discover categories are set") } });

    await expect(publish({ names: ["level-tips"], project: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: "level-tips uses files of boss-patterns. Publish it with it." } });
    await expect(publish({ names: ["wrong-name"], project: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("it must name it wrong-name") } });
    await expect(publish({ names: ["level-tips", "boss-patterns"], project: true })).rejects.toMatchObject({ body: { message: expect.stringContaining("Name the repository") } });
    await expect(publish({ names: ["level-tips", "boss-patterns"], project: true, repository: "game-skills" })).rejects.toMatchObject({ body: { message: expect.stringContaining("Give the collection a title") } });
    await expect(publish({ names: ["level-tips", "boss-patterns"], project: true, repository: "game-skills", title: "Game", cover: "data:image/png;base64,AAAA" })).rejects.toMatchObject({ body: { message: expect.stringContaining("A cover is") } });

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const result = await publish({ names: ["level-tips", "boss-patterns"], project: true, repository: "Game-Skills", title: "Meteor  Run", description: "Bosses and levels.", cover: `data:image/png;base64,${png.toString("base64")}`, categories: ["feel"] });
    expect(result.data).toMatchObject({ id: "octo/game-skills", repository: "https://github.com/Octo/Game-Skills" });
    const repo = fake.repos.get("octo/game-skills")!;
    expect([...repo.files.keys()].sort()).toEqual(["README.md", "cover.png", "skills/boss-patterns/SKILL.md", "skills/level-tips/SKILL.md"]);
    expect(repo.files.get("skills/level-tips/SKILL.md")!.toString("utf8")).toContain("metadata:\n  ohmygame-categories: feel");
    expect(repo.files.get("skills/boss-patterns/SKILL.md")!.toString("utf8")).toContain("metadata:\n  ohmygame-categories: feel");
    expect(repo.files.get("README.md")!.toString()).toBe(
      "# Meteor Run\n\nBosses and levels.\n\n## Skills\n\n- [`boss-patterns`](skills/boss-patterns/SKILL.md): How the boss fires\n- [`level-tips`](skills/level-tips/SKILL.md): How levels get harder\n",
    );
    expect(repo.topics).toEqual(["ohmygame-skill"]);
    // Re-publishing with the skills passed in reverse order is still a no-op (deterministic README ordering).
    expect(
      (
        await publish({
          names: ["boss-patterns", "level-tips"],
          project: true,
          repository: "Game-Skills",
          title: "Meteor Run",
          description: "Bosses and levels.",
          categories: ["feel"],
        })
      ).data,
    ).toMatchObject({ id: "octo/game-skills", unchanged: true });

    // Publishing a Skill Studio collection with explicit `--folder` persists `collection` (including member names) into `ohmygame.json`.
    const studioRoot = path.join(temp, "studio-pack");
    mkdirSync(path.join(studioRoot, "skills"), { recursive: true });
    writeFileSync(path.join(studioRoot, "ohmygame.json"), JSON.stringify({ skill: "skills" }) + "\n");
    skill(path.join(studioRoot, "skills"), "alpha-tip", "name: alpha-tip\ndescription: Alpha tips");
    skill(path.join(studioRoot, "skills"), "beta-tip", "name: beta-tip\ndescription: Beta tips");
    const studioPub = await publish(
      {
        names: ["beta-tip", "alpha-tip"],
        folder: path.join(studioRoot, "skills"),
        repository: "Studio-Pack",
        title: "Studio Pack",
        description: "Two studio skills.",
        categories: ["feel"],
      },
      studioRoot,
    );
    expect(studioPub.data).toMatchObject({ id: "octo/studio-pack", tag: expect.stringMatching(/^\d{4}\.\d{2}\.\d{2}$/) });
    expect(JSON.parse(readFileSync(path.join(studioRoot, "ohmygame.json"), "utf8")).collection).toEqual({
      repository: "Studio-Pack",
      title: "Studio Pack",
      description: "Two studio skills.",
      skills: ["alpha-tip", "beta-tip"],
    });
    // Previewing a collection update that drops a currently published Skill reports `removing` from GitHub.
    skill(path.join(studioRoot, "skills"), "gamma-tip", "name: gamma-tip\ndescription: Gamma tips");
    const dropPreview = await client(studioRoot).call("skill_publish", {
      names: ["alpha-tip", "gamma-tip"],
      folder: path.join(studioRoot, "skills"),
      repository: "Studio-Pack",
      title: "Studio Pack",
      categories: ["feel"],
    });
    expect(dropPreview).toMatchObject({
      confirm: {
        text: expect.stringContaining("beta-tip will be removed from the published collection on GitHub"),
        data: { removing: ["beta-tip"] },
      },
    });

    // Direct `publish()` with injected clock: unchanged across dates stays a no-op; A -> B -> A revert cuts a fresh dated release cleanly;
    // concurrent publisher racing on a CalVer tag steps to the next suffix and releases strictly our commit.
    let day = "2026-12-30T10:00:00Z";
    let injectTagRace: (() => void) | undefined;
    const api = {
      request: async (method: string, route: string, body?: unknown) => {
        if (method === "POST" && route.endsWith("/git/refs") && injectTagRace) {
          const run = injectTagRace;
          injectTagRace = undefined;
          run();
        }
        const res = await fetch(`${fake.origin}${route}`, {
          method,
          headers: { authorization: "Bearer gho_valid", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        const text = await res.text();
        return { status: res.status, data: text ? JSON.parse(text) : undefined };
      },
      check: (_m: string, _r: string, res: { status: number; data: any }) => {
        if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
        return res.data;
      },
      ok: async (method: string, route: string, body?: unknown) => {
        const res = await api.request(method, route, body);
        return api.check(method, route, res);
      },
      upload: async () => ({}),
    };
    const revertDir = path.join(temp, "revert-skill");
    skill(revertDir, "flip-flop", "name: flip-flop\ndescription: Version A");
    const pubA = await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day));
    expect(pubA.tag).toBe("2026.12.30");
    day = "2026-12-31T10:00:00Z";
    const pubUnchangedNextDay = await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day));
    expect(pubUnchangedNextDay.unchanged).toBe(true);
    writeFileSync(path.join(revertDir, "flip-flop", "SKILL.md"), "---\nname: flip-flop\ndescription: Version B\n---\nDo B.\n");
    const pubB = await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day));
    expect(pubB.tag).toBe("2026.12.31");
    writeFileSync(path.join(revertDir, "flip-flop", "SKILL.md"), "---\nname: flip-flop\ndescription: Version A\n---\nDo it.\n");
    const flipRepo = fake.repos.get("octo/flip-flop")!;
    // Simulate a competing publisher grabbing `2026.12.31-2` on an unrelated commit right before our tag reservation.
    const competingCommit = "deadbeef".repeat(5);
    injectTagRace = () => {
      flipRepo.tags ??= new Map();
      flipRepo.tags.set("2026.12.31-2", competingCommit);
    };
    const pubBackToA = await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day));
    expect(pubBackToA.tag).toBe("2026.12.31-3");
    expect(flipRepo.releases.at(-1)?.commit).toBe(flipRepo.head);
    expect(flipRepo.releases.at(-1)?.commit).not.toBe(competingCommit);
    // Remote-only LICENSE committed on GitHub (not present locally) is preserved across Skill updates without breaking idempotency.
    const headCommit = await api.ok("GET", `/repos/Octo/flip-flop/git/commits/${flipRepo.head}`);
    const withLicTree = await api.ok("POST", "/repos/Octo/flip-flop/git/trees", {
      base_tree: headCommit.tree.sha,
      tree: [{ path: "LICENSE", mode: "100644", type: "blob", content: "Apache-2.0\n" }],
    });
    const withLicCommit = await api.ok("POST", "/repos/Octo/flip-flop/git/commits", {
      message: "Add LICENSE on GitHub",
      tree: withLicTree.sha,
      parents: [flipRepo.head],
    });
    await api.ok("PATCH", "/repos/Octo/flip-flop/git/refs/heads/main", { sha: withLicCommit.sha });
    expect((await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day))).unchanged).toBe(true);
    writeFileSync(path.join(revertDir, "flip-flop", "SKILL.md"), "---\nname: flip-flop\ndescription: Version C\n---\nDo C.\n");
    const pubC = await publishToGitHub(api, [{ name: "flip-flop", folder: path.join(revertDir, "flip-flop") }], undefined, ["flip-flop"], undefined, async () => {}, () => new Date(day));
    expect(pubC.tag).toBe("2026.12.31-4");
    expect(flipRepo.files.get("LICENSE")?.toString("utf8")).toBe("Apache-2.0\n");
    // Truncated Git trees fail closed instead of planning destructive deletions against an incomplete file list.
    await expect(
      readCommitTree(
        {
          ...api,
          request: async (_m, route) =>
            route.includes("/git/commits/")
              ? { status: 200, data: { tree: { sha: "tree1" } } }
              : { status: 200, data: { truncated: true, tree: [{ path: "SKILL.md", type: "blob", mode: "100644", sha: "abc" }] } },
          check: (_m, _r, res) => res.data,
        },
        "/repos/Octo/huge",
        "commit1",
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "failed", message: expect.stringContaining("too large") });

    // One from someone's repository or the market isn't the person's to publish.
    const records = { version: 1, places: { [game]: { "boss-patterns": { source: "github:ada/skills@v1", at: "2026-12-05T00:00:00.000Z" } } } };
    writeFileSync(path.join(home, "skills.json"), JSON.stringify(records));
    await expect(publish({ names: ["boss-patterns"], project: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: "boss-patterns came from someone's GitHub repository; only your own Skills can be published" } });
  });
});

describe("archive and market hardening", () => {
  test("fromGitHub rejects tar archives containing symlinks or path traversal before extracting", async () => {
    const symSrc = path.join(temp, "sym-repo", "evil-1");
    skill(symSrc, "bad", "name: bad\ndescription: Bad skill");
    let symTar: Buffer | undefined;
    if (linkIfAllowed("/etc/hosts", path.join(symSrc, "bad", "escape"))) {
      execFileSync(TAR, ["-czf", path.join(temp, "sym.tar.gz"), "-C", path.join(temp, "sym-repo"), "evil-1"]);
      symTar = readFileSync(path.join(temp, "sym.tar.gz"));
    }
    const travTar = makeRawTarGz("../escape.txt", "pwned");
    const origin = await serve({
      ...(symTar ? { "/repos/evil/sym/tarball": { body: symTar }, "/repos/evil/sym/releases/latest": { status: 404, body: "{}" } } : {}),
      "/repos/evil/trav/tarball": { body: travTar },
      "/repos/evil/trav/releases/latest": { status: 404, body: "{}" },
    });
    process.env.OMG_GITHUB_API = origin;

    // 1. Archive containing a symlink inside the tarball.
    if (symTar) {
      await expect(client().run("skill_add", { source: "github:evil/sym" }, { yes: true })).rejects.toMatchObject({
        body: { code: "invalid_input", message: expect.stringContaining("link") },
      });
    }

    // 2. Archive containing a `..` traversal path (crafted via a tar header with ../escape.txt).
    await expect(client().run("skill_add", { source: "github:evil/trav" }, { yes: true })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("unsafe path") },
    });
    expect(existsSync(path.join(home, "tmp", "escape.txt"))).toBe(false);
  });

  test("skills market rejects cross-origin pointer.latest", async () => {
    const origin = await serve({
      "/skills/v2/index.json": { body: JSON.stringify({ schemaVersion: 1, latest: "https://evil.example/index.json", sha256: "a".repeat(64) }) },
    });
    await expect(readMarket(home, `${origin}/skills/v2/index.json`, true)).rejects.toThrow("points to another host");
  });

  test("skills market retries transient 503, fails fast on 404, and enforces streaming byte cap on chunked pointer", async () => {
    const hits = new Map<string, number>();
    const indexBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections: [], skills: [] }));
    const digest = createHash("sha256").update(indexBytes).digest("hex");
    const flaky = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0]!;
      const count = (hits.get(pathname) ?? 0) + 1;
      hits.set(pathname, count);
      if (pathname === "/retry/index.json") {
        if (count === 1) return void res.writeHead(503).end("retry");
        return void res.writeHead(200).end(JSON.stringify({ latest: `index.${digest}.json`, sha256: digest }));
      }
      if (pathname === `/retry/index.${digest}.json`) {
        return void res.writeHead(200).end(indexBytes);
      }
      if (pathname === "/missing/index.json") {
        return void res.writeHead(404).end("nope");
      }
      if (pathname === "/huge/index.json") {
        res.writeHead(200, { "transfer-encoding": "chunked" });
        const chunk = Buffer.alloc(16 * 1024, 0x62);
        for (let i = 0; i < 8; i++) res.write(chunk);
        return void res.end();
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(flaky.address() as AddressInfo).port}`;
    try {
      const ok = await readMarket(home, `${origin}/retry/index.json`, true);
      expect(ok.index.skills).toEqual([]);
      expect(hits.get("/retry/index.json")).toBe(2);

      await expect(readMarket(home, `${origin}/missing/index.json`, true)).rejects.toThrow("404");
      expect(hits.get("/missing/index.json")).toBe(1);

      await expect(readMarket(home, `${origin}/huge/index.json`, true)).rejects.toThrow(/larger than/);
    } finally {
      flaky.closeAllConnections();
      flaky.close();
    }
  });

  test("stageSkills excludes top-level cover.* showcase files and preview/ directory while keeping SKILL.md and real assets", () => {
    const srcRoot = path.join(temp, "stage-src");
    const target = path.join(temp, "stage-out");
    skill(srcRoot, "juice", "name: juice\ndescription: Adds screen shake and hitstop");
    const juice = path.join(srcRoot, "juice");
    writeFileSync(path.join(juice, "cover.png"), "big-cover-png");
    writeFileSync(path.join(juice, "cover.mp4"), "big-cover-mp4");
    writeFileSync(path.join(juice, "Cover.WEBP"), "big-cover-webp");
    writeFileSync(path.join(juice, "README.md"), "# Human README");
    writeFileSync(path.join(juice, "README.zh-CN.md"), "# 中文说明");
    writeFileSync(path.join(juice, "preview.md"), "# Keep top-level markdown file");
    mkdirSync(path.join(juice, "preview", "clips"), { recursive: true });
    writeFileSync(path.join(juice, "preview", "shot.png"), "preview-shot");
    writeFileSync(path.join(juice, "preview", "clips", "demo.mp4"), "preview-video");
    mkdirSync(path.join(juice, "scripts", "preview"), { recursive: true });
    writeFileSync(path.join(juice, "scripts", "run.sh"), "echo ok\n");
    writeFileSync(path.join(juice, "scripts", "preview", "helper.sh"), "echo nested\n");
    mkdirSync(path.join(juice, "references"), { recursive: true });
    writeFileSync(path.join(juice, "references", "guide.md"), "# Guide");
    writeFileSync(path.join(juice, "references", "README.md"), "# Nested reference README");
    mkdirSync(path.join(juice, "assets"), { recursive: true });
    writeFileSync(path.join(juice, "assets", "cover.png"), "nested-asset-cover");
    writeFileSync(path.join(juice, "assets", "sprite.png"), "sprite");
    linkIfAllowed("/etc/hosts", path.join(juice, "escape-link"));

    expect(stageSkills([juice], target)).toEqual(["juice"]);
    const staged = path.join(target, "juice");
    // Top-level showcase media, human-facing README*.md, and symlinks are omitted.
    expect(existsSync(path.join(staged, "cover.png"))).toBe(false);
    expect(existsSync(path.join(staged, "cover.mp4"))).toBe(false);
    expect(existsSync(path.join(staged, "Cover.WEBP"))).toBe(false);
    expect(existsSync(path.join(staged, "README.md"))).toBe(false);
    expect(existsSync(path.join(staged, "README.zh-CN.md"))).toBe(false);
    expect(existsSync(path.join(staged, "preview"))).toBe(false);
    expect(existsSync(path.join(staged, "escape-link"))).toBe(false);
    // SKILL.md, scripts, references, nested cover/preview/README paths, and top-level non-dir preview.md stay intact.
    expect(existsSync(path.join(staged, "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(staged, "preview.md"))).toBe(true);
    expect(existsSync(path.join(staged, "scripts", "run.sh"))).toBe(true);
    expect(existsSync(path.join(staged, "scripts", "preview", "helper.sh"))).toBe(true);
    expect(existsSync(path.join(staged, "references", "guide.md"))).toBe(true);
    expect(existsSync(path.join(staged, "references", "README.md"))).toBe(true);
    expect(existsSync(path.join(staged, "assets", "cover.png"))).toBe(true);
    expect(existsSync(path.join(staged, "assets", "sprite.png"))).toBe(true);
  });
});

describe("Skill Studio, dev links, on-demand mode, and clean-room Sandbox Lab", () => {
  test("skill_new, skill_check (budget, links, symlinks, secrets), skill_dev hot-link & unlink, and skill_mode on-demand", async () => {
    writeFileSync(path.join(game, "ohmygame.json"), "{}\n");
    const draftDir = path.join(temp, "drafts", "combat-feel");
    const created = await client(temp).run("skill_new", { folder: draftDir, description: "Combat feel: hitstop, screen shake, and crisp audio feedback." });
    expect(created.data).toMatchObject({ name: "combat-feel", files: ["SKILL.md"] });
    expect(existsSync(path.join(draftDir, "SKILL.md"))).toBe(true);
    // Descriptions with `: ` are quoted safely so strict YAML parsers accept the generated frontmatter.
    expect(readFileSync(path.join(draftDir, "SKILL.md"), "utf8")).toContain('description: "Combat feel: hitstop, screen shake, and crisp audio feedback."');

    // Fresh scaffold passes check with advisory warnings about starter boilerplate and missing Discover categories; replacing both clears them.
    const scaffoldCheck = (await client(temp).run("skill_check", { folder: draftDir })).data as {
      ok: boolean;
      skills: { name: string; descriptionChars: number; estimatedTokens: number; warnings: string[]; errors: string[] }[];
    };
    expect(scaffoldCheck.ok).toBe(true);
    expect(scaffoldCheck.skills[0]).toMatchObject({ name: "combat-feel", errors: [] });
    expect(scaffoldCheck.skills[0]!.warnings).toEqual([
      expect.stringContaining("metadata.ohmygame-categories is missing"),
      "SKILL.md body still contains the starter template placeholder.",
    ]);

    writeFileSync(
      path.join(draftDir, "SKILL.md"),
      '---\nname: combat-feel\ndescription: "Combat feel: hitstop, screen shake, and crisp audio feedback."\nmetadata:\n  ohmygame-title-zh-CN: 打击感\n  ohmygame-categories: feel testing\n---\n\n# Combat Feel\n\nAdd 40ms hitstop and directional camera punch on heavy hits, then verify via playtest.\n',
    );
    const okCheck = (await client(temp).run("skill_check", { folder: draftDir })).data as {
      ok: boolean;
      skills: { name: string; descriptionChars: number; estimatedTokens: number; categories?: string[]; warnings: string[]; errors: string[] }[];
    };
    expect(okCheck.ok).toBe(true);
    expect(okCheck.skills[0]).toMatchObject({ name: "combat-feel", categories: ["feel", "testing"], errors: [], warnings: [] });
    expect(okCheck.skills[0]!.estimatedTokens).toBeGreaterThan(0);

    // Warnings (>300 chars, unquoted YAML colon, showcase link, script secret/path, metadata typos) surface cleanly.
    mkdirSync(path.join(draftDir, "scripts"), { recursive: true });
    writeFileSync(path.join(draftDir, "README.md"), "# Human README\n");
    writeFileSync(path.join(draftDir, "scripts", "helper.sh"), "#!/bin/sh\necho /Users/alice/ref.png sk-1234567890abcdefghijklmno\n");
    writeFileSync(
      path.join(draftDir, "SKILL.md"),
      `---\nname: combat-feel\ndescription: Unquoted colon: ${"a".repeat(310)}\nmetadata:\n  ohmygame-categories: BAD_CAT audio genres feel levels testing\n  ohmygame-icon: icon.svg\n---\nSee [readme](README.md) and apply concrete rules.\n`,
    );
    const warnCheck = (await client(temp).run("skill_check", { folder: draftDir })).data as { ok: boolean; warnings: string[] };
    expect(warnCheck.ok).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("300"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("strict YAML"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("stripped from agent sessions"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("scripts/helper.sh") && w.includes("API key"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("scripts/helper.sh") && w.includes("absolute path"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("invalid category slug") && w.includes("BAD_CAT"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("unrecognized category slug") && w.includes("audio"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("recommended 1–3"))).toBe(true);
    expect(warnCheck.warnings.some((w) => w.includes("ohmygame-icon"))).toBe(true);
    rmSync(path.join(draftDir, "scripts"), { recursive: true, force: true });
    rmSync(path.join(draftDir, "README.md"), { force: true });

    // Reserved name `ohmygame` fails skill_check.
    const reservedDir = path.join(temp, "drafts", "ohmygame");
    mkdirSync(reservedDir, { recursive: true });
    writeFileSync(path.join(reservedDir, "SKILL.md"), "---\nname: ohmygame\ndescription: Reserved name test.\n---\nBody text long enough to check.\n");
    await expect(client(temp).run("skill_check", { folder: reservedDir })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("reserved") },
    });
    rmSync(reservedDir, { recursive: true, force: true });

    // Existing sibling Skill link with missing target file warns cleanly.
    const siblingRoot = path.join(temp, "drafts", "col");
    mkdirSync(path.join(siblingRoot, "alpha"), { recursive: true });
    mkdirSync(path.join(siblingRoot, "beta"), { recursive: true });
    writeFileSync(path.join(siblingRoot, "alpha", "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill.\n---\nSee [missing](../beta/nope.md) for details.\n");
    writeFileSync(path.join(siblingRoot, "beta", "SKILL.md"), "---\nname: beta\ndescription: Beta skill.\n---\nBeta workflow rules and checks.\n");
    const siblingCheck = (await client(temp).run("skill_check", { folder: siblingRoot })).data as { ok: boolean; warnings: string[] };
    expect(siblingCheck.ok).toBe(true);
    expect(siblingCheck.warnings.some((w) => w.includes("../beta/nope.md"))).toBe(true);
    rmSync(siblingRoot, { recursive: true, force: true });

    // Hard errors (>1024 chars, missing sibling Skill link, name mismatch, symlink inside folder) fail skill_check.
    writeFileSync(
      path.join(draftDir, "SKILL.md"),
      `---\nname: wrong-name\ndescription: ${"b".repeat(1030)}\n---\nSee [guide](references/missing.md) and [sib](../other/SKILL.md).\n`,
    );
    await expect(client(temp).run("skill_check", { folder: draftDir })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringMatching(/wrong-name.*combat-feel[\s\S]*1024[\s\S]*sibling Skill "other"[\s\S]*missing\.md/s) },
    });

    // Restore valid SKILL.md and link in dev mode.
    writeFileSync(path.join(draftDir, "SKILL.md"), "---\nname: combat-feel\ndescription: Heavy combat feedback\n---\nAdd hitstop.\n");
    if (linkIfAllowed("/etc/hosts", path.join(draftDir, "bad-link"))) {
      await expect(client(temp).run("skill_check", { folder: draftDir })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("Symlinks") } });
      rmSync(path.join(draftDir, "bad-link"));
    }

    const preview = await client(temp).call("skill_dev", { folder: draftDir });
    expect(preview).toMatchObject({ ok: false, confirm: expect.anything() });
    await client(temp).run("skill_dev", { folder: draftDir }, { yes: true });
    const linkPath = path.join(home, "skills", "combat-feel");
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);

    // Edits in source folder immediately show through `skill_show` and `skill_list`.
    writeFileSync(path.join(draftDir, "SKILL.md"), "---\nname: combat-feel\ndescription: Crisp combat feedback v2\n---\nAdd 50ms hitstop.\n");
    const listedDev = ((await client(game).run("skill_list")).data as { skills: { name: string; description: string; dev?: true; on: boolean; mode?: string }[] }).skills;
    expect(listedDev.find((s) => s.name === "combat-feel")).toMatchObject({ description: "Crisp combat feedback v2", dev: true, on: true, mode: "always" });

    // `skill_mode on-demand`: 0 tokens (off) by default in game projects until enabled via `skill_enable`.
    await client(temp).run("skill_mode", { name: "combat-feel", mode: "on-demand" });
    const afterOnDemand = ((await client(game).run("skill_list")).data as { skills: { name: string; on: boolean; off?: string; mode?: string }[] }).skills;
    expect(afterOnDemand.find((s) => s.name === "combat-feel")).toMatchObject({ on: false, off: "on-demand", mode: "on-demand" });
    expect(sessionSkills(home, game).some((f) => f.endsWith(`${path.sep}combat-feel`))).toBe(false);

    await client(game).run("skill_enable", { name: "combat-feel", enabled: true });
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toEqual({ skills: { "combat-feel": true } });
    expect(sessionSkills(home, game).some((f) => f.endsWith(`${path.sep}combat-feel`))).toBe(true);
    await client(game).run("skill_enable", { name: "combat-feel", enabled: false });
    expect(JSON.parse(readFileSync(path.join(game, "ohmygame.json"), "utf8"))).toEqual({});

    // `skill_remove` unlinks the dev symlink without touching the author's source files.
    await client(temp).run("skill_remove", { name: "combat-feel" }, { yes: true });
    expect(existsSync(linkPath)).toBe(false);
    expect(existsSync(path.join(draftDir, "SKILL.md"))).toBe(true);
  });

  test("Skill Studio lifecycle: project_new --kind skill, project_skill, skill_lab, rename relocation, studio promotion, and .claude/skills adoption", async () => {
    await client(game).run("project_init", {}, { yes: true });
    // Create a Skill Studio without an explicit folder → lands under `<home>/skill-projects/`, starts as unlinked Draft.
    const made = (await client(temp).run("project_new", { kind: "skill" })).data as { root: string; kind: string };
    expect(made.kind).toBe("skill");
    expect(realpathSync(path.dirname(made.root))).toBe(realpathSync(path.join(home, "skill-projects")));
    expect(JSON.parse(readFileSync(path.join(made.root, "ohmygame.json"), "utf8"))).toEqual({ skill: "skills" });
    expect(existsSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "authoring-guide.md"))).toBe(true);
    expect(existsSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "metadata-and-packaging.md"))).toBe(true);
    expect(existsSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "sandbox-lab.md"))).toBe(true);
    // Built-in authoring guide lists all canonical Discover categories directly in SKILL.md and never teaches the invalid `audio` category slug.
    const studioMetaSkill = readFileSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "SKILL.md"), "utf8");
    const studioMetaRef = readFileSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "metadata-and-packaging.md"), "utf8");
    expect(studioMetaSkill).toContain("ohmygame-categories");
    for (const id of SKILL_CATEGORY_IDS) {
      expect(studioMetaSkill).toContain(`\`${id}\``);
      expect(studioMetaRef).toContain(`\`${id}\``);
    }
    expect(studioMetaSkill).not.toContain("`audio`");
    expect(studioMetaRef).not.toContain("`audio`");
    expect(existsSync(path.join(made.root, "sandbox", "ohmygame.json"))).toBe(true);

    // Skill Studios reject `project_icon` and `project_cover` writes with clear ownership guidance.
    await expect(client(made.root).run("project_icon", { symbol: "rocket" })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("Skill Studios do not use project icon") },
    });
    await expect(client(made.root).run("project_cover", { auto: true })).rejects.toMatchObject({
      body: { code: "invalid_input", message: expect.stringContaining("Skill Studios do not use project cover") },
    });
    expect((await client(made.root).run("project_icon", {})).data).toMatchObject({ kind: "skill" });

    // Skill metadata (`displayName`, `categories`, local `cover.*`) flows through `project_list --skills` and `project_skill`.
    writeFileSync(
      path.join(made.root, "skills", "my-skill", "SKILL.md"),
      '---\nname: my-skill\ndescription: "Test studio skill."\nmetadata:\n  ohmygame-title: Studio Demo\n  ohmygame-categories: genres feel\n---\n\nConcrete steps for testing.\n',
    );
    writeFileSync(path.join(made.root, "skills", "my-skill", "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // Separate from game projects in `project_list` and excluded from `skill_list --everywhere` project scans.
    const gamesOnly = ((await client(temp).run("project_list", {})).data as { projects: { kind: string; root: string }[] }).projects;
    expect(gamesOnly.some((p) => p.root === made.root)).toBe(false);
    const studiosOnly = ((await client(temp).run("project_list", { skills: true })).data as {
      projects: { kind: string; skill?: true; root: string; skillInfo?: { name: string; slug?: string; displayName?: Record<string, string>; categories?: string[]; cover?: string } }[];
    }).projects;
    expect(studiosOnly).toHaveLength(1);
    expect(studiosOnly[0]).toMatchObject({
      kind: "skill",
      skill: true,
      root: made.root,
      skillInfo: {
        name: "my-skill",
        slug: path.basename(made.root),
        displayName: { en: "Studio Demo" },
        categories: ["genres", "feel"],
        cover: "skills/my-skill/cover.png",
      },
    });
    const everywhere = (await client(temp).run("skill_list", { everywhere: true })).data as { projects: { root: string }[] };
    expect(everywhere.projects.some((p) => p.root === made.root)).toBe(false);

    // `project_skill` reports Draft status, metadata, cover, readableReadmes (skipping empty, invalid-UTF-8, and symlinked READMEs), token budget, and refreshes `ohmygame-skill` references.
    const studioSkillDir = path.join(made.root, "skills", "my-skill");
    writeFileSync(path.join(studioSkillDir, "README.md"), "# Studio Demo\n\nHuman overview.\n");
    writeFileSync(path.join(studioSkillDir, "README.zh-CN.md"), "   \n");
    writeFileSync(path.join(studioSkillDir, "README.ko.md"), Buffer.from([0xff, 0xfe, 0xfd]));
    rmSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "sandbox-lab.md"));
    const initialStudio = ((await client(made.root).run("project_skill", {})).data as {
      studio: { skills: { name: string; linked: boolean; categories?: string[]; cover?: string; filesList: string[]; readableReadmes: string[] }[]; folder: string };
    }).studio;
    expect(initialStudio.skills[0]).toMatchObject({
      name: "my-skill",
      linked: false,
      categories: ["genres", "feel"],
      cover: "skills/my-skill/cover.png",
      readableReadmes: ["README.md"],
    });
    expect(initialStudio.skills[0]?.filesList).toEqual(expect.arrayContaining(["SKILL.md", "README.md", "README.zh-CN.md", "README.ko.md"]));
    writeFileSync(path.join(studioSkillDir, "README.zh-CN.md"), "# 工作室演示\n\n中文说明。\n");
    expect(((await client(made.root).run("project_skill", {})).data as { studio: { skills: { readableReadmes: string[] }[] } }).studio.skills[0]?.readableReadmes).toEqual([
      "README.md",
      "README.zh-CN.md",
    ]);
    expect(existsSync(path.join(made.root, ".agents", "skills", "ohmygame-skill", "references", "sandbox-lab.md"))).toBe(true);
    await client(made.root).run("skill_dev", { folder: initialStudio.folder }, { yes: true });
    // `skill_list`, `skill_show`, and `GET /v1/skill-cover` expose local covers for dev-linked Studio Skills and reject unauthenticated/unsafe requests.
    const coverBytes = readFileSync(path.join(studioSkillDir, "cover.png"));
    const listedGlobal = ((await client(temp).run("skill_list", {})).data as { skills: { name: string; scope: string; cover?: string; coverVersion?: string }[] }).skills.find(
      (each) => each.name === "my-skill" && each.scope === "global",
    );
    expect(listedGlobal).toMatchObject({ name: "my-skill", scope: "global", cover: "cover.png", coverVersion: expect.stringMatching(/^\d+-\d+$/) });
    expect((await client(temp).run("skill_show", { name: "my-skill", scope: "global" })).data).toMatchObject({
      skill: { name: "my-skill", cover: "cover.png", coverVersion: listedGlobal!.coverVersion },
    });
    const coverQuery = new URLSearchParams({ name: "my-skill", scope: "global", v: listedGlobal!.coverVersion! });
    const unauthCover = await fetch(`${engine.url}/v1/skill-cover?${coverQuery}`);
    expect(unauthCover.status).toBe(401);
    const devCoverRes = await fetch(`${engine.url}/v1/skill-cover?${coverQuery}`, { headers: { authorization: `Bearer ${engine.token}` } });
    expect(devCoverRes.status).toBe(200);
    expect(devCoverRes.headers.get("content-type")).toBe("image/png");
    expect(devCoverRes.headers.get("cache-control")).toContain("immutable");
    expect(devCoverRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(devCoverRes.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await devCoverRes.arrayBuffer()).equals(coverBytes)).toBe(true);
    const etag = devCoverRes.headers.get("etag")!;
    expect((await fetch(`${engine.url}/v1/skill-cover?${coverQuery}`, { headers: { authorization: `Bearer ${engine.token}`, "if-none-match": etag } })).status).toBe(304);
    expect((await fetch(`${engine.url}/v1/skill-cover?name=my-skill&scope=bogus`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);
    expect((await fetch(`${engine.url}/v1/skill-cover?name=..%2Fmy-skill&scope=global`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);
    // `project_skill` and `skill_show` share one strict local README policy (skipping invalid UTF-8 and interior symlinks).
    const linkedReadme = linkIfAllowed(path.join(studioSkillDir, "README.md"), path.join(studioSkillDir, "README.fr.md"));
    expect(((await client(made.root).run("project_skill", {})).data as { studio: { skills: { readableReadmes: string[] }[] } }).studio.skills[0]?.readableReadmes).toEqual([
      "README.md",
      "README.zh-CN.md",
    ]);
    expect((await client(temp).run("skill_show", { name: "my-skill", locale: "ko" })).data).toMatchObject({ readmeFile: "README.md" });
    if (linkedReadme) {
      expect((await client(temp).run("skill_show", { name: "my-skill", locale: "fr" })).data).toMatchObject({ readmeFile: "README.md" });
      rmSync(path.join(studioSkillDir, "README.fr.md"));
    }
    rmSync(path.join(studioSkillDir, "README.ko.md"));
    expect(((await client(made.root).run("project_skill", {})).data as { studio: { skills: { linked: boolean }[] } }).studio.skills[0]?.linked).toBe(true);
    // Authoring chat inside a Skill Studio auto-excludes its own dev-linked Skill from sessionSkills.
    expect(sessionSkills(home, made.root).some((f) => path.basename(f) === "my-skill")).toBe(false);
    expect(sessionSkills(home, made.root).some((f) => path.basename(f) === "ohmygame-skill")).toBe(true);

    const renamedRoot = ((await client(made.root).run("project_rename", { name: "renamed-studio" })).data as { root: string }).root;
    expect(((await client(renamedRoot).run("project_skill", {})).data as { studio: { skills: { name: string; linked: boolean }[] } }).studio.skills[0]).toMatchObject({
      name: "my-skill",
      linked: true,
    });

    // `skill_lab` saves, lists, and resets `sandbox/` without registering `sandbox/` as a project.
    await client(renamedRoot).run("skill_lab", {
      action: "save",
      cases: [{ id: "c1", prompt: "Build an arcade prototype", mode: "natural" }],
    });
    expect(((await client(renamedRoot).run("skill_lab", { action: "list" })).data as { cases: { id: string }[] }).cases).toHaveLength(1);
    writeFileSync(path.join(renamedRoot, "sandbox", "scratch.txt"), "temp");
    await client(renamedRoot).run("skill_lab", { action: "reset" });
    expect(existsSync(path.join(renamedRoot, "sandbox", "scratch.txt"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(renamedRoot, "sandbox", "ohmygame.json"), "utf8"))).toEqual({ sandbox: true });
    // Calling a project command inside sandbox/ must NOT add sandbox/ to ProjectRegistry.
    await client(path.join(renamedRoot, "sandbox")).run("project_files", {});
    const allAfterSandbox = ((await client(temp).run("project_list", { all: true })).data as { projects: { root: string }[] }).projects;
    expect(allAfterSandbox.some((p) => p.root.endsWith(`${path.sep}sandbox`))).toBe(false);

    // Promote a game project's own Skill (move vs copy) and adopt `.claude/skills`.
    skill(path.join(game, ".agents/skills"), "shader-tips", "name: shader-tips\ndescription: Shader tricks");
    const projectCoverBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    writeFileSync(path.join(game, ".agents/skills/shader-tips/cover.webp"), projectCoverBytes);
    const listedWithProjectCover = (await client(temp).run("skill_list", { everywhere: true })).data as {
      projects: { root: string; skills: { name: string; scope: string; cover?: string; coverVersion?: string }[] }[];
    };
    const projectSkillMeta = listedWithProjectCover.projects.find((p) => p.root === game)?.skills.find((s) => s.name === "shader-tips");
    expect(projectSkillMeta).toMatchObject({ name: "shader-tips", scope: "project", cover: "cover.webp", coverVersion: expect.stringMatching(/^\d+-\d+$/) });
    const projCoverRes = await fetch(
      `${engine.url}/v1/skill-cover?${new URLSearchParams({ name: "shader-tips", scope: "project", root: game, v: projectSkillMeta!.coverVersion! })}`,
      { headers: { authorization: `Bearer ${engine.token}` } },
    );
    expect(projCoverRes.status).toBe(200);
    expect(projCoverRes.headers.get("content-type")).toBe("image/webp");
    expect(Buffer.from(await projCoverRes.arrayBuffer()).equals(projectCoverBytes)).toBe(true);
    // Reject unregistered project roots, missing project root, and interior symlinked covers.
    expect(
      (await fetch(`${engine.url}/v1/skill-cover?${new URLSearchParams({ name: "shader-tips", scope: "project", root: temp })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status,
    ).toBe(404);
    expect(
      (await fetch(`${engine.url}/v1/skill-cover?${new URLSearchParams({ name: "shader-tips", scope: "project" })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status,
    ).toBe(404);
    skill(path.join(game, ".claude/skills"), "claude-helper", "name: claude-helper\ndescription: Claude notes");
    const linkedCover = linkIfAllowed(path.join(game, ".agents/skills/shader-tips/cover.webp"), path.join(game, ".claude/skills/claude-helper/cover.webp"));
    if (linkedCover) {
      const claudeSkill = ((await client(game).run("skill_list", {})).data as { skills: { name: string; cover?: string }[] }).skills.find((s) => s.name === "claude-helper");
      expect(claudeSkill?.cover).toBeUndefined();
      expect(
        (await fetch(`${engine.url}/v1/skill-cover?${new URLSearchParams({ name: "claude-helper", scope: "project", root: game })}`, { headers: { authorization: `Bearer ${engine.token}` } })).status,
      ).toBe(404);
      rmSync(path.join(game, ".claude/skills/claude-helper/cover.webp"));
    }

    // Copy to Studio leaves the project copy intact.
    const copiedStudio = (await client(game).run("skill_studio", { name: "shader-tips", scope: "project", action: "copy" })).data as { root: string; linked: boolean };
    expect(copiedStudio.linked).toBe(false);
    expect(existsSync(path.join(game, ".agents/skills/shader-tips/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(copiedStudio.root, "skills/shader-tips/SKILL.md"))).toBe(true);

    // Move to Studio removes the project copy and hot-links globally so the game project still gets it.
    const movedStudio = (await client(game).run("skill_studio", { name: "shader-tips", scope: "project", action: "move" })).data as { root: string; linked: boolean };
    expect(movedStudio.linked).toBe(true);
    expect(existsSync(path.join(game, ".agents/skills/shader-tips"))).toBe(false);
    expect(sessionSkills(home, game).some((f) => path.basename(f) === "shader-tips")).toBe(true);
    // Calling `skill_studio` again on that already dev-linked global Skill jumps straight to the existing Studio.
    const reopened = (await client(temp).run("skill_studio", { name: "shader-tips", scope: "global", action: "move" })).data as { root: string; existing?: boolean };
    expect(reopened).toMatchObject({ root: movedStudio.root, existing: true });

    // Moving a dev-linked global Skill into a game project is refused so symlinks never leak into `.agents/skills/`.
    await expect(client(game).run("skill_move", { name: "shader-tips", to: "project" }, { yes: true })).rejects.toThrow(/dev-linked/);

    // Moving a globally disabled external dev-linked Skill into a Studio preserves its disabled + on-demand settings and keeps the external folder intact.
    const externalDir = path.join(temp, "external-lase");
    skill(temp, "external-lase", "name: external-lase\ndescription: External dev skill");
    await client(temp).run("skill_dev", { folder: externalDir, mode: "on-demand" }, { yes: true });
    await client(temp).run("skill_enable", { name: "external-lase", enabled: false, global: true }, { yes: true });
    const migratedExternal = (await client(temp).run("skill_studio", { name: "external-lase", scope: "global", action: "move" })).data as { root: string; linked: boolean };
    expect(migratedExternal.linked).toBe(true);
    expect(existsSync(path.join(externalDir, "SKILL.md"))).toBe(true);
    const afterExternalMove = ((await client(temp).run("skill_list", {})).data as { skills: { name: string; off?: string; mode?: string; dev?: boolean; source?: string }[] }).skills.find(
      (s) => s.name === "external-lase",
    );
    expect(afterExternalMove).toMatchObject({ name: "external-lase", dev: true, off: "disabled", mode: "on-demand" });
    expect(realpathSync(afterExternalMove!.source!)).toBe(realpathSync(path.join(migratedExternal.root, "skills", "external-lase")));

    // Adopt `.claude/skills` into `.agents/skills` via `skill_move --to agents` (non-destructive copy).
    await client(game).run("skill_move", { name: "claude-helper", to: "agents" }, { yes: true });
    expect(existsSync(path.join(game, ".claude/skills/claude-helper/SKILL.md"))).toBe(true);
    expect(existsSync(path.join(game, ".agents/skills/claude-helper/SKILL.md"))).toBe(true);
  });

  test("clean-room Sandbox Lab isolates ohmygame/skill-lab and ohmygame/skill-lab-baseline chats and serves sandbox/index.html", async () => {
    // Restart engine with chat + preview modules so we verify real Sandbox Lab staging and preview routing.
    await engine.close();
    engine = await startEngine({
      home,
      modules: [projectModule(), previewModule(), skillsModule(), chatModule({ drivers: { fake: fakeDriver } })],
    });
    // Add an unrelated global Skill to prove Sandbox Lab filters it out completely.
    skill(path.join(home, "skills"), "unrelated-global", "name: unrelated-global\ndescription: Must not enter clean-room lab");
    const made = (await client(temp).run("project_new", { kind: "skill", folder: path.join(temp, "lab-studio") })).data as { root: string };
    const studioRoot = made.root;

    // 1. Candidate lab chat (`ohmygame/skill-lab`): stages ONLY `ohmygame` + studio candidate skill (`lab-studio`), NO unrelated global skill, NO `ohmygame-skill`.
    const candidateChat = (await client(studioRoot).run("chat_start", { agent: "fake", panel: "ohmygame/skill-lab" })).data as { id: string };
    const candidateInst = (await client(studioRoot).run("chat_instructions", { chat: candidateChat.id })).data as { skills: string[] };
    expect(candidateInst.skills).toEqual(["ohmygame", "lab-studio"]);

    // 2. Baseline lab chat (`ohmygame/skill-lab-baseline`): stages ONLY `ohmygame`, EXCLUDES `lab-studio` for true A/B comparison.
    const baselineChat = (await client(studioRoot).run("chat_start", { agent: "fake", panel: "ohmygame/skill-lab-baseline" })).data as { id: string };
    const baselineInst = (await client(studioRoot).run("chat_instructions", { chat: baselineChat.id })).data as { skills: string[] };
    expect(baselineInst.skills).toEqual(["ohmygame"]);

    // 3. Normal authoring chat in the Skill Studio: includes `ohmygame`, `ohmygame-skill`, and `unrelated-global`, but NOT `lab-studio` even when dev-linked.
    await client(studioRoot).run("skill_dev", { folder: path.join(studioRoot, "skills") }, { yes: true });
    const authorChat = (await client(studioRoot).run("chat_start", { agent: "fake" })).data as { id: string };
    const authorInst = (await client(studioRoot).run("chat_instructions", { chat: authorChat.id })).data as { skills: string[] };
    expect(authorInst.skills).toContain("ohmygame-skill");
    expect(authorInst.skills).not.toContain("lab-studio");

    // 4. Preview serves `<studio>/sandbox/index.html` when a test game is built inside `sandbox/`.
    writeFileSync(path.join(studioRoot, "sandbox", "index.html"), "<title>Sandbox Game</title><h1>Lab</h1>");
    const preview = (await client(studioRoot).run("preview", {})).data as { url: string; page?: boolean };
    expect(preview.page).toBe(true);
    expect(await (await fetch(preview.url)).text()).toContain("<title>Sandbox Game</title>");

    // 5. Chat owner resolution maps `<studio>/sandbox` (and nested subdirs) back to `<studio>` while keeping unrelated nested projects isolated.
    const { chatOwnerProjectSync } = await import("../packages/engine/src/project/paths.ts");
    mkdirSync(path.join(studioRoot, "sandbox", "src"), { recursive: true });
    expect(chatOwnerProjectSync(path.join(studioRoot, "sandbox"))).toBe(studioRoot);
    expect(chatOwnerProjectSync(path.join(studioRoot, "sandbox", "src"))).toBe(studioRoot);
    const independentNested = path.join(studioRoot, "nested-game");
    mkdirSync(independentNested, { recursive: true });
    writeFileSync(path.join(independentNested, "ohmygame.json"), "{}\n");
    expect(chatOwnerProjectSync(independentNested)).toBe(independentNested);
  });

  test("readSkill rejects interior symlinked SKILL.md while allowing symlinked Skill folders and sameSkillFile compares bytes", () => {
    const outside = path.join(temp, "outside-skill.md");
    writeFileSync(outside, "---\nname: linked-md\ndescription: Outside target\n---\nSecret.\n");
    const badFolder = path.join(temp, "bad-skill");
    mkdirSync(badFolder, { recursive: true });
    if (linkIfAllowed(outside, path.join(badFolder, "SKILL.md"))) {
      expect(readSkill(badFolder)).toBeUndefined();
    }

    const realFolder = path.join(temp, "real-skill");
    skill(temp, "real-skill", "name: real-skill\ndescription: Valid skill");
    const copyFolder = path.join(temp, "copy-skill");
    skill(temp, "copy-skill", "name: real-skill\ndescription: Valid skill");
    const diffFolder = path.join(temp, "diff-skill");
    skill(temp, "diff-skill", "name: real-skill\ndescription: Different");
    expect(sameSkillFolder(realFolder, copyFolder)).toBe(true);
    expect(sameSkillFolder(realFolder, diffFolder)).toBe(false);
    // Identical SKILL.md with different supporting scripts must NOT deduplicate.
    mkdirSync(path.join(copyFolder, "scripts"), { recursive: true });
    writeFileSync(path.join(copyFolder, "scripts", "extra.sh"), "echo extra\n");
    expect(sameSkillFolder(realFolder, copyFolder)).toBe(false);
    rmSync(path.join(copyFolder, "scripts"), { recursive: true });

    const linkedFolder = path.join(temp, "linked-skill");
    if (linkIfAllowed(realFolder, linkedFolder)) {
      expect(readSkill(linkedFolder)).toMatchObject({ name: "real-skill", description: "Valid skill" });
      expect(sameSkillFolder(linkedFolder, copyFolder)).toBe(true);
    }
  });

  test("install() revalidates expectations before swap and rolls back folder swaps & staging dirs on copy or metadata write failure", async () => {
    const installHome = path.join(temp, "install-home");
    mkdirSync(path.join(installHome, "skills"), { recursive: true });
    const srcV1 = path.join(temp, "src-v1");
    const srcV2 = path.join(temp, "src-v2");
    skill(srcV1, "alpha", "name: alpha\ndescription: Version 1");
    skill(srcV2, "alpha", "name: alpha\ndescription: Version 2");
    skill(srcV2, "extra", "name: extra\ndescription: Extra dep");

    // Seed v1 install cleanly.
    await installSkills(
      installHome,
      { scope: "global" },
      { skills: [], source: "market:ada/alpha", done: () => {} },
      [{ name: "alpha", description: "Version 1", folder: path.join(srcV1, "alpha"), scripts: false, id: "ada/alpha", version: "v1" }],
      true,
    );
    const v1Hash = hashSkillFolder(path.join(installHome, "skills", "alpha"));

    // 1. Expectation mismatch (edited target or newly created dep) fails with `conflict` without mutating targets or leaving staging dirs.
    await expect(
      installSkills(
        installHome,
        { scope: "global" },
        { skills: [], source: "market:ada/alpha", done: () => {} },
        [{ name: "alpha", description: "Version 2", folder: path.join(srcV2, "alpha"), scripts: false, id: "ada/alpha", version: "v2" }],
        true,
        { alpha: { sha256: "stale-hash" } },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(path.join(installHome, "skills", "alpha", "SKILL.md"), "utf8")).toContain("Version 1");
    expect(readdirSync(path.join(installHome, "skills")).filter((e) => e.startsWith(".ohmygame-"))).toEqual([]);

    skill(path.join(installHome, "skills"), "extra", "name: extra\ndescription: Local extra");
    await expect(
      installSkills(
        installHome,
        { scope: "global" },
        { skills: [], source: "market:ada/alpha", done: () => {} },
        [
          { name: "alpha", description: "Version 2", folder: path.join(srcV2, "alpha"), scripts: false, id: "ada/alpha", version: "v2" },
          { name: "extra", description: "Extra dep", folder: path.join(srcV2, "extra"), scripts: false, id: "ada/extra", version: "v1" },
        ],
        true,
        { alpha: { sha256: v1Hash }, extra: { absent: true } },
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(readFileSync(path.join(installHome, "skills", "extra", "SKILL.md"), "utf8")).toContain("Local extra");
    expect(readdirSync(path.join(installHome, "skills")).filter((e) => e.startsWith(".ohmygame-"))).toEqual([]);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // 2. Partial copy failure cleans up `.ohmygame-staging-*` directories.
      const brokenSrc = path.join(temp, "broken-src");
      skill(brokenSrc, "broken", "name: broken\ndescription: Broken");
      const unreadable = path.join(brokenSrc, "broken", "secret.txt");
      writeFileSync(unreadable, "locked");
      chmodSync(unreadable, 0o000);
      try {
        await expect(
          installSkills(
            installHome,
            { scope: "global" },
            { skills: [], source: brokenSrc, done: () => {} },
            [{ name: "broken", description: "Broken", folder: path.join(brokenSrc, "broken"), scripts: false }],
            true,
          ),
        ).rejects.toThrow();
        expect(readdirSync(path.join(installHome, "skills")).filter((e) => e.startsWith(".ohmygame-"))).toEqual([]);
      } finally {
        chmodSync(unreadable, 0o644);
      }

      // 3. Failure persisting `skills.json` AFTER folder swap rolls back `alpha` to v1 and removes staging/backup dirs.
      chmodSync(installHome, 0o555);
      try {
        await expect(
          installSkills(
            installHome,
            { scope: "global" },
            { skills: [], source: "market:ada/alpha", done: () => {} },
            [{ name: "alpha", description: "Version 2", folder: path.join(srcV2, "alpha"), scripts: false, id: "ada/alpha", version: "v2" }],
            true,
            { alpha: { sha256: v1Hash } },
          ),
        ).rejects.toThrow();
      } finally {
        chmodSync(installHome, 0o755);
      }
      expect(readFileSync(path.join(installHome, "skills", "alpha", "SKILL.md"), "utf8")).toContain("Version 1");
      expect(readdirSync(path.join(installHome, "skills")).filter((e) => e.startsWith(".ohmygame-"))).toEqual([]);
    }
  });

  test("skill_add strips quotes, skips non-skill folders, and preserves uploaded ZIP on failure for retry", async () => {
    const c = new EngineClient({ url: engine.url, token: engine.token, cwd: game });
    const src = path.join(temp, "中文技能");
    skill(src, "zip-retry", "name: zip-retry\ndescription: Retryable skill");
    const quotedInstall = await c.run("skill_add", { source: `"${src}"` }, { yes: true });
    expect((quotedInstall.data as { skills: { name: string }[] }).skills.map((s) => s.name)).toEqual(["zip-retry"]);

    // Pack the same skill into <home>/uploads/retry.zip: first install without replace fails with conflict,
    // keeping the uploaded ZIP intact so retrying with replace succeeds and then removes the upload.
    const uploads = path.join(home, "uploads");
    mkdirSync(uploads, { recursive: true });
    const zipPath = path.join(uploads, "retry.zip");
    const skillMd = path.join(src, "zip-retry", "SKILL.md");
    await writeZip(src, [{ path: "zip-retry/SKILL.md", bytes: readFileSync(skillMd).length, source: skillMd }], zipPath);
    await expect(c.run("skill_add", { source: zipPath }, { yes: true })).rejects.toMatchObject({ body: { code: "conflict" } });
    expect(existsSync(zipPath)).toBe(true);

    const retried = await c.run("skill_add", { source: zipPath, replace: true }, { yes: true });
    expect((retried.data as { skills: { name: string }[] }).skills.map((s) => s.name)).toEqual(["zip-retry"]);
    expect(existsSync(zipPath)).toBe(false);
  });
});

/** Builds a minimal valid gzipped ustar tar archive with a single file entry at arbitrary `entryName`. */
function makeRawTarGz(entryName: string, content: string): Buffer {
  const data = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(entryName, 0, Math.min(entryName.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.fill(0x20, 148, 156); // checksum placeholder
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  const tar = Buffer.concat([header, data, pad, Buffer.alloc(1024, 0)]);
  return gzipSync(tar);
}
