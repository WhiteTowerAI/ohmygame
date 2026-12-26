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

export default [
  library,
  asset("create", "Create an editable VOX from a Froxel library model.", "insert_library", "vox"),
  asset("preview", "Draw a PNG preview of a project VOX file.", "preview", "png"),
  asset("export", "Export a project VOX as a GLB for a game engine.", "export_mesh", "glb"),
];
