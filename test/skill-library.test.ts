import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { stageSkills } from "../src/daemon/agent-runtimes/skills.js";
import { keepRetiredPluginOff, PreinstalledSkillManager } from "../src/daemon/preinstalled-skills.js";
import { SkillLibrary, SkillLibraryError, type SkillGitHub } from "../src/daemon/skill-library.js";
import { registerSkillRoutes } from "../src/daemon/skill-routes.js";
import { validateProjectFile } from "../src/shared/project-file.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function temporary(): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ohmygame-skills-")));
  cleanup.push(directory);
  return directory;
}
async function write(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
}
const skill = (name: string, description = `Does ${name}.`) => `---\nname: ${name}\ndescription: ${description}\n---\nSteps for ${name}.\n`;

/** A folder of two Skills, one with a README, scripts and media, as a skill repository has them. */
async function skillsRepository(): Promise<string> {
  const root = await temporary();
  await write(root, {
    "README.md": "# Game skills",
    "skills/pixel-16/SKILL.md": skill("pixel-16", "Draw 16×16 pixel art."),
    "skills/pixel-16/README.md": "# Pixel\n\n![remote](https://example.com/a.png)\n![palette](preview/palette.png)\n",
    "skills/pixel-16/preview/palette.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    "skills/pixel-16/scripts/check.py": "print('ok')\n",
    "skills/hit-feel/SKILL.md": skill("hit-feel"),
    "skills/hit-feel/cover.gif": "GIF89a",
  });
  return root;
}

async function project(): Promise<string> {
  const folder = await temporary();
  await writeFile(path.join(folder, "ohmygame.json"), `${JSON.stringify({ type: "general" }, null, 2)}\n`);
  return folder;
}

describe("SkillLibrary", () => {
  it("installs every Skill a folder holds for every project, with what its page needs", async () => {
    const library = new SkillLibrary(await temporary());
    const source = await skillsRepository();
    const changes: Array<string | undefined> = [];
    library.onChange((folder) => changes.push(folder));

    const result = await library.install({ type: "directory", path: source }, { scope: "global" });

    expect(result.installed.map((item) => item.name)).toEqual(["hit-feel", "pixel-16"]);
    const [hit, pixel] = (await library.list()).global;
    expect(pixel).toMatchObject({
      name: "pixel-16",
      description: "Draw 16×16 pixel art.",
      scope: "global",
      source: { type: "directory", path: source },
      collection: path.basename(source),
      scripts: true,
      readme: true,
      // A remote image isn't a cover; the first one inside the folder is.
      cover: "preview/palette.png",
    });
    expect(hit).toMatchObject({ name: "hit-feel", scripts: false, readme: false, cover: "cover.gif" });
    expect(await readFile(path.join(library.globalRoot, "pixel-16", "scripts", "check.py"), "utf8")).toBe("print('ok')\n");
    // Nothing is left behind from staging.
    expect(await readdir(library.globalRoot)).toEqual(["hit-feel", "pixel-16"]);
    expect(changes).toEqual([undefined]);
  });

  it("refuses to replace an installed Skill unless asked, and installs only the Skills named", async () => {
    const library = new SkillLibrary(await temporary());
    const source = await skillsRepository();
    await library.install({ type: "directory", path: source }, { scope: "global" }, { names: ["pixel-16"] });
    expect((await library.list()).global.map((item) => item.name)).toEqual(["pixel-16"]);

    await write(source, { "skills/pixel-16/SKILL.md": skill("pixel-16", "Newer.") });
    await expect(library.install({ type: "directory", path: source }, { scope: "global" }))
      .rejects.toMatchObject({ statusCode: 409 });
    // Refused as a whole: hit-feel didn't come in either.
    expect((await library.list()).global.map((item) => item.name)).toEqual(["pixel-16"]);

    await library.install({ type: "directory", path: source }, { scope: "global" }, { replace: true });
    expect((await library.list()).global.map((item) => [item.name, item.description])).toEqual([["hit-feel", "Does hit-feel."], ["pixel-16", "Newer."]]);
    await expect(library.install({ type: "directory", path: source }, { scope: "global" }, { names: ["missing"] }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it.each(["replace", "move", "move across disks", "remove"] as const)("preserves the installed files and receipt if %s cannot save the receipt", async (action) => {
    const directory = await temporary();
    const library = new SkillLibrary(directory);
    const source = { type: "directory", path: await skillsRepository() } as const;
    const global = { scope: "global" } as const;
    const local = { scope: "project", folder: await project() } as const;
    await library.install(source, global, { names: ["pixel-16"] });
    const before = await library.list(local.folder);
    const receipt = path.join(directory, "sources.json");
    const original = await readFile(receipt, "utf8");
    await write(source.path, { "skills/pixel-16/SKILL.md": skill("pixel-16", "Updated.") });
    const { rename: realRename } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await vi.mocked(rename).withImplementation(async (from, to) => {
      if (action === "move across disks" && from === path.join(library.globalRoot, "pixel-16") && to === path.join(local.folder, ".agents", "skills", "pixel-16"))
        throw Object.assign(new Error("different disks"), { code: "EXDEV" });
      if (to === receipt) throw Object.assign(new Error("receipt unavailable"), { code: "EIO" });
      return realRename(from, to);
    }, async () => {
      const change = action === "replace" ? library.install(source, global, { replace: true })
        : action !== "remove" ? library.move("pixel-16", global, local) : library.remove("pixel-16", global);
      await expect(change).rejects.toThrow("receipt unavailable");
    });
    expect(await library.list(local.folder)).toEqual(before);
    expect(await readFile(receipt, "utf8")).toBe(original);
    expect((await readdir(directory)).sort()).toEqual(["skills", "sources.json"]);
  });

  it("serializes two installs into a new project and reports a name conflict", async () => {
    const library = new SkillLibrary(await temporary());
    const source = { type: "directory", path: await skillsRepository() } as const;
    const place = { scope: "project", folder: await project() } as const;
    const results = await Promise.allSettled([library.install(source, place), library.install(source, place)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([{ reason: { statusCode: 409 } }]);
    expect((await library.list(place.folder)).project?.map(({ name }) => name)).toEqual(["hit-feel", "pixel-16"]);
  });

  it("keeps a project's Skills in its .agents/skills, and lets it turn off one for every project", async () => {
    const library = new SkillLibrary(await temporary());
    const source = await skillsRepository();
    const folder = await project();
    await library.install({ type: "directory", path: source }, { scope: "global" });
    await library.install({ type: "directory", path: source }, { scope: "project", folder }, { names: ["pixel-16"] });

    expect(await readFile(path.join(folder, ".agents", "skills", "pixel-16", "SKILL.md"), "utf8")).toContain("name: pixel-16");
    // The project's own pixel-16 shadows the one for every project.
    expect((await library.sessionSkills(folder)).map((item) => item.path))
      .toEqual([path.join(library.globalRoot, "hit-feel", "SKILL.md")]);
    expect((await library.sessionSkills(folder, true)).map((item) => item.path)).toEqual([
      path.join(library.globalRoot, "hit-feel", "SKILL.md"), path.join(folder, ".agents", "skills", "pixel-16", "SKILL.md"),
    ]);

    await library.setOn(folder, "hit-feel", false, "general");
    const file = JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8"));
    expect(file.skills).toEqual({ "hit-feel": false });
    expect(validateProjectFile(file).ok).toBe(true);
    expect(await library.sessionSkills(folder)).toEqual([]);
    const view = await library.list(folder);
    expect(view.global.map((item) => [item.name, item.on])).toEqual([["hit-feel", false], ["pixel-16", true]]);
    expect(view.project?.map((item) => item.name)).toEqual(["pixel-16"]);

    // On again leaves no trace in the file.
    await library.setOn(folder, "hit-feel", true, "general");
    expect(JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8")).skills).toBeUndefined();
    await expect(library.setOn(folder, "pixel-16-x", false, "general")).rejects.toMatchObject({ statusCode: 404 });
    await writeFile(path.join(folder, "ohmygame.json"), "broken");
    await expect(library.setOn(folder, "hit-feel", true, "general")).rejects.toMatchObject({ statusCode: 409 });
    expect(await readFile(path.join(folder, "ohmygame.json"), "utf8")).toBe("broken");
  });

  it("moves a Skill between every project and one, keeping its source, and removes it", async () => {
    const library = new SkillLibrary(await temporary());
    const folder = await project();
    await library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" });

    const moved = await library.move("pixel-16", { scope: "global" }, { scope: "project", folder });
    expect(moved).toMatchObject({ name: "pixel-16", scope: "project", source: { type: "directory" } });
    expect((await library.list()).global.map((item) => item.name)).toEqual(["hit-feel"]);
    await expect(library.move("hit-feel", { scope: "global" }, { scope: "global" })).rejects.toBeInstanceOf(SkillLibraryError);

    await library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" }, { names: ["pixel-16"] });
    await expect(library.move("pixel-16", { scope: "project", folder }, { scope: "global" })).rejects.toMatchObject({ statusCode: 409 });

    await library.remove("pixel-16", { scope: "project", folder });
    expect((await library.list(folder)).project).toEqual([]);
    await expect(library.remove("pixel-16", { scope: "project", folder })).rejects.toMatchObject({ statusCode: 404 });
    await expect(library.remove("../etc", { scope: "global" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("brings the Skills a chosen one links to, and keeps numbered names within 64 characters", async () => {
    const library = new SkillLibrary(await temporary());
    const source = await temporary();
    const long = "a".repeat(64);
    await write(source, {
      "studio/SKILL.md": `${skill("studio")}See [foundations](../foundations/SKILL.md).\n`,
      "foundations/SKILL.md": skill("foundations"),
      "qa/SKILL.md": skill("qa"),
      "one/SKILL.md": skill(long),
      "two/SKILL.md": skill(long),
    });

    const result = await library.install({ type: "directory", path: source }, { scope: "global" }, { names: ["studio"] });
    expect(result.installed.map((item) => item.name)).toEqual(["foundations", "studio"]);

    await library.install({ type: "directory", path: source }, { scope: "global" }, { names: [long, `${"a".repeat(62)}-2`] });
    expect((await library.list()).global.map((item) => item.name)).toContain(`${"a".repeat(62)}-2`);
  });

  it("installs from a ZIP, unwrapping its one folder", async () => {
    const library = new SkillLibrary(await temporary());
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from(skill("tower-defense")), "tower-defense/SKILL.md");
    zip.addBuffer(Buffer.from("junk"), "__MACOSX/tower-defense/._SKILL.md");
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);

    const result = await library.installArchive(Buffer.concat(chunks), { scope: "global" }, { name: "tower-defense.zip" });

    expect(result.installed).toMatchObject([{ name: "tower-defense", source: { type: "archive", name: "tower-defense" } }]);
    expect(result.installed[0]!.collection).toBeUndefined();
  });

  it("installs a folder of a GitHub repository at the branch the address names", async () => {
    const asked: Array<string | undefined> = [];
    const github: SkillGitHub = {
      gitHubCommit: async (_repository, ref) => {
        asked.push(ref);
        return ref === undefined || ref === "release/2" ? "a".repeat(40) : undefined;
      },
      downloadGitHub: async (repository, commit, file) => {
        expect([repository, commit]).toEqual(["acme/game-skills", "a".repeat(40)]);
        await writeFile(file, tgz(
          tarEntry("game-skills-aaaa/skills/pixel-16/SKILL.md", skill("pixel-16")),
          tarEntry("game-skills-aaaa/skills/hit-feel/SKILL.md", skill("hit-feel")),
        ));
      },
    };
    const library = new SkillLibrary(await temporary(), github);

    const result = await library.install({ type: "github", url: "https://github.com/acme/game-skills/blob/release/2/skills/pixel-16/SKILL.md" }, { scope: "global" });

    // Branches are tried shortest first, as GitHub reads its addresses.
    expect(asked).toEqual(["release", "release/2"]);
    expect(result.installed).toMatchObject([{
      name: "pixel-16",
      source: { type: "github", repository: "acme/game-skills", commit: "a".repeat(40), ref: "release/2", path: "skills/pixel-16" },
    }]);
    await expect(library.install({ type: "github", url: "https://example.com/acme/skills" }, { scope: "global" }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(library.install({ type: "github", url: "https://github.com/acme/game-skills/tree/main/x" }, { scope: "global" }))
      .rejects.toMatchObject({ statusCode: 404 });
  });

  it("refuses a link where the project keeps its Skills, and a link inside a Skill", async () => {
    const library = new SkillLibrary(await temporary());
    const folder = await project();
    const elsewhere = await temporary();
    await mkdir(path.join(folder, ".agents"));
    await symlink(elsewhere, path.join(folder, ".agents", "skills"));
    await expect(library.install({ type: "directory", path: await skillsRepository() }, { scope: "project", folder }))
      .rejects.toMatchObject({ statusCode: 409 });

    const source = await skillsRepository();
    await symlink("/etc/hosts", path.join(source, "skills", "pixel-16", "hosts"));
    await expect(library.install({ type: "directory", path: source }, { scope: "global" })).rejects.toThrow("is a link");
  });

  it("never writes over sources a newer OhMyGame wrote, and still lists the Skills", async () => {
    const directory = await temporary();
    const library = new SkillLibrary(directory);
    await library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" }, { names: ["hit-feel"] });
    const newer = `${JSON.stringify({ version: 2, global: {} })}\n`;
    await writeFile(path.join(directory, "sources.json"), newer);

    expect((await library.list()).global).toMatchObject([{ name: "hit-feel" }]);
    expect((await library.list()).global[0]!.source).toBeUndefined();
    await expect(library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" }, { names: ["pixel-16"] }))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(library.remove("hit-feel", { scope: "global" })).rejects.toMatchObject({ statusCode: 409 });
    expect((await library.list()).global.map((item) => item.name)).toEqual(["hit-feel"]);
    expect(await readFile(path.join(directory, "sources.json"), "utf8")).toBe(newer);
  });

  it("preserves unknown receipt fields and refuses malformed scope maps", async () => {
    const directory = await temporary();
    const library = new SkillLibrary(directory);
    const receipt = path.join(directory, "sources.json");
    const source = { type: "directory", path: await skillsRepository() } as const;
    const scope = { scope: "global" } as const;
    const original = { version: 1, global: {}, projects: {}, extra: { updated: true } };
    await writeFile(receipt, JSON.stringify(original));
    await library.install(source, scope, { names: ["hit-feel"] });
    expect(JSON.parse(await readFile(receipt, "utf8"))).toMatchObject({ extra: original.extra });
    const damaged = JSON.stringify({ ...original, global: [] });
    await writeFile(receipt, damaged);
    await expect(library.remove("hit-feel", scope)).rejects.toMatchObject({ statusCode: 409 });
    expect((await library.list()).global.map((item) => item.name)).toEqual(["hit-feel"]);
    expect(await readFile(receipt, "utf8")).toBe(damaged);
  });

  it("lists a Skill's files and opens one", async () => {
    const library = new SkillLibrary(await temporary());
    await library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" });

    const { entries } = await library.files("pixel-16", { scope: "global" });
    expect(entries.map((entry) => entry.path)).toEqual(["preview", "preview/palette.png", "README.md", "scripts", "scripts/check.py", "SKILL.md"]);
    expect(entries.find((entry) => entry.path === "preview/palette.png")).toMatchObject({ kind: "file", size: 4, mediaType: "image/png" });
    const file = await library.open("pixel-16", { scope: "global" }, "preview/palette.png");
    expect(file).toMatchObject({ size: 4, contentType: "image/png" });
    const bytes: Buffer[] = [];
    for await (const chunk of file.stream()) bytes.push(chunk as Buffer);
    expect(Buffer.concat(bytes)).toHaveLength(4);
    await expect(library.open("pixel-16", { scope: "global" }, "../hit-feel/SKILL.md")).rejects.toThrow();
  });
});

describe("Skill routes", () => {
  it("installs, lists, switches and serves files by project", async () => {
    const library = new SkillLibrary(await temporary());
    const folder = await project();
    const app = Fastify();
    const leaving = vi.fn(async (_name: string) => {});
    registerSkillRoutes(app, { library, leavingEveryProject: leaving, project: (id) => id === "p1" ? { folder, initialType: "general" } : undefined, projects: () => ["p1", "gone"] });

    const source = { type: "directory", path: await skillsRepository() };
    const found = await app.inject({ method: "POST", url: "/skills/inspect", payload: { source, scope: "global" } });
    expect(found.json()).toMatchObject({ skills: [{ name: "hit-feel" }, { name: "pixel-16", scripts: true }], taken: [] });
    expect((await library.list()).global).toEqual([]);

    const installed = await app.inject({ method: "POST", url: "/skills", payload: { source: { type: "directory", path: await skillsRepository() }, scope: "global" } });
    expect(installed.statusCode).toBe(201);
    expect(installed.json().installed).toHaveLength(2);
    expect((await app.inject({ method: "POST", url: "/skills/inspect", payload: { source, scope: "global" } })).json().taken).toEqual(["hit-feel", "pixel-16"]);
    expect((await app.inject({ method: "POST", url: "/skills", payload: { source: { type: "directory", path: folder }, scope: "project" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/skills", payload: { source: { type: "directory", path: folder }, scope: "project", project: "nope" } })).statusCode).toBe(404);

    const off = await app.inject({ method: "PUT", url: "/projects/p1/skills/hit-feel", payload: { on: false } });
    expect(off.json().global.map((item: { on: boolean }) => item.on)).toEqual([false, true]);

    const moved = await app.inject({ method: "POST", url: "/skills/global/pixel-16/move", payload: { project: "p1" } });
    expect(moved.json()).toMatchObject({ name: "pixel-16", scope: "project" });
    expect((await app.inject({ url: "/skills?project=p1" })).json().project.map((item: { name: string }) => item.name)).toEqual(["pixel-16"]);
    const all = (await app.inject({ url: "/skills?projects=all" })).json();
    expect(all.global.map((item: { name: string }) => item.name)).toEqual(["hit-feel"]);
    expect(all.projects).toMatchObject([{ project: "p1", skills: [{ name: "pixel-16", scope: "project" }] }]);
    expect((await app.inject({ url: "/skills/project/pixel-16/folder?project=p1" })).json().path).toBe(path.join(await realpath(folder), ".agents", "skills", "pixel-16"));

    const readme = await app.inject({ url: "/skills/project/pixel-16/file?project=p1&path=README.md" });
    expect(readme.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(readme.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
    expect(readme.body).toContain("# Pixel");
    expect((await app.inject({ url: "/skills/project/pixel-16/file?project=p1&path=.hidden" })).statusCode).toBe(403);
    expect((await app.inject({ url: "/skills/global/Bad_Name/files" })).statusCode).toBe(400);

    expect((await app.inject({ method: "DELETE", url: "/skills/project/pixel-16?project=p1" })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: "/skills/global/hit-feel" })).statusCode).toBe(204);
    // What leaves every project, by moving or removing, is told first, so a preinstalled one doesn't come back.
    expect(leaving.mock.calls.map(([name]) => name)).toEqual(["pixel-16", "hit-feel"]);
    await app.close();
  });

  it("installs one or all of a ZIP's Skills, from the query as the daemon reads it", async () => {
    const library = new SkillLibrary(await temporary());
    // As in app.ts: query strings aren't coerced.
    const app = Fastify({ ajv: { customOptions: { coerceTypes: false } } });
    registerSkillRoutes(app, { library, project: () => undefined, projects: () => [] });
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from(skill("alpha")), "pack/alpha/SKILL.md");
    zip.addBuffer(Buffer.from(skill("beta")), "pack/beta/SKILL.md");
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const send = (query: string) => app.inject({ method: "POST", url: `/skills/archive?${query}`, headers: { "content-type": "application/zip" }, payload: Buffer.concat(chunks) });

    const found = await app.inject({ method: "POST", url: "/skills/archive/inspect?scope=global&name=pack.zip", headers: { "content-type": "application/zip" }, payload: Buffer.concat(chunks) });
    expect(found.json().skills.map((item: { name: string }) => item.name)).toEqual(["alpha", "beta"]);
    const one = await send("scope=global&name=pack.zip&names=alpha");
    expect(one.statusCode).toBe(201);
    expect(one.json().installed.map((item: { name: string }) => item.name)).toEqual(["alpha"]);
    expect((await send("scope=global&names=alpha&names=beta")).statusCode).toBe(409);
    const again = await send("scope=global&names=alpha&names=beta&replace=true");
    expect(again.json().installed.map((item: { name: string }) => item.name)).toEqual(["alpha", "beta"]);
    await app.close();
  });
});

describe("stageSkills", () => {
  it("leaves out what a Skill keeps for people", async () => {
    const library = new SkillLibrary(await temporary());
    await library.install({ type: "directory", path: await skillsRepository() }, { scope: "global" });
    await write(path.join(library.globalRoot, "hit-feel"), { "cover.py": "print(1)", preview: "helper", "SKILL.md": skill("hit-feel") + "Run cover.py and preview." });
    const target = await temporary();

    await stageSkills([path.join(library.globalRoot, "hit-feel"), path.join(library.globalRoot, "pixel-16")], target);

    expect((await readdir(path.join(target, "hit-feel"))).sort()).toEqual(["SKILL.md", "cover.py", "preview"]);
    expect((await readdir(path.join(target, "pixel-16"))).sort()).toEqual(["README.md", "SKILL.md", "scripts"]);
  });
});

function tarEntry(name: string, body: string): Buffer {
  const content = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write("0000644", 100);
  header.write("0000000", 108);
  header.write("0000000", 116);
  header.write(content.length.toString(8).padStart(11, "0"), 124);
  header.write("00000000000", 136);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\0" + "00", 257);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
}
const tgz = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

describe("preinstalled Skills", () => {
  const prepared = path.resolve(".runtime/preinstalled-plugins/skills");
  const lock = async () => JSON.parse(await readFile("config/preinstalled-skills.json", "utf8")) as { skills: { collection: string; release: { id: string; version: string } }[] };
  const nameOf = (id: string) => id.slice(id.indexOf("/") + 1);
  const inCollection = async (collection: string) => (await lock()).skills.filter((entry) => entry.collection === `ohmygame/${collection}`).map((entry) => nameOf(entry.release.id)).sort();
  async function setup(options: { off?: string[]; prepared?: string } = {}) {
    const data = await temporary();
    const library = new SkillLibrary(path.join(data, "skill-library"));
    const plugins = {
      off: vi.fn(async (id: string) => options.off?.includes(id) ?? false),
      keepOffWhereInherited: vi.fn(async (_id: string) => {}),
      uninstall: vi.fn(async (_id: string) => {}),
    };
    const start = () => new PreinstalledSkillManager(options.prepared ?? prepared, data);
    return { data, library, plugins, start };
  }
  const names = async (library: SkillLibrary) => (await library.list()).global.map((item) => item.name).sort();

  it("installs the pinned Skills for every project, each loading in the kinds of project it names, and retires their plugins once", async () => {
    const { library, plugins, start } = await setup();
    expect(await start().seed(library, plugins)).toEqual([]);
    expect(await names(library)).toEqual((await lock()).skills.map((entry) => nameOf(entry.release.id)).sort());
    expect(plugins.uninstall.mock.calls.map(([id]) => id).sort()).toEqual(["ohmygame/game-studio", "ohmygame/web-game-studio"]);
    const skills = (await library.list()).global;
    for (const name of await inCollection("web-game-studio")) expect(skills.find((item) => item.name === name)?.projectTypes, name).toEqual(["web-game"]);
    for (const name of await inCollection("game-studio")) expect(skills.find((item) => item.name === name)?.projectTypes, name).toEqual(["general", "godot-game"]);
    const folder = await project();
    const loaded = async (type: string) => (await library.sessionSkills(folder, false, { type })).map((item) => path.basename(path.dirname(item.path))).sort();
    expect(await loaded("web-game")).toEqual(await inCollection("web-game-studio"));
    expect(await loaded("general")).toEqual(await inCollection("game-studio"));
    // Moved over once: a plugin installed again later stays.
    expect(await start().seed(library, plugins)).toEqual([]);
    expect(plugins.uninstall).toHaveBeenCalledTimes(2);
  });

  it("leaves a retired plugin's Skills off where the person had turned it off", async () => {
    const { library, plugins, start } = await setup({ off: ["ohmygame/game-studio"] });
    expect(await start().seed(library, plugins)).toEqual([]);
    expect(await names(library)).toEqual(await inCollection("web-game-studio"));
    expect(plugins.uninstall).toHaveBeenCalledWith("ohmygame/game-studio");
    // A project that turned the plugin off has its Skills off, until it turns one on.
    const folder = await temporary();
    await writeFile(path.join(folder, "ohmygame.json"), JSON.stringify({ type: "general", plugins: { "ohmygame/web-game-studio": false } }));
    const on = async () => (await library.list(folder)).global.filter((item) => item.on).map((item) => item.name);
    expect(await on()).toEqual([]);
    expect(await library.sessionSkills(folder)).toEqual([]);
    await library.setOn(folder, "phaser-2d-game", true, "general");
    expect(JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8")).skills).toEqual({ "phaser-2d-game": true });
    expect(await on()).toEqual(["phaser-2d-game"]);
    expect(plugins.keepOffWhereInherited.mock.calls).toEqual([["ohmygame/web-game-studio"]]);
  });

  it("keeps a retired plugin off in the projects that left it to the every-project switch", async () => {
    const id = "ohmygame/web-game-studio";
    const { library, plugins, start } = await setup();
    expect(await start().seed(library, plugins)).toEqual([]);
    // Off for every project, on in one: the others followed the switch, one with no file yet, one unreadable,
    // one carrying its own copy, and one whose folder is gone, which doesn't stop the rest.
    const [on, followed, bare, broken, forked] = await Promise.all([temporary(), temporary(), temporary(), temporary(), temporary()]);
    const gone = path.join(await temporary(), "gone");
    await mkdir(path.join(forked, ".ohmygame", "plugins", "ohmygame", "web-game-studio"), { recursive: true });
    await writeFile(path.join(on, "ohmygame.json"), JSON.stringify({ type: "general", plugins: { [id]: true } }));
    await writeFile(path.join(followed, "ohmygame.json"), JSON.stringify({ type: "general", plugins: { "ohmygame/godot": false } }));
    await writeFile(path.join(broken, "ohmygame.json"), "{");
    const read = async (folder: string) => JSON.parse(await readFile(path.join(folder, "ohmygame.json"), "utf8"));
    const godot = await temporary();
    await keepRetiredPluginOff(id, [
      ...[gone, on, followed, bare, broken, forked].map((folder) => ({ folder, initial: { type: "general" } })),
      { folder: godot, initial: { type: "ohmygame/godot:godot-game", plugins: { "ohmygame/godot": "1.0.3" } } },
    ]);
    expect(await read(godot)).toMatchObject({ type: "ohmygame/godot:godot-game", plugins: { "ohmygame/godot": "1.0.3", [id]: false } });
    expect((await read(on)).plugins).toEqual({ [id]: true });
    expect((await read(followed)).plugins).toEqual({ "ohmygame/godot": false, [id]: false });
    expect(await read(bare)).toMatchObject({ type: "general", plugins: { [id]: false } });
    expect(await readFile(path.join(broken, "ohmygame.json"), "utf8")).toBe("{");
    await expect(readFile(path.join(forked, "ohmygame.json"), "utf8")).rejects.toThrow();
    const enabled = async (folder: string) => (await library.list(folder)).global.filter((item) => item.on).map((item) => item.name).sort();
    expect(await enabled(on)).toEqual(await names(library));
    expect(await enabled(followed)).toEqual(await inCollection("game-studio"));
    expect(await enabled(bare)).toEqual(await inCollection("game-studio"));
  });

  it("doesn't bring back what the person removed, and updates only an untouched copy it installed", async () => {
    const { data, library, plugins, start } = await setup();
    const manager = start();
    await manager.seed(library, plugins);
    await manager.markRemoved("game-qa");
    await library.remove("game-qa", { scope: "global" });
    // Two copies from an older pin, one of them edited since.
    const old = "0000000000000000";
    const sources = path.join(data, "skill-library", "sources.json");
    const records = JSON.parse(await readFile(sources, "utf8"));
    const state = JSON.parse(await readFile(path.join(data, "skill-library", "preinstalled.json"), "utf8"));
    for (const name of ["game-studio", "game-foundations"]) {
      records.global[name].source.version = old;
      state.skills[`ohmygame/${name}`].version = old;
    }
    await writeFile(sources, JSON.stringify(records));
    await writeFile(path.join(data, "skill-library", "preinstalled.json"), JSON.stringify(state));
    await writeFile(path.join(library.globalRoot, "game-foundations", "NOTES.md"), "Mine.\n");

    expect(await start().seed(library, plugins)).toEqual([]);
    expect(await names(library)).not.toContain("game-qa");
    const versions = new Map((await library.marketInstalls({ scope: "global" })).map((item) => [item.name, item.version]));
    const pinned = new Map((await lock()).skills.map((entry) => [nameOf(entry.release.id), entry.release.version]));
    expect(versions.get("game-studio")).toBe(pinned.get("game-studio"));
    expect(versions.get("game-foundations")).toBe(old);
  });

  it("reads what it installed before market ids, by name, as OhMyGame's", async () => {
    const { data, library, plugins, start } = await setup();
    // As an older OhMyGame left it: both plugins moved over, one Skill removed, receipts by name.
    const state = path.join(data, "skill-library", "preinstalled.json");
    await mkdir(path.dirname(state), { recursive: true });
    await writeFile(state, JSON.stringify({ version: 1, skills: { "game-qa": { removed: true } }, retired: ["ohmygame/web-game-studio", "ohmygame/game-studio"] }));
    expect(await start().seed(library, plugins)).toEqual([]);
    expect(await names(library)).not.toContain("game-qa");
    expect(plugins.uninstall).not.toHaveBeenCalled();
    const saved = JSON.parse(await readFile(state, "utf8"));
    expect(saved.version).toBe(2);
    expect(saved.skills["ohmygame/game-qa"]).toEqual({ removed: true });
    expect(saved.skills["game-qa"]).toBeUndefined();
    expect(saved.skills["ohmygame/game-studio"]).toMatchObject({ removed: false });
  });

  it("keeps a plugin whose Skills couldn't be installed, to try again", async () => {
    const copy = await temporary();
    await cp(prepared, copy, { recursive: true });
    const [missing] = await inCollection("web-game-studio");
    const entry = (await lock()).skills.find((item) => nameOf(item.release.id) === missing)!;
    await rm(path.join(copy, `${missing}-${entry.release.version}.zip`));
    const { library, plugins, start } = await setup({ prepared: copy });
    const errors = await start().seed(library, plugins);
    expect(errors).toHaveLength(1);
    expect(plugins.uninstall.mock.calls.map(([id]) => id)).toEqual(["ohmygame/game-studio"]);
  });
});
