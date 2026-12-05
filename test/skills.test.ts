// Skills: the ones agents get in a project and outside one, and installing them from a folder, a zip, the market and
// GitHub (skills/library.ts, install.ts, market.ts, module.ts).
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineClient } from "../packages/client/src/index.ts";
import { projectModule, skillsModule, startEngine, writeZip, type RunningEngine } from "../packages/engine/src/index.ts";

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
  engine = await startEngine({ home, modules: [projectModule(), skillsModule()] });
});

afterEach(async () => {
  await engine.close();
  server?.close();
  server = undefined;
  for (const name of ["OMG_SKILLS_URL", "OMG_SKILLS_KEYS", "OMG_GITHUB_API"]) delete process.env[name];
  rmSync(temp, { recursive: true, force: true });
});

let server: Server | undefined;
/** A web server answering `routes` by path; returns its address. */
async function serve(routes: Record<string, { status?: number; body?: Buffer | string; location?: string }>): Promise<string> {
  server = createServer((request, response) => {
    const route = routes[request.url!.split("?")[0]!];
    if (!route) return void response.writeHead(404).end();
    response.writeHead(route.status ?? 200, route.location ? { location: route.location } : {}).end(route.body ?? "");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

const client = (cwd = game) => new EngineClient({ url: engine.url, token: engine.token, cwd });
const add = (input: Record<string, unknown>, cwd = game) => client(cwd).run("skill_add", input, { yes: true });

const list = async (cwd: string) => {
  const result = await new EngineClient({ url: engine.url, token: engine.token, cwd }).run("skill_list");
  return { text: result.text, skills: (result.data as { skills: { name: string; scope: string; on: boolean; off?: string; agents: string[]; description: string }[] }).skills };
};

test("lists OhMyGame's own, the ones for every project and the project's, and which apply there", async () => {
  skill(path.join(home, "skills"), "hit-feel", "name: hit-feel\ndescription: >\n  Makes hits feel heavy:\n  shake, pause, flash.");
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
  expect(inside.skills.find((each) => each.name === "hit-feel")?.description).toBe("Makes hits feel heavy: shake, pause, flash.");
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
  });

  test("from a zip; a Skill with a link in it is refused", async () => {
    const source = path.join(temp, "zipped");
    skill(source, "pixel", "name: pixel\ndescription: Pixels");
    await writeZip(source, [{ path: "pixel/SKILL.md", bytes: readFileSync(path.join(source, "pixel/SKILL.md")).length }], path.join(temp, "pixel.zip"));
    await add({ source: path.join(temp, "pixel.zip") });
    expect(existsSync(path.join(home, "skills/pixel/SKILL.md"))).toBe(true);
    symlinkSync("/etc/hosts", path.join(source, "pixel/hosts"));
    await expect(add({ source, replace: true })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("link") } });
  });

  test("from the market by publisher/name, with the Skills it links to, only as its signature and digest say", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    process.env.OMG_SKILLS_KEYS = JSON.stringify({ "test-1": publicKey.export({ format: "der", type: "spki" }).toString("base64") });
    const packs = path.join(temp, "packs");
    const routes: Record<string, { status?: number; body?: Buffer | string; location?: string }> = {};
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
    const skills = [{ ...(await entry("juice", ["ada/feel"])), cover: "covers/juice.png", motion: "https://elsewhere.example/juice.mp4" }, await entry("feel"), await entry("bent", [], true)];
    const unsigned = await entry("sneaky");
    unsigned.release.signature = Buffer.alloc(64).toString("base64");
    const origin = await serve(routes);
    for (const each of [...skills, unsigned]) each.release.url = `${origin}/skills/packages/${each.name}.zip`;
    const index = Buffer.from(JSON.stringify({ schemaVersion: 2, categories: [], publishers: {}, collections: [], skills: [...skills, unsigned] }));
    const digest = createHash("sha256").update(index).digest("hex");
    routes[`/skills/v2/index.${digest}.json`] = { body: index };
    routes["/skills/v2/index.json"] = { body: JSON.stringify({ schemaVersion: 1, latest: `index.${digest}.json`, sha256: digest }) };
    process.env.OMG_SKILLS_URL = `${origin}/skills/v2/index.json`;

    // The listing: signed Skills only, pictures from the market's own host as addresses, which ones are installed.
    const market = async () => (await client().run("skill_market", {})).data as { skills: { id: string; cover?: string; motion?: string }[]; installed: string[]; saved?: boolean };
    const before = await market();
    expect(before.skills.map((each) => each.id)).toEqual(["ada/juice", "ada/feel", "ada/bent"]);
    expect(before.skills[0]).toMatchObject({ cover: `${origin}/skills/v2/covers/juice.png` });
    expect(before.skills[0]).not.toHaveProperty("motion");
    expect(before.installed).toEqual([]);

    expect((await add({ source: "ada/juice", project: true })).text).toBe("Installed juice, feel in game");
    expect((await market()).installed.sort()).toEqual(["ada/feel", "ada/juice"]);
    const { skills: listed } = (await client().run("skill_list")).data as { skills: { name: string; id?: string; source?: string }[] };
    expect(listed.find((each) => each.name === "juice")).toMatchObject({ id: "ada/juice", source: "market:ada/juice" });
    await expect(add({ source: "ada/bent" })).rejects.toMatchObject({ body: { code: "invalid_input", message: expect.stringContaining("didn't download as the market signed it") } });
    // An unsigned Skill isn't in the market: ada/sneaky is taken for a GitHub repository, which there is none of.
    process.env.OMG_GITHUB_API = origin;
    await expect(add({ source: "ada/sneaky" })).rejects.toMatchObject({ body: { code: "not_found", message: expect.stringContaining("GitHub has no ada/sneaky") } });
    // Kept for when the market can't be reached, saying so; off says it's off.
    server!.close();
    server!.closeAllConnections();
    const offline = await client().run("skill_market", { refresh: true });
    expect(offline.text).toContain("this is the one read last");
    expect(offline.data).toMatchObject({ saved: true });
    process.env.OMG_SKILLS_URL = "off";
    expect((await client().run("skill_market", {})).data).toEqual({ off: true });
  });

  test("from GitHub: a repository's latest release, or the folder a github.com address names", async () => {
    const repo = path.join(temp, "repo/acme-skills-abc123");
    skill(path.join(repo, "skills"), "dash", "name: dash\ndescription: Dashes");
    skill(path.join(repo, "skills"), "jump", "name: jump\ndescription: Jumps");
    execFileSync("tar", ["-czf", path.join(temp, "repo.tar.gz"), "-C", path.join(temp, "repo"), "acme-skills-abc123"]);
    const tarball = readFileSync(path.join(temp, "repo.tar.gz"));
    const routes: Record<string, { body: Buffer | string }> = { "/repos/acme/skills/tarball/main": { body: tarball }, "/repos/acme/skills/tarball/v2": { body: tarball } };
    const origin = await serve(routes);
    // The release names where its tarball is.
    routes["/repos/acme/skills/releases/latest"] = { body: JSON.stringify({ tag_name: "v2", tarball_url: `${origin}/repos/acme/skills/tarball/v2` }) };
    process.env.OMG_GITHUB_API = origin;
    process.env.OMG_SKILLS_URL = "off";
    expect((await add({ source: "acme/skills" })).text).toBe("Installed dash, jump for every project");
    const { skills } = (await client().run("skill_list")).data as { skills: { name: string; source?: string }[] };
    expect(skills.find((each) => each.name === "dash")?.source).toBe("github:acme/skills@v2");
    expect((await add({ source: "https://github.com/acme/skills/tree/main/skills/jump", project: true })).text).toBe("Installed jump in game");
  });
});
