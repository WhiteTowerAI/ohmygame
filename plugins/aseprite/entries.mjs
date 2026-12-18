// The Aseprite plugin's entries. Aseprite is started by the engine (`host.run`, the "aseprite" program in
// omg-plugin.json), in the project's folder: `--batch` exports a sprite sheet with its frame and tag data, and
// runs Lua scripts, Aseprite's own way to edit sprites without its window. `.aseprite` files stay the source; the
// sheet and JSON next to them in assets/ are what the game loads, so export again after each edit.
import path from "node:path";

/** A file in the project: relative, forward slashes, not out of it. */
function inProject(file, what) {
  const clean = String(file).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || path.posix.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) throw new Error(`${what} must be a path inside the project, like assets/hero.aseprite; got ${file}.`);
  return clean;
}

async function aseprite(host) {
  const executable = await host.which("aseprite");
  if (!executable) throw new Error("Aseprite isn't on this computer. Get Aseprite 1.3 or later from aseprite.org or Steam (on a Mac, into Applications).");
  const { exitCode, output } = await host.run("aseprite", ["--version"], { timeoutMs: 30_000 });
  if (exitCode !== 0) throw new Error(`Aseprite (${executable}) failed to start (exit ${exitCode}):\n${output.trim().slice(-1000)}`);
  return { executable, version: output.trim().split("\n").at(-1) ?? "" };
}

/** Aseprite's own complaints: it often exits 0 after one. */
const problems = (output) =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /error|can't|cannot|not found|invalid|failed/i.test(line));

/** Aseprite's own diagnostics when running a Lua script (avoids false-failing user print() output like "0 errors"). */
const scriptProblems = (stderr, stdout) => [
  ...problems(stderr),
  ...stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^(?:error loading|can't |cannot |unable to |unknown option|problem loading)/i.test(line)),
];

/** Width and height from a PNG's header. */
function pngSize(bytes) {
  const view = Buffer.from(bytes);
  if (view.length < 24 || view.readUInt32BE(0) !== 0x89504e47) return undefined;
  return { w: view.readUInt32BE(16), h: view.readUInt32BE(20) };
}

const text = (bytes) => new TextDecoder().decode(bytes);

export default [
  {
    name: "status",
    summary: "Say which Aseprite this plugin uses",
    risk: "read",
    async run(_input, host) {
      if (!(await host.which("aseprite"))) return { text: "Aseprite isn't on this computer. Get Aseprite 1.3 or later from aseprite.org or Steam (on a Mac, into Applications).", data: { found: false } };
      const { executable, version } = await aseprite(host);
      return { text: `${version}: ${executable}`, data: { found: true, executable, version } };
    },
  },
  {
    name: "export",
    summary: "Export an .aseprite file as a sprite sheet PNG and JSON with its frames, tags and slices",
    description:
      "Writes <to>/<name>.png and <to>/<name>.json (assets/ and the file's name by default; both are replaced) in Aseprite's JSON hash format, frames keyed by their index (\"0\", \"1\", …) as Phaser's loader expects: each frame's rectangle and duration, tags (animations) and slices. Then checks that every frame fits the sheet and every tag names real frames. Packed by default; --grid lays frames out in rows of equal cells for loaders that cut a sheet by frame size. Phaser: this.load.aseprite(key, png, json), then this.anims.createFromAseprite(key). Keep editing the .aseprite file and export again; don't edit the PNG.",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", minLength: 1, description: "The .aseprite or .ase file, in the project" },
        to: { type: "string", minLength: 1, default: "assets", description: "The folder for the PNG and JSON, in the project" },
        name: { type: "string", pattern: "^[A-Za-z0-9._-]+$", description: "The PNG and JSON's name without extension; the file's by default" },
        grid: { type: "boolean", default: false, description: "Rows of equal cells instead of packed" },
        scale: { type: "integer", minimum: 1, maximum: 16, default: 1, description: "Scale up by a whole number (pixel art stays sharp)" },
        trim: { type: "boolean", default: false, description: "Trim each frame's empty border (packed only; the JSON keeps where each frame sat)" },
      },
    },
    async run(input, host) {
      const file = inProject(input.file, "The file");
      if (!/\.(aseprite|ase)$/i.test(file)) throw new Error(`${file} isn't an .aseprite or .ase file.`);
      await host.read(file).catch(() => {
        throw new Error(`There is no ${file} in this project.`);
      });
      if (input.grid && input.trim) throw new Error("--grid keeps every cell the same size, so it can't be trimmed.");
      const to = inProject(input.to, "--to");
      const name = input.name ?? path.posix.basename(file).replace(/\.(aseprite|ase)$/i, "");
      const sheet = `${to}/${name}.png`;
      const data = `${to}/${name}.json`;
      await aseprite(host);
      // Aseprite doesn't make the folder; it replaces this.
      await host.write(data, "{}");
      // --scale resizes the sprites opened before it, so it comes after the file.
      const args = ["--batch", file, ...(input.scale > 1 ? ["--scale", String(input.scale)] : []), "--sheet", sheet, "--data", data, "--format", "json-hash", "--filename-format", "{frame}", "--sheet-type", input.grid ? "rows" : "packed", "--list-tags", "--list-slices", ...(input.trim ? ["--trim"] : [])];
      host.progress(`Exporting ${file}`);
      const { exitCode, output } = await host.run("aseprite", args, { timeoutMs: 120_000 });
      const said = problems(output);
      if (exitCode !== 0 || said.length) throw new Error(`Aseprite couldn't export ${file} (exit ${exitCode}):\n${said.join("\n") || output.trim().slice(-2000)}`);

      // What a game will load: frames inside the sheet, tags naming frames that exist.
      const json = JSON.parse(text(await host.read(data)));
      const size = pngSize(await host.read(sheet));
      const frames = json.frames && typeof json.frames === "object" ? Object.values(json.frames) : [];
      const tags = Array.isArray(json.meta?.frameTags) ? json.meta.frameTags : [];
      const wrong = [];
      if (!size) wrong.push(`${sheet} isn't a PNG`);
      for (const [index, frame] of frames.entries()) {
        const box = frame.frame ?? {};
        if (size && (box.x < 0 || box.y < 0 || box.x + box.w > size.w || box.y + box.h > size.h)) wrong.push(`frame ${index} (${box.x},${box.y} ${box.w}×${box.h}) is outside the ${size.w}×${size.h} sheet`);
      }
      for (const tag of tags) if (!(tag.from >= 0 && tag.to >= tag.from && tag.to < frames.length)) wrong.push(`tag ${tag.name} names frames ${tag.from}–${tag.to}, but there are ${frames.length}`);
      if (!frames.length) wrong.push("the JSON has no frames");
      if (wrong.length) throw new Error(`The export of ${file} looks wrong:\n${wrong.join("\n")}`);

      const cell = frames[0].sourceSize ?? frames[0].frame;
      const animations = tags.map((tag) => `${tag.name} (${tag.from}–${tag.to}, ${tag.direction})`);
      const slices = Array.isArray(json.meta?.slices) ? json.meta.slices.map((slice) => slice.name) : [];
      return {
        text: [
          `Exported ${file}: ${sheet} (${size.w}×${size.h}, ${frames.length} frame${frames.length === 1 ? "" : "s"} of ${cell.w}×${cell.h}) and ${data}.`,
          animations.length ? `Tags: ${animations.join(", ")}.` : "No tags: the frames play as one animation.",
          ...(slices.length ? [`Slices: ${slices.join(", ")}.`] : []),
        ].join("\n"),
        data: { sheet, data, width: size.w, height: size.h, frames: frames.length, frameWidth: cell.w, frameHeight: cell.h, tags: tags.map(({ name, from, to, direction }) => ({ name, from, to, direction })), slices },
        // Full paths, as host.write lists the JSON, so each is listed once.
        files: [path.join(host.project, sheet), path.join(host.project, data)],
      };
    },
  },
  {
    name: "script",
    summary: "Run a Lua script in Aseprite without its window, to make or edit sprites",
    description:
      "Runs `aseprite --batch [file] --script <script>`: the script uses Aseprite's API (app.activeSprite, Sprite, Layer, Frame, Tag, Image, app.command…; see aseprite.org/api) and should save what it changes (sprite:saveAs). With a file, the script starts with it open as app.activeSprite. --param key=value reaches the script as app.params.key. What the script prints comes back. Export again afterwards.",
    risk: "write",
    scope: "project",
    positional: ["script"],
    input: {
      type: "object",
      required: ["script"],
      properties: {
        script: { type: "string", minLength: 1, description: "The .lua file, in the project" },
        file: { type: "string", minLength: 1, description: "An .aseprite file to open first, in the project" },
        param: { type: "array", maxItems: 50, items: { type: "string", pattern: "^[A-Za-z0-9_]+=.*$" }, description: "key=value for app.params" },
      },
    },
    async run(input, host) {
      const script = inProject(input.script, "The script");
      const file = input.file ? inProject(input.file, "--file") : undefined;
      await aseprite(host);
      const args = ["--batch", ...(file ? [file] : []), ...(input.param ?? []).flatMap((param) => ["--script-param", param]), "--script", script];
      host.progress(`Running ${script}`);
      const { exitCode, output, stdout, stderr } = await host.run("aseprite", args, { timeoutMs: 300_000 });
      const said = scriptProblems(stderr, stdout);
      const shown = output.trim().split("\n").slice(-40).join("\n");
      if (exitCode !== 0 || said.length) throw new Error(`${script} failed in Aseprite (exit ${exitCode}):\n${shown}`);
      return { text: shown ? `Ran ${script}. It printed:\n${shown}` : `Ran ${script}.`, data: { exitCode, output: output.slice(-8000) } };
    },
  },
  {
    name: "open",
    summary: "Open an .aseprite file in Aseprite, for the person",
    risk: "write",
    scope: "project",
    positional: ["file"],
    input: { type: "object", properties: { file: { type: "string", minLength: 1, description: "The file to open; Aseprite alone without one" } } },
    async run(input, host) {
      const file = input.file ? inProject(input.file, "The file") : undefined;
      await host.run("aseprite", file ? [file] : [], { background: true });
      return file ? `Opened ${file} in Aseprite.` : "Opened Aseprite.";
    },
  },
];
