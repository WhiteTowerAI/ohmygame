// The Blender plugin's entries. Blender is started by the engine (`host.run`, the "blender" program in
// omg-plugin.json), in the project's folder, without its window (`--background`) and with its factory settings:
// the person's add-ons and preferences don't change what an export makes, and Blender's own settings folder is the
// plugin's (`host.data`), so nothing is written into theirs. `.blend` files stay the source; the .glb next to them is
// what the game loads, so export again after each change.
import path from "node:path";

const MISSING = "Blender isn't on this computer. Get Blender 4.2 or later from blender.org (on a Mac, into Applications).";
const RESULT = "OMG_RESULT ";
/** Triangles past this make a slow web game on a phone. */
const HEAVY = 200_000;

/** Exports the open file as GLB and prints what it holds; argv after "--": out, animations, modifiers. */
const EXPORT = `
import bpy, json, sys
out, animations, modifiers = sys.argv[sys.argv.index("--") + 1:][:3]
depsgraph = bpy.context.evaluated_depsgraph_get()
triangles = 0
for thing in bpy.context.scene.objects:
    if thing.type == "MESH":
        shown = thing.evaluated_get(depsgraph) if modifiers == "1" else thing
        mesh = shown.to_mesh()
        mesh.calc_loop_triangles()
        triangles += len(mesh.loop_triangles)
        shown.to_mesh_clear()
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_apply=modifiers == "1", export_animations=animations == "1")
print("${RESULT}" + json.dumps({"triangles": triangles}))
`;

/** A file in the project: relative, forward slashes, not out of it. */
function inProject(file, what) {
  const clean = String(file).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) throw new Error(`${what} must be a path inside the project, like models/hero.blend; got ${file}.`);
  return clean;
}

/** Blender's settings in the plugin's own folder, and no Python caches written into Blender's. */
const quiet = (host) => {
  const own = path.join(host.data, "blender-user");
  return { BLENDER_USER_RESOURCES: own, BLENDER_USER_CONFIG: path.join(own, "config"), BLENDER_USER_SCRIPTS: path.join(own, "scripts"), BLENDER_USER_DATAFILES: path.join(own, "datafiles"), BLENDER_USER_EXTENSIONS: path.join(own, "extensions"), PYTHONDONTWRITEBYTECODE: "1" };
};

async function blender(host) {
  const executable = await host.which("blender");
  if (!executable) throw new Error(MISSING);
  const { exitCode, output } = await host.run("blender", ["--version"], { timeoutMs: 60_000, env: quiet(host) });
  if (exitCode !== 0) throw new Error(`Blender (${executable}) failed to start (exit ${exitCode}):\n${output.trim().slice(-1000)}`);
  return { executable, version: output.split("\n").find((line) => line.startsWith("Blender ")) ?? output.trim().split("\n")[0] ?? "" };
}

/** What a GLB holds, from its JSON chunk. */
function glbSummary(bytes) {
  const view = Buffer.from(bytes);
  if (view.length < 20 || view.toString("latin1", 0, 4) !== "glTF" || view.readUInt32LE(4) !== 2 || view.toString("latin1", 16, 20) !== "JSON") return undefined;
  const json = JSON.parse(view.toString("utf8", 20, 20 + view.readUInt32LE(12)));
  return { meshes: (json.meshes ?? []).length, materials: (json.materials ?? []).length, animations: (json.animations ?? []).map((animation, index) => animation.name || `animation ${index}`), bytes: view.length };
}

const size = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const plural = (count, word, words = `${word}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? word : words}`;

export default [
  {
    name: "status",
    summary: "Say which Blender this plugin uses",
    risk: "read",
    async run(_input, host) {
      if (!(await host.which("blender"))) return { text: MISSING, data: { found: false } };
      const { executable, version } = await blender(host);
      return { text: `${version}: ${executable}`, data: { found: true, executable, version } };
    },
  },
  {
    name: "export",
    summary: "Export a .blend file as a .glb (glTF) model with its materials and animations",
    description:
      "Runs Blender without its window on the file and writes <to>/<name>.glb (next to the file, with its name, by default; replaced): every object in the scene, modifiers applied, materials, and each action as an animation clip (actions in NLA tracks export as clips of their own). Then reads the .glb back and says its meshes, triangles, materials and animations. three.js: new GLTFLoader().load(url), then an AnimationMixer for the clips (the Blender template shows both). Keep editing the .blend and export again; don't edit the .glb.",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", minLength: 1, description: "The .blend file, in the project" },
        to: { type: "string", minLength: 1, description: "The folder for the .glb, in the project; the file's own folder by default" },
        name: { type: "string", pattern: "^[A-Za-z0-9._-]+$", description: "The .glb's name without extension; the file's by default" },
        animations: { type: "boolean", default: true, description: "Include animations" },
        modifiers: { type: "boolean", default: true, description: "Apply modifiers (as Blender shows the model)" },
      },
    },
    async run(input, host) {
      const file = inProject(input.file, "The file");
      if (!/\.blend$/i.test(file)) throw new Error(`${file} isn't a .blend file.`);
      await host.read(file).catch(() => {
        throw new Error(`There is no ${file} in this project.`);
      });
      const to = input.to ? inProject(input.to, "--to") : path.posix.dirname(file);
      const name = input.name ?? path.posix.basename(file).replace(/\.blend$/i, "");
      const out = to === "." ? `${name}.glb` : `${to}/${name}.glb`;
      await blender(host);
      // Blender doesn't make the folder; this is replaced.
      await host.write(out, "");
      host.progress(`Exporting ${file}`);
      const args = ["--background", file, "--factory-startup", "--python-exit-code", "1", "--python-expr", EXPORT, "--", out, input.animations === false ? "0" : "1", input.modifiers === false ? "0" : "1"];
      const { exitCode, output } = await host.run("blender", args, { timeoutMs: 600_000, env: quiet(host) });
      const said = output.split("\n").find((line) => line.startsWith(RESULT));
      if (exitCode !== 0 || !said) throw new Error(`Blender couldn't export ${file} (exit ${exitCode}):\n${output.trim().split("\n").slice(-30).join("\n")}`);
      const { triangles } = JSON.parse(said.slice(RESULT.length));
      const glb = glbSummary(await host.read(out));
      if (!glb) throw new Error(`${out} isn't a glTF binary; Blender said:\n${output.trim().split("\n").slice(-30).join("\n")}`);
      if (!glb.meshes) throw new Error(`${file} has no meshes to export; ${out} is empty.`);
      const notes = [
        `Exported ${file} to ${out} (${size(glb.bytes)}): ${plural(glb.meshes, "mesh", "meshes")}, ${plural(triangles, "triangle")}, ${plural(glb.materials, "material")}.`,
        glb.animations.length ? `Animations: ${glb.animations.join(", ")}.` : "No animations.",
        ...(triangles > HEAVY ? [`${plural(triangles, "triangle")} is a lot for a web game on a phone; a Decimate modifier in Blender lowers it.`] : []),
      ];
      return { text: notes.join("\n"), data: { file: out, bytes: glb.bytes, meshes: glb.meshes, triangles, materials: glb.materials, animations: glb.animations }, files: [path.join(host.project, out)] };
    },
  },
  {
    name: "script",
    summary: "Run a Python script in Blender without its window, to make or change models",
    description:
      "Runs `blender --background [file] --factory-startup --python <script> -- [args]`: the script uses Blender's Python API (bpy; docs.blender.org/api) and should save what it changes (bpy.ops.wm.save_as_mainfile). With --file the script starts with that .blend open; --arg values reach it after \"--\" in sys.argv. A Python error fails the run. What the script prints comes back. Export again afterwards.",
    risk: "write",
    scope: "project",
    positional: ["script"],
    input: {
      type: "object",
      required: ["script"],
      properties: {
        script: { type: "string", minLength: 1, description: "The .py file, in the project" },
        file: { type: "string", minLength: 1, description: "A .blend file to open first, in the project" },
        arg: { type: "array", maxItems: 50, items: { type: "string" }, description: "Values for the script, after -- in sys.argv" },
      },
    },
    async run(input, host) {
      const script = inProject(input.script, "The script");
      const file = input.file ? inProject(input.file, "--file") : undefined;
      await blender(host);
      host.progress(`Running ${script}`);
      const args = ["--background", ...(file ? [file] : []), "--factory-startup", "--python-exit-code", "1", "--python", script, "--", ...(input.arg ?? [])];
      const { exitCode, output } = await host.run("blender", args, { timeoutMs: 1_800_000, env: quiet(host) });
      // Blender's own lines (its version, "Blender quit") aren't the script's.
      const shown = output
        .trim()
        .split("\n")
        .filter((line) => !/^Blender \d|^Blender quit$|^Read blend:|^$/.test(line))
        .slice(-40)
        .join("\n");
      if (exitCode !== 0) throw new Error(`${script} failed in Blender (exit ${exitCode}):\n${shown}`);
      return { text: shown ? `Ran ${script}. It printed:\n${shown}` : `Ran ${script}.`, data: { exitCode, output: output.slice(-8000) } };
    },
  },
  {
    name: "open",
    summary: "Open a .blend file in Blender, for the person",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: { type: "object", properties: { file: { type: "string", minLength: 1, description: "The file to open; Blender alone without one" } } },
    async run(input, host) {
      const file = input.file ? inProject(input.file, "The file") : undefined;
      // Their own Blender, with their settings.
      await host.run("blender", file ? [file] : [], { background: true });
      return file ? `Opened ${file} in Blender.` : "Opened Blender.";
    },
  },
];
