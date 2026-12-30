// A stand-in for the Godot 4 command line, for the Godot plugin's tests (output as Godot 4.6.1 prints it):
//   --version            prints a version
//   --import             imports (nothing)
//   --export-release Web <path>  writes a small web build there; FAKE_GODOT_NO_TEMPLATES makes it fail as Godot
//                        does without web templates
//   --quit-after N       runs: "Game started", the game's arguments, how many OMG_ variables it got; a main.gd
//                        containing BUG fails with a script error
//   --editor             leaves editor-opened in the project
// FAKE_GODOT_LOG names a file each call appends its arguments to; FAKE_GODOT_VERSION replaces the version.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_GODOT_LOG) appendFileSync(process.env.FAKE_GODOT_LOG, `${args.join(" ")}\n`);
const after = (flag: string) => args[args.indexOf(flag) + 1]!;

if (args.includes("--version")) {
  console.log(process.env.FAKE_GODOT_VERSION ?? "4.6.1.stable.official.fake");
} else if (args.includes("--import")) {
  if (process.env.FAKE_GODOT_IMPORT_FAILURE) {
    console.error("ERROR: Could not import player.png");
    process.exit(1);
  }
  console.log("Godot Engine v4.6.1.stable.official.fake - https://godotengine.org");
} else if (args.includes("--export-release")) {
  if (process.env.FAKE_GODOT_NO_TEMPLATES === "empty-config") {
    console.error(`ERROR: Cannot export project with preset "Web" due to configuration errors:\nERROR: Project export for preset "Web" failed.`);
    process.exit(1);
  }
  if (process.env.FAKE_GODOT_NO_TEMPLATES) {
    console.error(`ERROR: Cannot export project with preset "Web" due to configuration errors:\nNo export template found at the expected path:\n/somewhere/export_templates/4.6.1.stable/web_nothreads_release.zip`);
    process.exit(1);
  }
  const target = args[args.indexOf("--export-release") + 2]!;
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `<!doctype html><title>Godot game</title><canvas width="320" height="200"></canvas><script>window.__OHMYGAME_PLAYTEST__ = { home: ${JSON.stringify(process.env.HOME?.endsWith("godot-home") ? "plugin" : "own")} };</script>\n`);
} else if (args.includes("--quit-after")) {
  const script = existsSync("main.gd") ? readFileSync("main.gd", "utf8") : "";
  if (script.includes("get_tree().quit(7)")) process.exit(7);
  if (script.includes("BUG")) {
    console.log("Godot Engine v4.6.1.stable.official.fake - https://godotengine.org");
    console.error("SCRIPT ERROR: Parse Error: Unexpected identifier \"BUG\" in class body.\n   at: GDScript::reload (res://main.gd:3)");
    process.exit(1);
  }
  console.log("Game started");
  if (args.includes("--")) console.log(`args: ${args.slice(args.indexOf("--") + 1).join(" ")}`);
  console.log(`frames: ${after("--quit-after")}, OMG_ variables: ${Object.keys(process.env).filter((name) => name.startsWith("OMG_")).length}`);
} else if (args.includes("--editor")) {
  writeFileSync("editor-opened", "");
}
