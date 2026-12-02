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
 * A market as the ohmygame-skills job publishes it, served from memory: its
 * pointer, index, pictures and archives. `publish` replaces what it lists.
 */
function mirror() {
  const files = new Map<string, Buffer>();
  const publish = async (skills: { name: string; files: Record<string, string>; links?: string[]; collection?: string; signature?: string; cover?: string; host?: string }[]) => {
    const entries = [];
    for (const item of skills) {
      const archive = await zip(item.name, item.files);
      const digest = sha256(archive);
      const version = sha256(JSON.stringify(item.files)).slice(0, 16);
      const url = `${item.host ?? BASE}/packages/${item.name}/${version}-${digest}.zip`;
      files.set(url, archive);
      const release = { name: item.name, version, url, size: archive.length, sha256: digest, key: "test-1" };
      const cover = item.cover === undefined ? undefined : `assets/${sha256(item.cover)}.png`;
      if (cover) files.set(`${BASE}/v1/${cover}`, Buffer.from(item.cover!));
      entries.push({
        name: item.name, description: `Does ${item.name}.`, categories: ["assets"], scripts: false, size: archive.length,
        ...(item.collection ? { collection: item.collection } : {}),
        ...(item.links ? { links: item.links } : {}),
        ...(cover ? { cover } : {}),
        release: { ...release, signature: item.signature ?? sign(null, skillReleaseMessage(release), privateKey).toString("base64") },
      });
    }
    const index = Buffer.from(JSON.stringify({
      schemaVersion: 1, generatedAt: "2026-12-03T00:00:00.000Z",
      categories: [{ id: "assets", name: { en: "Assets", "zh-CN": "资产制作" } }],
      collections: [{ id: "kit", title: "Kit", description: "Two Skills.", skills: ["helper", "lead"] }],
      skills: entries,
    }));
    files.set(`${BASE}/v1/index.${sha256(index)}.json`, index);
    files.set(`${BASE}/v1/index.json`, Buffer.from(JSON.stringify({ schemaVersion: 1, latest: `index.${sha256(index)}.json`, sha256: sha256(index) })));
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
      market: new SkillMarket({ url: `${BASE}/v1/index.json`, directory: path.join(data, `market-${markets}`), fetch: network.fetch, keys }),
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
    ]);
    let app = refresh();
    const listing = (await app.inject({ method: "GET", url: "/skills/market?locale=zh-CN" })).json<SkillMarketListing>();
    expect(listing.status).toBe("ok");
    expect(listing.categories).toEqual([{ id: "assets", name: "资产制作" }]);
    expect(listing.skills.map(({ name }) => name)).toEqual(["pixel-16", "lead"]);
    // Helper isn't in the index, so the collection lists only Lead.
    expect(listing.collections).toEqual([{ id: "kit", title: "Kit", description: "Two Skills.", skills: ["lead"] }]);

    const cover = listing.skills[0]!.cover!;
    const picture = await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(cover)}` });
    expect(picture.statusCode).toBe(200);
    expect(picture.headers["content-type"]).toBe("image/png");
    expect(picture.body).toBe("png");
    // A picture the index doesn't list, or lists only for a Skill whose signature fails, isn't served,
    // though the mirror has it; nor one that doesn't match its name.
    const unlisted = `assets/${sha256("unlisted")}.png`;
    network.files.set(`${BASE}/v1/${unlisted}`, Buffer.from("unlisted"));
    expect((await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(unlisted)}` })).statusCode).toBe(404);
    const forged = `assets/${sha256("forged png")}.png`;
    expect(network.files.has(`${BASE}/v1/${forged}`)).toBe(true);
    expect((await app.inject({ method: "GET", url: `/skills/market/asset?path=${encodeURIComponent(forged)}` })).statusCode).toBe(404);
    network.files.set(`${BASE}/v1/${cover}`, Buffer.from("other"));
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

    const installed = await install({ name: "lead", scope: "project", project: "p1" });
    expect(installed.statusCode, installed.body).toBe(201);
    expect(installed.json<{ installed: InstalledSkill[] }>().installed.map(({ name, collection, source }) => ({ name, collection, type: source?.type })))
      .toEqual([{ name: "helper", collection: "kit", type: "market" }, { name: "lead", collection: "kit", type: "market" }]);
    expect(await readFile(path.join(project, ".agents/skills/helper/SKILL.md"), "utf8")).toBe(skill("helper"));
    // Installed already: refused unless replaced, and a Skill it links to that's there is left as it is.
    expect((await install({ name: "lead", scope: "project", project: "p1" })).statusCode).toBe(409);
    network.requested.length = 0;
    expect((await install({ name: "lead", scope: "project", project: "p1", replace: true })).statusCode).toBe(201);
    expect(network.requested.filter((url) => url.endsWith(".zip")).map((url) => url.split("/")[5])).toEqual(["lead"]);

    // A mirror that serves something else installs nothing.
    const url = [...network.files.keys()].find((file) => file.includes("/packages/pixel-16/"))!;
    const signed = network.files.get(url)!;
    network.files.set(url, Buffer.alloc(signed.length, 1));
    const tampered = await install({ name: "pixel-16", scope: "global" });
    expect(tampered.statusCode).toBe(502);
    expect(tampered.json()).toEqual({ error: "pixel-16 didn't download as the market signed it." });
    expect((await app.inject({ method: "GET", url: "/skills" })).json<SkillsView>().global).toEqual([]);
    expect((await install({ name: "missing", scope: "global" })).statusCode).toBe(404);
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
    expect((await install({ name: "first", scope: "global" })).statusCode).toBe(201);
    expect(await global()).toEqual(["first", "second", "third"]);

    expect((await app.inject({ method: "DELETE", url: "/skills/global/third" })).statusCode).toBeLessThan(300);
    network.requested.length = 0;
    expect((await install({ name: "first", scope: "global", replace: true })).statusCode).toBe(201);
    expect(network.requested.filter((url) => url.endsWith(".zip")).map((url) => url.split("/")[5]).sort()).toEqual(["first", "third"]);
    expect(await global()).toEqual(["first", "second", "third"]);

    const lonely = await install({ name: "lonely", scope: "global" });
    expect(lonely.statusCode).toBe(502);
    expect(lonely.json().error).toContain("gone");
    const stuffed = await install({ name: "stuffed", scope: "global" });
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
    expect((await app.inject({ method: "POST", url: "/skills/market/install", payload: { name: "lead", scope: "project", project: "p1" } })).statusCode).toBe(201);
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
    expect(await updates()).toMatchObject([{ name: "helper", scope: "project", project: "p1", modified: false }, { name: "lead", modified: false }]);
    await writeFile(path.join(project, ".agents/skills/lead/notes.md"), "mine");
    expect(await updates()).toMatchObject([{ name: "helper", modified: false }, { name: "lead", modified: true }]);

    // Whatever the page last saw, changed files are replaced only once confirmed.
    const refused = await update({ name: "lead", scope: "project", project: "p1" });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: "skill-changed" });
    expect(await read("lead")).toBe(skill("lead", "Read `../helper/SKILL.md`."));
    const updated = await update({ name: "lead", scope: "project", project: "p1", confirmed: true });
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
    expect((await update({ name: "pixel-16", scope: "global" })).statusCode).toBe(404);
  });
});
