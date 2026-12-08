// A stand-in for Cocos Creator's command line, for the Cocos Creator plugin's tests:
//   --project <p> --build "<k=v;…>"  a .ts file under assets/ containing BUG fails the build (exit 34, the reason in
//                                     the log at logDest); an unknown platform is bad parameters (32); otherwise a small
//                                     web page goes to <buildPath or p/build>/<outputName or platform> (36)
//   --project <p>                     the editor: leaves editor-opened in the project
// The first argument is the Creator's version, as the test installed it; FAKE_COCOS_LOG names a file each call appends
// that version and the other arguments to.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [version, ...args] = process.argv.slice(2);
if (process.env.FAKE_COCOS_LOG) appendFileSync(process.env.FAKE_COCOS_LOG, `${version} ${args.join(" ")}\n`);
const project = args[args.indexOf("--project") + 1]!;
if (!args.includes("--build")) {
  writeFileSync(path.join(project, "editor-opened"), "");
  process.exit(0);
}
const parameters = Object.fromEntries(args[args.indexOf("--build") + 1]!.split(";").map((pair) => pair.split("=", 2) as [string, string]));
const log = (line: string) => parameters.logDest && appendFileSync(parameters.logDest, `${line}\n`);
log("[info] Start build");
if (!["web-mobile", "web-desktop", "wechatgame", "bytedance-mini-game"].includes(parameters.platform!)) {
  console.log(`Invalid platform ${parameters.platform}`);
  process.exit(32);
}
const scripts = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? scripts(path.join(folder, entry.name)) : entry.name.endsWith(".ts") ? [path.join(folder, entry.name)] : []));
const broken = scripts(path.join(project, "assets")).filter((file) => readFileSync(file, "utf8").includes("BUG"));
if (broken.length) {
  for (const file of broken) log(`[error] ${path.relative(project, file).split(path.sep).join("/")}(3,1): error TS1005: ';' expected.`);
  log("[error] Build failed: compile scripts");
  process.exit(34);
}
const folder = path.join(parameters.buildPath ?? path.join(project, "build"), parameters.outputName ?? parameters.platform!);
mkdirSync(folder, { recursive: true });
writeFileSync(path.join(folder, "index.html"), `<!doctype html><title>Cocos game</title><p>${parameters.platform}${parameters.configPath ? ` ${path.basename(parameters.configPath)}` : ""}</p>`);
log("[info] Build success");
process.exit(36);
