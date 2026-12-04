import type { FastifyInstance, FastifyReply } from "fastify";
import { fileExtension } from "../shared/media-files.js";
import {
  MARKET_ID_MAX_LENGTH,
  MARKET_ID_PATTERN,
  SKILL_ARCHIVE_MAX_BYTES,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  isOwnSkill,
  type InstallSkillsRequest,
  type PublishSkillsRequest,
  type SkillMarketListing,
  type SkillScope,
  type SkillUpdate,
} from "../shared/skills.js";
import { sniffImageType } from "./image-format.js";
import { PluginFileError } from "./plugin-files.js";
import { GitHubError, type GitHubAccount } from "./plugin-github.js";
import { projectFolderKey } from "./project-plugins.js";
import { publishSkills, SKILL_COVER_MAX_BYTES } from "./skill-github.js";
import { SkillLibraryError, type SkillLibrary, type SkillPlace } from "./skill-library.js";
import { SkillMarketError, type SkillMarket } from "./skill-market.js";
import { WorkspaceError } from "./workspace.js";

/** Text a Skill's page shows as it is: Markdown, scripts and data. */
const TEXT_FILES = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv", ".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".gd", ".cs", ".lua", ".html", ".css", ".xml"]);

const name = { type: "string", pattern: SKILL_NAME_PATTERN, maxLength: SKILL_NAME_MAX_LENGTH } as const;
const scope = { type: "string", enum: ["global", "project"] } as const;
const sourceSchema = {
  oneOf: [
    { type: "object", additionalProperties: false, required: ["type", "url"], properties: { type: { const: "github" }, url: { type: "string", minLength: 1, maxLength: 2048 } } },
    { type: "object", additionalProperties: false, required: ["type", "path"], properties: { type: { const: "directory" }, path: { type: "string", minLength: 1, maxLength: 4096 } } },
  ],
} as const;
const skillParams = { type: "object", required: ["scope", "name"], properties: { scope, name } } as const;

/**
 * `/skills`: the Skills the person installs, for every project or one
 * project. `project` names the project by id. See docs/skills.md.
 */
export function registerSkillRoutes(app: FastifyInstance, { library, market, github, project, projects, leavingEveryProject }: {
  library: SkillLibrary;
  /** The GitHub account the person publishes their own Skills with; without one, publishing is off. */
  github?: GitHubAccount;
  /** Told when the person removes a Skill for every project (first) or moves it into one (once moved), so the app doesn't bring it back. */
  leavingEveryProject?: (name: string) => Promise<void>;
  /** The Skills market; without one, its routes say it is off. */
  market?: SkillMarket;
  /** A project's folder, and the type to write in a new `ohmygame.json`. */
  project: (id: string) => { folder: string; initialType: string } | undefined;
  /** The ids of the person's projects, for `projects=all`. */
  projects: () => string[];
}) {
  const failed = (reply: FastifyReply, cause: unknown) => {
    if (cause instanceof SkillLibraryError && cause.code)
      return reply.code(cause.statusCode).send({ error: cause.message, code: cause.code, ...(cause.names?.length ? { conflicts: cause.names } : {}) });
    if (cause instanceof SkillLibraryError || cause instanceof PluginFileError || cause instanceof SkillMarketError || cause instanceof GitHubError) return reply.code(cause.statusCode).send({ error: cause.message });
    if (cause instanceof WorkspaceError) return reply.code(cause.code === "ENOENT" ? 404 : 400).send({ error: cause.message });
    // An `ohmygame.json` that can't be read is never written over.
    if (cause instanceof Error && /^ohmygame\.json (?:is invalid|does not exist)/.test(cause.message)) return reply.code(409).send({ error: cause.message });
    throw cause;
  };
  /** Where `scope` and `project` point, with the project's real folder. */
  const place = async (scope: SkillScope, id: string | undefined): Promise<SkillPlace> => {
    if (scope === "global") return { scope };
    const found = id ? project(id) : undefined;
    if (!found) throw new SkillLibraryError(id ? "There is no such project." : "Name the project.", id ? 404 : 400);
    return { scope, folder: await projectFolderKey(found.folder) };
  };

  app.get<{ Querystring: { project?: string; projects?: string } }>("/skills", async (request, reply) => {
    try {
      const id = request.query.project;
      if (request.query.projects === "all") {
        const listed = await Promise.all(projects().map(async (each) => {
          const found = project(each);
          // A project whose folder is gone or unreadable has nothing to list.
          const skills = found ? await library.projectSkills(found.folder).catch(() => []) : [];
          return { project: each, skills };
        }));
        return { ...(await library.list()), projects: listed.filter(({ skills }) => skills.length) };
      }
      if (!id) return await library.list();
      const found = project(id);
      if (!found) return reply.code(404).send({ error: "There is no such project." });
      return await library.list(found.folder);
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.post<{ Body: InstallSkillsRequest }>("/skills", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["source", "scope"],
        properties: {
          source: sourceSchema,
          scope,
          project: { type: "string", minLength: 1 },
          names: { type: "array", items: name, maxItems: 200 },
          replace: { type: "boolean" },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const { source, scope: where, project: id, names, replace } = request.body;
      const result = await library.install(source, await place(where, id), { ...(names ? { names } : {}), ...(replace ? { replace } : {}) });
      return reply.code(201).send(result);
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // What a source holds, to choose from before installing.
  app.post<{ Body: Omit<InstallSkillsRequest, "names" | "replace"> }>("/skills/inspect", {
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["source", "scope"],
        properties: { source: sourceSchema, scope, project: { type: "string", minLength: 1 } },
      },
    },
  }, async (request, reply) => {
    try {
      return await library.inspect(request.body.source, await place(request.body.scope, request.body.project));
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // A ZIP the person chose, as the request's body.
  app.addContentTypeParser("application/zip", { parseAs: "buffer", bodyLimit: SKILL_ARCHIVE_MAX_BYTES }, (_request, body, done) => done(null, body));
  // The daemon doesn't coerce query strings: one `names` is a string, and `replace` is "true".
  app.post<{ Querystring: { scope: SkillScope; project?: string; name?: string; names?: string | string[]; replace?: "true" | "false" }; Body: Buffer }>("/skills/archive", {
    bodyLimit: SKILL_ARCHIVE_MAX_BYTES,
    schema: {
      querystring: {
        type: "object",
        required: ["scope"],
        properties: {
          scope, project: { type: "string", minLength: 1 }, name: { type: "string", maxLength: 255 },
          names: { anyOf: [name, { type: "array", items: name, maxItems: 200 }] }, replace: { type: "string", enum: ["true", "false"] },
        },
      },
    },
  }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ error: "Send the Skills as a ZIP." });
    try {
      const { scope: where, project: id, name: file, names, replace } = request.query;
      const result = await library.installArchive(request.body, await place(where, id), {
        ...(file ? { name: file } : {}), ...(names ? { names: [names].flat() } : {}), ...(replace === "true" ? { replace: true } : {}),
      });
      return reply.code(201).send(result);
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.post<{ Querystring: { scope: SkillScope; project?: string; name?: string }; Body: Buffer }>("/skills/archive/inspect", {
    bodyLimit: SKILL_ARCHIVE_MAX_BYTES,
    schema: {
      querystring: {
        type: "object",
        required: ["scope"],
        properties: { scope, project: { type: "string", minLength: 1 }, name: { type: "string", maxLength: 255 } },
      },
    },
  }, async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ error: "Send the Skills as a ZIP." });
    try {
      const { scope: where, project: id, name: file } = request.query;
      return await library.inspectArchive(request.body, await place(where, id), file ? { name: file } : {});
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.delete<{ Params: { scope: SkillScope; name: string }; Querystring: { project?: string } }>("/skills/:scope/:name", {
    schema: { params: skillParams },
  }, async (request, reply) => {
    try {
      const where = await place(request.params.scope, request.query.project);
      if (where.scope === "global") await leavingEveryProject?.(request.params.name);
      await library.remove(request.params.name, where);
      return reply.code(204).send();
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // To the other scope: from every project into `project`, or from it to every project.
  app.post<{ Params: { scope: SkillScope; name: string }; Body: { project: string } }>("/skills/:scope/:name/move", {
    schema: {
      params: skillParams,
      body: { type: "object", additionalProperties: false, required: ["project"], properties: { project: { type: "string", minLength: 1 } } },
    },
  }, async (request, reply) => {
    try {
      const { scope: from, name: skill } = request.params;
      const inProject = await place("project", request.body.project);
      const moved = from === "global"
        ? await library.move(skill, { scope: "global" }, inProject)
        : await library.move(skill, inProject, { scope: "global" });
      if (from === "global") await leavingEveryProject?.(skill);
      return moved;
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // `projectId`, so the change waits for the project's workspace like its other writes, and an Undo doesn't take it along.
  app.put<{ Params: { projectId: string; name: string }; Body: { on: boolean } }>("/projects/:projectId/skills/:name", {
    schema: {
      params: { type: "object", required: ["projectId", "name"], properties: { projectId: { type: "string" }, name } },
      body: { type: "object", additionalProperties: false, required: ["on"], properties: { on: { type: "boolean" } } },
    },
  }, async (request, reply) => {
    const found = project(request.params.projectId);
    if (!found) return reply.code(404).send({ error: "There is no such project." });
    try {
      await library.setOn(found.folder, request.params.name, request.body.on, found.initialType);
      return await library.list(found.folder);
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // Where a Skill's folder is, for the desktop app to show it.
  app.get<{ Params: { scope: SkillScope; name: string }; Querystring: { project?: string } }>("/skills/:scope/:name/folder", {
    schema: { params: skillParams },
  }, async (request, reply) => {
    try {
      return { path: await library.folder(request.params.name, await place(request.params.scope, request.query.project)) };
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.get<{ Params: { scope: SkillScope; name: string }; Querystring: { project?: string } }>("/skills/:scope/:name/files", {
    schema: { params: skillParams },
  }, async (request, reply) => {
    try {
      return await library.files(request.params.name, await place(request.params.scope, request.query.project));
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.get<{ Params: { scope: SkillScope; name: string }; Querystring: { project?: string; path?: string } }>("/skills/:scope/:name/file", {
    schema: { params: skillParams },
  }, async (request, reply) => {
    if (!request.query.path) return reply.code(400).send({ error: "File path is required" });
    try {
      const file = await library.open(request.params.name, await place(request.params.scope, request.query.project), request.query.path);
      const text = file.contentType === "application/octet-stream" && TEXT_FILES.has(fileExtension(request.query.path).toLowerCase());
      return reply
        .type(text ? "text/plain; charset=utf-8" : file.contentType)
        .header("content-length", file.size)
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .send(file.stream());
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // The Skills market: what it lists, its pictures, installing and updating from it.
  const id = { type: "string", pattern: MARKET_ID_PATTERN, maxLength: MARKET_ID_MAX_LENGTH } as const;
  const marketBody = {
    type: "object",
    additionalProperties: false,
    required: ["id", "scope"],
    properties: { id, scope, project: { type: "string", maxLength: 200 }, replace: { type: "boolean" }, rename: { type: "boolean" } },
  } as const;

  // The person's own Skills where they are, published to Discover from their GitHub account: one as itself, or
  // several as a collection in `repository`. Skills from the market or someone's repository aren't theirs to publish.
  app.post<{ Body: PublishSkillsRequest }>("/skills/publish-github", {
    bodyLimit: Math.ceil(SKILL_COVER_MAX_BYTES * 4 / 3) + 64 * 1024,
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["scope", "names"],
        properties: {
          scope,
          project: { type: "string", maxLength: 200 },
          names: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: name },
          repository: { type: "string", maxLength: 100 },
          title: { type: "string", maxLength: 200 },
          description: { type: "string", maxLength: 1000 },
          cover: { type: "string", maxLength: Math.ceil(SKILL_COVER_MAX_BYTES * 4 / 3) + 4 },
        },
      },
    },
  }, async (request, reply) => {
    if (!github) return reply.code(409).send({ error: "Publishing to GitHub is off." });
    const { names, repository, title = "", description = "", cover } = request.body;
    try {
      const where = await place(request.body.scope, request.body.project);
      const here = where.scope === "global" ? (await library.list()).global : await library.projectSkills(where.folder);
      for (const each of names) {
        const skill = here.find((other) => other.name === each);
        if (!skill) return reply.code(404).send({ error: `There is no Skill ${each} here.` });
        if (!isOwnSkill(skill)) return reply.code(400).send({ error: `${each} came from someone else's repository or the market; only your own Skills can be published.` });
      }
      let picture: { bytes: Buffer; extension: string } | undefined;
      if (cover) {
        const bytes = Buffer.from(cover, "base64");
        const type = sniffImageType(bytes);
        if (!type || bytes.length > SKILL_COVER_MAX_BYTES) return reply.code(400).send({ error: `A cover is a PNG, JPEG or WebP picture of up to ${SKILL_COVER_MAX_BYTES / 1024 / 1024} MB.` });
        picture = { bytes, extension: type === "image/jpeg" ? "jpg" : type.slice("image/".length) };
      }
      if (names.length > 1 && !repository) return reply.code(400).send({ error: "Name the repository the collection goes in." });
      const skills = await Promise.all(names.map(async (each) => ({ name: each, folder: await library.folder(each, where) })));
      return await publishSkills(github, skills, names.length > 1 ? { repository: repository!, title, description, ...(picture ? { cover: picture } : {}) } : undefined,
        here.map((skill) => skill.name));
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.get<{ Querystring: { locale?: string } }>("/skills/market", async (request) =>
    market ? market.listing(request.query.locale) : { status: "off", categories: [], collections: [], skills: [] });

  app.get<{ Querystring: { path?: string } }>("/skills/market/asset", async (request, reply) => {
    const asset = request.query.path ? await market?.asset(request.query.path).catch(() => undefined) : undefined;
    if (!asset) return reply.code(404).send({ error: "There is no such picture." });
    return reply
      .type(asset.contentType)
      // Named by its contents, so it never changes.
      .header("cache-control", "private, max-age=31536000, immutable")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(asset.bytes);
  });

  app.get<{ Params: { id: string } }>("/skills/market/avatars/:id", {
    schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^[0-9]{1,12}$" } } } },
  }, async (request, reply) => {
    const avatar = await market?.avatar(request.params.id).catch(() => undefined);
    if (!avatar) return reply.code(404).send({ error: "Avatar not found" });
    return reply
      .type(avatar.contentType)
      .header("cache-control", "private, max-age=86400")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(avatar.bytes);
  });

  /**
   * The folders here of the market's Skills `ids` link to, them included, that
   * are there under another name: installed beside another Skill of theirs.
   */
  const localFolders = (installs: readonly { id: string; name: string }[], ids: readonly string[], listing: SkillMarketListing) => {
    const links = new Map(listing.skills.map((skill) => [skill.id, skill.links ?? []]));
    const reached = new Set<string>();
    for (const queue = [...ids]; queue.length;) {
      const next = queue.shift()!;
      if (reached.has(next)) continue;
      reached.add(next);
      queue.push(...(links.get(next) ?? []));
    }
    const local: Record<string, string> = {};
    for (const install of installs) {
      const name = install.id.slice(install.id.indexOf("/") + 1);
      if (reached.has(install.id) && install.name !== name) local[name] = install.name;
    }
    return local;
  };

  // Installs a Skill and those it links to that aren't there yet. One whose name another Skill has there, or that is
  // there already itself, is installed only with `replace`, which replaces it, or, for another Skill's name, `rename`,
  // which installs it beside that one as `<name>-<publisher>`. With `collection`, `id` names a collection, and its Skills not
  // there yet are installed, or all of them, which asks to replace them, when every one is there.
  app.post<{ Body: { id: string; collection?: boolean; scope: SkillScope; project?: string; replace?: boolean; rename?: boolean } }>("/skills/market/install", {
    schema: { body: { ...marketBody, properties: { ...marketBody.properties, collection: { type: "boolean" } } } },
  }, async (request, reply) => {
    if (!market) return reply.code(409).send({ error: "The Skills market is off." });
    try {
      const where = await place(request.body.scope, request.body.project);
      const listing = await market.listing(undefined);
      // There already means the same Skill, by id, whatever its folder is called.
      const installs = await library.marketInstalls(where);
      const present = new Set(installs.map(({ id }) => id));
      let ids = [request.body.id];
      let collection = listing.skills.find((skill) => skill.id === request.body.id)?.collection;
      if (request.body.collection) {
        const found = listing.collections.find((each) => each.id === request.body.id);
        if (!found) return reply.code(404).send({ error: `The Skills market has no collection ${request.body.id}.` });
        const missing = found.skills.filter((id) => !present.has(id));
        ids = request.body.replace || !missing.length ? found.skills : missing;
        collection = found.id;
      }
      const downloads = await market.download(ids, { skip: present });
      const local = localFolders(installs, ids, listing);
      return reply.code(201).send(await library.installMarket(downloads, where, {
        ...(request.body.replace ? { replace: downloads.map((download) => local[download.name] ?? download.name) } : {}),
        ...(request.body.rename ? { rename: true } : {}),
        ...(Object.keys(local).length ? { local } : {}),
        ...(collection ? { collection } : {}),
      }));
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // Replaces an installed market Skill with the market's version, alone: the Skills it links to update by themselves.
  // Files changed since it was installed are replaced only when `confirmed`.
  app.post<{ Body: { id: string; scope: SkillScope; project?: string; confirmed?: boolean } }>("/skills/market/update", {
    schema: { body: { ...marketBody, properties: { id, scope, project: { type: "string", maxLength: 200 }, confirmed: { type: "boolean" } } } },
  }, async (request, reply) => {
    if (!market) return reply.code(409).send({ error: "The Skills market is off." });
    try {
      const where = await place(request.body.scope, request.body.project);
      const installs = await library.marketInstalls(where);
      const installed = installs.find((skill) => skill.id === request.body.id);
      if (!installed) return reply.code(404).send({ error: `There is no Skill ${request.body.id} from the market here.` });
      const listing = await market.listing(undefined);
      const listed = listing.skills.find((skill) => skill.id === request.body.id);
      const downloads = await market.download([request.body.id], { alone: true });
      const local = localFolders(installs, [request.body.id], listing);
      return await library.installMarket(downloads, where, {
        replace: [installed.name],
        ...(Object.keys(local).length ? { local } : {}),
        update: { confirmed: request.body.confirmed === true },
        ...(listed?.collection ? { collection: listed.collection } : {}),
      });
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  // The installed market Skills the market has a newer version of, everywhere.
  app.get("/skills/market/updates", async (_request, reply): Promise<SkillUpdate[] | undefined> => {
    if (!market) return [];
    try {
      const latest = await market.versions();
      const updates: SkillUpdate[] = [];
      const add = (installs: { id: string; name: string; version: string; modified: boolean }[], scope: SkillScope, project?: string) => {
        for (const install of installs) {
          const version = latest.get(install.id);
          if (version && version !== install.version)
            updates.push({ id: install.id, name: install.name, scope, ...(project ? { project } : {}), version: install.version, latest: version, modified: install.modified });
        }
      };
      add(await library.marketInstalls({ scope: "global" }), "global");
      for (const id of projects()) {
        const found = project(id);
        // A project whose folder is gone or unreadable has nothing to update.
        if (found) add(await projectFolderKey(found.folder).then((folder) => library.marketInstalls({ scope: "project", folder })).catch(() => []), "project", id);
      }
      return updates;
    } catch (cause) {
      return failed(reply, cause);
    }
  });
}
