import type { FastifyInstance, FastifyReply } from "fastify";
import { fileExtension } from "../shared/media-files.js";
import {
  SKILL_ARCHIVE_MAX_BYTES,
  SKILL_NAME_MAX_LENGTH,
  SKILL_NAME_PATTERN,
  type InstallSkillsRequest,
  type SkillScope,
} from "../shared/skills.js";
import { PluginFileError } from "./plugin-files.js";
import { projectFolderKey } from "./project-plugins.js";
import { SkillLibraryError, type SkillLibrary, type SkillPlace } from "./skill-library.js";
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
export function registerSkillRoutes(app: FastifyInstance, { library, project, projects }: {
  library: SkillLibrary;
  /** A project's folder, and the type to write in a new `ohmygame.json`. */
  project: (id: string) => { folder: string; initialType: string } | undefined;
  /** The ids of the person's projects, for `projects=all`. */
  projects: () => string[];
}) {
  const failed = (reply: FastifyReply, cause: unknown) => {
    if (cause instanceof SkillLibraryError || cause instanceof PluginFileError) return reply.code(cause.statusCode).send({ error: cause.message });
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
      await library.remove(request.params.name, await place(request.params.scope, request.query.project));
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
      return moved;
    } catch (cause) {
      return failed(reply, cause);
    }
  });

  app.put<{ Params: { id: string; name: string }; Body: { on: boolean } }>("/projects/:id/skills/:name", {
    schema: {
      params: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name } },
      body: { type: "object", additionalProperties: false, required: ["on"], properties: { on: { type: "boolean" } } },
    },
  }, async (request, reply) => {
    const found = project(request.params.id);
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
}
