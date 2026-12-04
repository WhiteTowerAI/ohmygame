import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { SkillLibrary } from "../src/daemon/skill-library.js";
import { SkillMarket, skillReleaseMessage } from "../src/daemon/skill-market.js";
import { registerSkillRoutes } from "../src/daemon/skill-routes.js";
import type { InstalledSkill, SkillMarketListing, SkillUpdate, SkillsView } from "../src/shared/skills.js";

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function temporary(): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ohmygame-skill-market-")));
  cleanup.push(directory);
  return directory;
}
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const skill = (name: string, body = `Steps for ${name}.`) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n${body}\n`;

async function zip(name: string, files: Record<string, string>): Promise<Buffer> {
  const archive = new ZipFile();
  for (const [file, content] of Object.entries(files)) archive.addBuffer(Buffer.from(content), `${name}/${file}`);
  archive.end();
  const chunks: Buffer[] = [];
  for await (const chunk of archive.outputStream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

const BASE = "https://mirror.example/skills";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keys = { "test-1": { publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"), publishers: "*" as const } };

/**
 * A market as the ohmygame-skills job publishes index v2, served from memory:
 * its pointer, index, pictures and archives. `publish` replaces what it lists.
 * Skills are `ohmygame`'s unless they name a publisher; their links and
 * collection are names of the same publisher's.
 */
function mirror() {
  const files = new Map<string, Buffer>();
  const publish = async (skills: { name: string; publisher?: string; files: Record<string, string>; links?: string[]; collection?: string; signature?: string; cover?: string; host?: string; listedAs?: string }[]) => {
    const entries = [];
    for (const item of skills) {
      const publisher = item.publisher ?? "ohmygame";
      const id = `${publisher}/${item.name}`;
      const archive = await zip(item.name, item.files);
      const digest = sha256(archive);
      const version = sha256(JSON.stringify(item.files)).slice(0, 16);
      const url = `${item.host ?? BASE}/packages/${id}/${version}-${digest}.zip`;
      files.set(url, archive);
      const release = { id, version, url, size: archive.length, sha256: digest, key: "test-1" };
      const cover = item.cover === undefined ? undefined : `assets/${sha256(item.cover)}.png`;
      if (cover) files.set(`${BASE}/v2/${cover}`, Buffer.from(item.cover!));
      entries.push({
        id, name: item.name, publisher: item.listedAs ?? publisher, repository: `${publisher}/skills`, description: `Does ${item.name}.`, categories: ["assets"], scripts: false, size: archive.length,
        ...(item.collection ? { collection: `${publisher}/${item.collection}` } : {}),
        ...(item.links ? { links: item.links.map((link) => `${publisher}/${link}`) } : {}),
        ...(cover ? { cover } : {}),
        release: { ...release, signature: item.signature ?? sign(null, skillReleaseMessage(release), privateKey).toString("base64") },
      });
    }
    const index = Buffer.from(JSON.stringify({
      schemaVersion: 2, generatedAt: "2026-12-03T00:00:00.000Z",
      categories: [{ id: "assets", name: { en: "Assets", "zh-CN": "资产制作" } }],
      publishers: { ohmygame: {}, alice: { avatar: "https://avatars.githubusercontent.com/u/1?v=4" } },
      collections: [{ id: "ohmygame/kit", publisher: "ohmygame", repository: "ohmygame/skills", title: "Kit", description: "Two Skills.", skills: ["ohmygame/helper", "ohmygame/kit", "ohmygame/lead"] }],
      skills: entries,
      rejected: [],
    }));
    files.set(`${BASE}/v2/index.${sha256(index)}.json`, index);
    files.set(`${BASE}/v2/index.json`, Buffer.from(JSON.stringify({ schemaVersion: 1, latest: `index.${sha256(index)}.json`, sha256: sha256(index) })));
  };
  const requested: string[] = [];
  const fetch = (async (url: string) => {
    requested.push(url);
    const body = files.get(url);
    return body ? new Response(new Uint8Array(body)) : new Response("missing", { status: 404 });
  }) as typeof globalThis.fetch;
  return { files, publish, fetch, requested };
}

async function setup() {
  const network = mirror();
  const data = await temporary();
  const project = await temporary();
  await writeFile(path.join(project, "ohmygame.json"), `${JSON.stringify({ type: "general" }, null, 2)}\n`);
  const library = new SkillLibrary(path.join(data, "skill-library"));
  // The market reads its index once a half hour, and shows the copy it saved first, so each change to it
  // comes with a new market, saving elsewhere, and app.
  let markets = 0;
  const refresh = () => {
    markets += 1;
    const app = Fastify({ ajv: { customOptions: { coerceTypes: false } } });
    registerSkillRoutes(app, {
      library,
      market: new SkillMarket({ url: `${BASE}/v2/index.json`, directory: path.join(data, `market-${markets}`), fetch: network.fetch, keys }),
      project: (id) => id === "p1" ? { folder: project, initialType: "general" } : undefined,
      projects: () => ["p1"],
    });
    return app;
  };
  return { network, library, project, refresh };
}

describe("the Skills market", () => {
  it("lists the Skills whose signature checks, with their collections, and serves their pictures by digest", async () => {
    const { network, refresh } = await setup();
    await network.publish([
      { name: "pixel-16", files: { "SKILL.md": skill("pixel-16") }, cover: "png" },
      { name: "forged", files: { "SKILL.md": skill("forged") }, signature: Buffer.alloc(64).toString("base64"), cover: "forged png" },
      // Signed, but its archive is on another host: the index isn't signed, so it can't send downloads elsewhere.
      { name: "elsewhere", files: { "SKILL.md": skill("elsewhere") }, host: "https://elsewhere.example/skills" },
      { name: "lead", files: { "SKILL.md": skill("lead") }, collection: "kit", links: ["helper"] },
      { name: "pixel-16", publisher: "alice", files: { "SKILL.md": skill("pixel-16", "Alice's steps.") } },
      // Signed as bob's, but listed under carol: its id doesn't match its publisher, so it isn't listed.
      { name: "posing", publisher: "bob", files: { "SKILL.md": skill("posing") }, listedAs: "carol" },
    ]);
    let app = refresh();
    const listing = (await app.inject({ method: "GET", url: "/skills/market?locale=zh-CN" })).json<SkillMarketListing>();
    expect(listing.status).toBe("ok");
    expect(listing.categories).toEqual([{ id: "assets", name: "资产制作" }]);
    expect(listing.skills.map(({ id, name, publisher }) => ({ id, name, publisher }))).toEqual([
      { id: "ohmygame/pixel-16", name: "pixel-16", publisher: "ohmygame" },
      { id: "ohmygame/lead", name: "lead", publisher: "ohmygame" },
      // Another publisher's Skill of the same name is listed too, by its own id.
      { id: "alice/pixel-16", name: "pixel-16", publisher: "alice" },
    ]);
    // A publisher's avatar is GitHub's id for them, served only for one the index lists, from GitHub's host.
    expect(listing.skills[2]).toMatchObject({ repository: "alice/skills", avatar: "1" });
    expect(listing.skills[0]!.avatar).toBeUndefined();
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    network.files.set("https://avatars.githubusercontent.com/u/1?s=96", png);
    network.files.set("https://avatars.githubusercontent.com/u/2?s=96", png);
    const avatar = await app.inject({ method: "GET", url: "/skills/market/avatars/1" });
    expect(avatar.statusCode).toBe(200);
    expect(avatar.headers["content-type"]).toBe("image/png");
    expect((await app.inject({ method: "GET", url: "/skills/market/avatars/2" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/skills/market/avatars/x" })).statusCode).toBe(400);
    // Helper isn't in the index, so the collection lists only Lead.
    expect(listing.collections).toEqual([{ id: "ohmygame/kit", publisher: "ohmygame", repository: "ohmygame/skills", title: "Kit", description: "Two Skills.", skills: ["ohmygame/lead"] }]);

    const cover = listing.skills[0]!.cover!;
    const picture = await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(cover)}` });
    expect(picture.statusCode).toBe(200);
    expect(picture.headers["content-type"]).toBe("image/png");
    expect(picture.body).toBe("png");
    // A picture the index doesn't list, or lists only for a Skill whose signature fails, isn't served,
    // though the mirror has it; nor one that doesn't match its name.
    const unlisted = `assets/${sha256("unlisted")}.png`;
    network.files.set(`${BASE}/v2/${unlisted}`, Buffer.from("unlisted"));
    expect((await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(unlisted)}` })).statusCode).toBe(404);
    const forged = `assets/${sha256("forged png")}.png`;
    expect(network.files.has(`${BASE}/v2/${forged}`)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(forged)}` })).statusCode).toBe(404);
    network.files.set(`${BASE}/v2/${cover}`, Buffer.from("other"));
    app = refresh();
    expect((await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(cover)}` })).statusCode).toBe(404);
  });

  it("says it can't be reached, and is off without an address", async () => {
    const { refresh } = await setup();
    let app = refresh();
    expect((await app.inject({ method: "GET", url: "/skills/market" })).json()).toMatchObject({ status: "unavailable", skills: [] });
    const off = Fastify();
    registerSkillRoutes(off, { library: new SkillLibrary(await temporary()), market: new SkillMarket({ directory: await temporary() }), project: () => undefined, projects: () => [] });
    expect((await off.inject({ method: "GET", url: "/skills/market" })).json()).toMatchObject({ status: "off" });
  });

  it("installs a Skill with the ones it links to, records their versions, and refuses a download that isn't what was signed", async () => {
    const { network, project, refresh } = await setup();
    await network.publish([
      { name: "lead", files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md`.") }, collection: "kit", links: ["helper"] },
      { name: "helper", files: { "SKILL.md": skill("helper") }, collection: "kit" },
      { name: "pixel-16", files: { "SKILL.md": skill("pixel-16") } },
    ]);
    let app = refresh();
    const install = (body: object) => app.inject({ method: "POST", url: "/skills/market/install", payload: body });

    const installed = await install({ id: "ohmygame/lead", scope: "project", project: "p1" });
    expect(installed.statusCode, installed.body).toBe(201);
    expect(installed.json<{ installed: InstalledSkill[] }>().installed.map(({ name, collection, source }) => ({ name, collection, type: source?.type })))
      .toEqual([{ name: "helper", collection: "ohmygame/kit", type: "market" }, { name: "lead", collection: "ohmygame/kit", type: "market" }]);
    expect(await readFile(path.join(project, ".agents/skills/helper/SKILL.md"), "utf8")).toBe(skill("helper"));
    // Installed already: refused unless replaced, and a Skill it links to that's there is left as it is.
    expect((await install({ id: "ohmygame/lead", scope: "project", project: "p1" })).statusCode).toBe(409);
    network.requested.length = 0;
    expect((await install({ id: "ohmygame/lead", scope: "project", project: "p1", replace: true })).statusCode).toBe(201);
    expect(network.requested.filter((url) => url.endsWith(".zip")).map((url) => url.split("/")[6])).toEqual(["lead"]);

    // A mirror that serves something else installs nothing.
    const url = [...network.files.keys()].find((file) => file.includes("/packages/ohmygame/pixel-16/"))!;
    const signed = network.files.get(url)!;
    network.files.set(url, Buffer.alloc(signed.length, 1));
    const tampered = await install({ id: "ohmygame/pixel-16", scope: "global" });
    expect(tampered.statusCode).toBe(502);
    expect(tampered.json()).toEqual({ error: "pixel-16 didn't download as the market signed it." });
    expect((await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global).toEqual([]);
    expect((await install({ id: "ohmygame/missing", scope: "global" })).statusCode).toBe(404);
  });

  it("installs the whole chain a Skill links to, through one that's there already, and refuses a link the market lacks or an archive that holds more", async () => {
    const { network, refresh } = await setup();
    await network.publish([
      { name: "first", files: { "SKILL.md": skill("first", "Read `../second/SKILL.md`.") }, links: ["second"] },
      { name: "second", files: { "SKILL.md": skill("second", "Read `../third/SKILL.md`.") }, links: ["third"] },
      { name: "third", files: { "SKILL.md": skill("third") } },
      { name: "lonely", files: { "SKILL.md": skill("lonely") }, links: ["gone"] },
      { name: "stuffed", files: { "SKILL.md": skill("stuffed"), "examples/SKILL.md": skill("extra") } },
    ]);
    const app = refresh();
    const install = (body: object) => app.inject({ method: "POST", url: "/skills/market/install", payload: body });
    const global = async () => (await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global.map(({ name }) => name);
    expect((await install({ id: "ohmygame/first", scope: "global" })).statusCode).toBe(201);
    expect(await global()).toEqual(["first", "second", "third"]);

    expect((await app.inject({ method: "DELETE", url: "/skills/global/third" })).statusCode).toBeLessThan(300);
    network.requested.length = 0;
    expect((await install({ id: "ohmygame/first", scope: "global", replace: true })).statusCode).toBe(201);
    expect(network.requested.filter((url) => url.endsWith(".zip")).map((url) => url.split("/")[6]).sort()).toEqual(["first", "third"]);
    expect(await global()).toEqual(["first", "second", "third"]);

    const lonely = await install({ id: "ohmygame/lonely", scope: "global" });
    expect(lonely.statusCode).toBe(502);
    expect(lonely.json().error).toContain("gone");
    const stuffed = await install({ id: "ohmygame/stuffed", scope: "global" });
    expect(stuffed.statusCode).toBe(502);
    expect(stuffed.json().error).toContain("extra");
    expect(await global()).toEqual(["first", "second", "third"]);
  });

  it("offers an update when the market's version changes, replaces changed files only once confirmed, and updates one Skill alone", async () => {
    const { network, library, project, refresh } = await setup();
    const lead = { name: "lead", files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md`.") }, collection: "kit", links: ["helper"] };
    const helper = { name: "helper", files: { "SKILL.md": skill("helper") }, collection: "kit" };
    const pixel = { name: "pixel-16", files: { "SKILL.md": skill("pixel-16") } };
    await network.publish([lead, helper, pixel]);
    let app = refresh();
    expect((await app.inject({ method: "POST", url: "/skills/market/install", payload: { id: "ohmygame/lead", scope: "project", project: "p1" } })).statusCode).toBe(201);
    const updates = async () => (await app.inject({ method: "GET", url: "/skills/market/updates" })).json<SkillUpdate[]>();
    const update = (body: object) => app.inject({ method: "POST", url: "/skills/market/update", payload: body });
    const read = (name: string) => readFile(path.join(project, `.agents/skills/${name}/SKILL.md`), "utf8");
    expect(await updates()).toEqual([]);

    await network.publish([
      { ...lead, files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md` closely.") } },
      { ...helper, files: { "SKILL.md": skill("helper", "Better steps.") } },
      { ...pixel, files: { "SKILL.md": skill("pixel-16", "Newer.") } },
    ]);
    app = refresh();
    expect(await updates()).toMatchObject([{ id: "ohmygame/helper", name: "helper", scope: "project", project: "p1", modified: false }, { id: "ohmygame/lead", name: "lead", modified: false }]);
    await writeFile(path.join(project, ".agents/skills/lead/notes.md"), "mine");
    expect(await updates()).toMatchObject([{ name: "helper", modified: false }, { name: "lead", modified: true }]);

    // Whatever the page last saw, changed files are replaced only once confirmed.
    const refused = await update({ id: "ohmygame/lead", scope: "project", project: "p1" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "skill-changed" });
    expect(await read("lead")).toBe(skill("lead", "Read `../helper/SKILL.md`."));
    const updated = await update({ id: "ohmygame/lead", scope: "project", project: "p1", confirmed: true });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(await read("lead")).toBe(skill("lead", "Read `../helper/SKILL.md` closely."));
    // Alone: the Skill it links to keeps its version until it's updated itself.
    expect(await read("helper")).toBe(skill("helper"));
    expect(await updates()).toMatchObject([{ name: "helper" }]);
    expect((await updates()).length).toBe(1);

    // A Skill of a market Skill's name, installed another way, isn't updated from the market.
    const folder = await temporary();
    await mkdir(path.join(folder, "pixel-16"));
    await writeFile(path.join(folder, "pixel-16/SKILL.md"), skill("pixel-16"));
    await library.install({ type: "directory", path: folder }, { scope: "global" });
    expect((await update({ id: "ohmygame/pixel-16", scope: "global" })).statusCode).toBe(404);
  });

  it("tells two publishers' Skills of one name apart by id, installing and updating each by its own", async () => {
    const { network, project, refresh } = await setup();
    const ours = { name: "pixel-16", files: { "SKILL.md": skill("pixel-16", "Our steps.") } };
    const alices = { name: "pixel-16", publisher: "alice", files: { "SKILL.md": skill("pixel-16", "Alice's steps.") } };
    await network.publish([ours, alices]);
    let app = refresh();
    const install = (body: object) => app.inject({ method: "POST", url: "/skills/market/install", payload: body });
    const read = (name: string) => readFile(path.join(project, `.agents/skills/${name}/SKILL.md`), "utf8");

    const installed = await install({ id: "alice/pixel-16", scope: "project", project: "p1" });
    expect(installed.statusCode, installed.body).toBe(201);
    expect(installed.json<{ installed: InstalledSkill[] }>().installed[0]!.source).toMatchObject({ type: "market", id: "alice/pixel-16" });
    expect(await read("pixel-16")).toBe(skill("pixel-16", "Alice's steps."));
    // Ours goes in the same folder, so it's taken until it replaces Alice's.
    expect((await install({ id: "ohmygame/pixel-16", scope: "project", project: "p1" })).json()).toMatchObject({ code: "skill-taken" });

    // Only Alice's new version is an update for it; ours changing is not.
    await network.publish([{ ...ours, files: { "SKILL.md": skill("pixel-16", "Our newer steps.") } }, alices]);
    app = refresh();
    expect((await app.inject({ method: "GET", url: "/skills/market/updates" })).json()).toEqual([]);
    await network.publish([ours, { ...alices, files: { "SKILL.md": skill("pixel-16", "Alice's newer steps.") } }]);
    app = refresh();
    expect((await app.inject({ method: "GET", url: "/skills/market/updates" })).json()).toMatchObject([{ id: "alice/pixel-16", name: "pixel-16" }]);
    expect((await app.inject({ method: "POST", url: "/skills/market/update", payload: { id: "ohmygame/pixel-16", scope: "project", project: "p1" } })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/skills/market/update", payload: { id: "alice/pixel-16", scope: "project", project: "p1" } })).statusCode).toBe(200);
    expect(await read("pixel-16")).toBe(skill("pixel-16", "Alice's newer steps."));
  });

  it("installs a Skill beside another of its name as <name>-<publisher>, with the paths its Skills link by following, and reinstalls and updates it there", async () => {
    const { network, refresh } = await setup();
    const lead = (publisher?: string, body = "Read `../helper/SKILL.md`.") => ({ name: "lead", ...(publisher ? { publisher } : {}), files: { "SKILL.md": skill("lead", body), "notes.md": "See ../helper/notes." }, links: ["helper"] });
    const helper = (publisher?: string) => ({ name: "helper", ...(publisher ? { publisher } : {}), files: { "SKILL.md": skill("helper", `${publisher ?? "our"} steps.`) } });
    await network.publish([lead(), helper(), lead("alice"), helper("alice")]);
    let app = refresh();
    const install = (body: object) => app.inject({ method: "POST", url: "/skills/market/install", payload: { scope: "global", ...body } });
    const global = async () => (await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global.map(({ name, source }) => [name, source?.type === "market" ? source.id : ""]);
    expect((await install({ id: "ohmygame/lead" })).statusCode).toBe(201);

    // Alice's Skill and the one it links to have names ours have: taken, by Skills that aren't hers.
    const taken = await install({ id: "alice/lead" });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ code: "skill-taken", conflicts: ["helper", "lead"] });
    const renamed = await install({ id: "alice/lead", rename: true });
    expect(renamed.statusCode, renamed.body).toBe(201);
    expect(renamed.json<{ installed: InstalledSkill[] }>().installed.map(({ name }) => name)).toEqual(["helper-alice", "lead-alice"]);
    expect(await global()).toEqual([["helper", "ohmygame/helper"], ["helper-alice", "alice/helper"], ["lead", "ohmygame/lead"], ["lead-alice", "alice/lead"]]);
    // Renamed in its frontmatter, and nothing else.
    const as = (name: string, text: string) => text.replace(/^name: .*$/m, `name: ${name}`);
    const read = async (name: string, file = "SKILL.md") => (await app.inject({ method: "GET", url: `/skills/global/${name}/file?path=${file}` })).body;
    expect(await read("lead-alice")).toBe(as("lead-alice", skill("lead", "Read `../helper-alice/SKILL.md`.")));
    expect(await read("lead-alice", "notes.md")).toBe("See ../helper-alice/notes.");
    expect(await read("helper-alice")).toBe(as("helper-alice", skill("helper", "alice steps.")));
    expect(await read("lead")).toBe(skill("lead", "Read `../helper/SKILL.md`."));

    // There already as itself: only replacing installs it again, in its own folder, still linking to Alice's helper.
    const again = await install({ id: "alice/lead" });
    expect(again.json()).toMatchObject({ code: "skill-taken" });
    expect(again.json().conflicts).toBeUndefined();
    expect((await install({ id: "alice/lead", replace: true })).statusCode).toBe(201);
    expect(await read("lead-alice")).toBe(as("lead-alice", skill("lead", "Read `../helper-alice/SKILL.md`.")));

    // Updated where it is, under its name here.
    await network.publish([lead(), helper(), lead("alice", "Read `../helper/SKILL.md` closely."), helper("alice")]);
    app = refresh();
    expect((await app.inject({ method: "GET", url: "/skills/market/updates" })).json()).toMatchObject([{ id: "alice/lead", name: "lead-alice" }]);
    const updated = await app.inject({ method: "POST", url: "/skills/market/update", payload: { id: "alice/lead", scope: "global" } });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(await read("lead-alice")).toBe(as("lead-alice", skill("lead", "Read `../helper-alice/SKILL.md` closely.")));
    expect((await global()).length).toBe(4);

    // Replacing instead puts Alice's in our folders.
    await app.inject({ method: "DELETE", url: "/skills/global/lead-alice" });
    await app.inject({ method: "DELETE", url: "/skills/global/helper-alice" });
    expect((await install({ id: "alice/lead", replace: true })).statusCode).toBe(201);
    expect(await global()).toEqual([["helper", "alice/helper"], ["lead", "alice/lead"]]);
  });

  it("installs every Skill of a collection, those not there yet, and asks to replace them once all are", async () => {
    const { network, refresh } = await setup();
    await network.publish([
      { name: "lead", files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md`.") }, collection: "kit", links: ["helper"] },
      { name: "helper", files: { "SKILL.md": skill("helper") }, collection: "kit" },
      // In the collection, though nothing links to it.
      { name: "kit", files: { "SKILL.md": skill("kit") }, collection: "kit" },
    ]);
    const app = refresh();
    const install = (body: object) => app.inject({ method: "POST", url: "/skills/market/install", payload: body });
    const global = async () => (await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global;

    expect((await install({ id: "ohmygame/helper", scope: "global" })).statusCode).toBe(201);
    const collection = await install({ id: "ohmygame/kit", collection: true, scope: "global" });
    expect(collection.statusCode, collection.body).toBe(201);
    expect(collection.json<{ installed: InstalledSkill[] }>().installed.map(({ name }) => name)).toEqual(["kit", "lead"]);
    expect((await global()).map(({ name, collection }) => [name, collection])).toEqual([["helper", "ohmygame/kit"], ["kit", "ohmygame/kit"], ["lead", "ohmygame/kit"]]);

    const again = await install({ id: "ohmygame/kit", collection: true, scope: "global" });
    expect(again.json()).toMatchObject({ code: "skill-taken" });
    expect((await install({ id: "ohmygame/kit", collection: true, scope: "global", replace: true })).statusCode).toBe(201);
    expect((await install({ id: "ohmygame/missing", collection: true, scope: "global" })).statusCode).toBe(404);
  });

  it("reads Skills installed from the market before ids as OhMyGame's, and writes them with ids", async () => {
    const { network, library, refresh } = await setup();
    await network.publish([
      { name: "lead", files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md`.") }, collection: "kit", links: ["helper"] },
      { name: "helper", files: { "SKILL.md": skill("helper") }, collection: "kit" },
    ]);
    let app = refresh();
    expect((await app.inject({ method: "POST", url: "/skills/market/install", payload: { id: "ohmygame/lead", scope: "global" } })).statusCode).toBe(201);
    // As an older OhMyGame wrote it: no ids, the collection by name.
    const file = path.join(library.globalRoot, "..", "sources.json");
    const written = JSON.parse(await readFile(file, "utf8"));
    expect(written.version).toBe(2);
    for (const record of Object.values<{ source: { id?: string }; collection?: string }>(written.global)) {
      delete record.source.id;
      record.collection = "kit";
    }
    await writeFile(file, JSON.stringify({ ...written, version: 1 }));

    expect((await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global.map(({ source, collection }) => ({ source, collection })))
      .toMatchObject([{ source: { type: "market", id: "ohmygame/helper" }, collection: "ohmygame/kit" }, { source: { type: "market", id: "ohmygame/lead" }, collection: "ohmygame/kit" }]);
    await network.publish([
      { name: "lead", files: { "SKILL.md": skill("lead", "Read `../helper/SKILL.md` closely.") }, collection: "kit", links: ["helper"] },
      { name: "helper", files: { "SKILL.md": skill("helper") }, collection: "kit" },
    ]);
    app = refresh();
    expect((await app.inject({ method: "GET", url: "/skills/market/updates" })).json()).toMatchObject([{ id: "ohmygame/lead", name: "lead" }]);
    expect((await app.inject({ method: "POST", url: "/skills/market/update", payload: { id: "ohmygame/lead", scope: "global" } })).statusCode).toBe(200);
    const rewritten = JSON.parse(await readFile(file, "utf8"));
    expect(rewritten.version).toBe(2);
    expect(rewritten.global.helper).toMatchObject({ source: { type: "market", id: "ohmygame/helper" }, collection: "ohmygame/kit" });
  });
});
