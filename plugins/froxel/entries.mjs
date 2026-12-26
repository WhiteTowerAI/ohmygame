import { inspect, sceneInfo, undo } from "./scene.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const schema = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

const library = {
  name: "library", summary: "List Froxel starter models and their exact names.",
  risk: "read", scope: "project", input: schema({}),
  async run(_, host) {
    const reply = await host.mcp({ program: "froxel", args: ["mcp"] }, "tools/call",
      { name: "list_library", arguments: {} });
    const text = reply.content?.filter(c => c.type === "text").map(c => c.text).join("\n");
    if (reply.isError || !text) throw new Error(text || "No Froxel library response");
    return text;
  },
};

// Run each edit in a separate document. Only the project host reads source
// files and commits results. Never forward arbitrary command lines or paths.
function asset(name, summary, tool, ext) {
  const create = name === "create";
  const field = create ? "model" : "file";
  return {
    name, summary, risk: "write", scope: "project", positional: [field],
    examples: [{ input: { [field]: create ? "Frog" : "assets/frog.vox" } }],
    input: schema({ [field]: { type: "string", minLength: 1,
      description: create ? "Exact model name from froxel_library" : "Project-relative VOX file" } }),
    async run(input, host) {
      await mkdir(host.data, { recursive: true });
      const dir = await mkdtemp(join(host.data, "job-"));
      try {
        const out = join(dir, "result." + ext);
        const args = ["run", tool];
        if (create) {
          args.push("--json", JSON.stringify({ name: input.model }), "--out", out);
        } else {
          const file = input.file;
          if (!/\.vox$/i.test(file) || /[:\\]/.test(file) || file.includes("\0") ||
              file.split("/").some(part => !part || part === "." || part === "..")) {
            throw new Error("Expected a project-relative VOX file");
          }
          const source = join(dir, "source.vox");
          await writeFile(source, await host.read(file));
          args.push("--input", source, "--path", out);
        }
        const result = await host.run("froxel", args, { progress: false });
        if (result.exitCode !== 0) throw new Error(result.stderr || "Froxel failed");
        const path = "assets/froxel/" + randomUUID() + "." + ext;
        await host.write(path, await readFile(out));
        return { text: path };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

// Generate drafts outside the game. Only an explicit save writes a project file.
function studio(save) {
  return {
    name: save ? "save" : "draft", agents: false, scope: "project", risk: save ? "write" : "read",
    summary: save ? "Add a configured model to the project." : "Preview a library model in the panel.",
    input: schema({
      model: { type: "string", minLength: 1 },
      params: { type: "object", additionalProperties: { type: ["number", "boolean"] } },
      format: { type: "string", enum: save ? ["vox", "png", "glb"] : ["thumb", "glb"] },
    }),
    async run({ model, params, format }, host) {
      await mkdir(host.data, { recursive: true });
      const dir = await mkdtemp(join(host.data, "job-"));
      try {
        const run = async (...args) => {
          const result = await host.run("froxel", ["run", ...args], { progress: false });
          if (result.exitCode !== 0) throw new Error(result.stderr || "Froxel failed");
        };
        const vox = join(dir, "model.vox");
        await run("insert_library", "--json", JSON.stringify({ name: model, params: Object.keys(params).length ? params : undefined }), "--out", vox);
        const ext = format === "thumb" || format === "sprite" ? "png" : format;
        const output = join(dir, "model." + ext);
        if (ext !== "vox") {
          const options = format === "thumb" ? ["--json", '{"width":128,"height":128}']
            : format === "sprite" ? ["--json", '{"background":"#00000000","width":512,"height":512,"yaw":-35}'] : [];
          await run(ext === "glb" ? "export_mesh" : "preview", "--input", vox, "--path", output, ...options);
        }
        const bytes = await readFile(output);
        if (!save) return { text: model, data: { bytes: bytes.toString("base64") } };
        const path = "assets/froxel/" + model.replace(/[^a-z0-9-]+/gi, "-") + "-" + randomUUID() + "." + ext;
        await host.write(path, bytes);
        return { text: path };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

const place = {
  name: "place", scope: "project", risk: "write",
  summary: "Place a Froxel prop in a starter game. Writes an asset and updates game.js.",
  input: schema({ model: {type:"string", minLength:1}, params: {type:"object", additionalProperties:{type:["number","boolean"]}} }),
  async run({ model, params }, host) {
    const target = await inspect(host);
    if (!target) throw new Error("Placement requires a stock Three.js or Canvas starter. Use Add to project for custom games.");
    if (target.full) throw new Error("All eight prop positions are occupied. Undo a placement first.");
    const result = await studio(true).run({model, params, format: target.kind === "three" ? "glb" : "sprite"}, host);
    await target.commit([...target.files, result.text]);
    return result;
  },
};

export default [
  sceneInfo, place, undo,
  studio(false), studio(true),
  library,
  asset("create", "Create an editable VOX from a Froxel library model.", "insert_library", "vox"),
  asset("preview", "Draw a PNG preview of a project VOX file.", "preview", "png"),
  asset("export", "Export a project VOX as a GLB for a game engine.", "export_mesh", "glb"),
];
