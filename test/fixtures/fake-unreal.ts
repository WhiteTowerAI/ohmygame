// A stand-in for Unreal Engine's Editor and build script, for the Unreal plugin's tests (lines as UE 5 prints them).
// The first argument says which: "editor" or "build".
//   editor <uproject> -run=CompileAllBlueprints   a Content/*.txt containing BUG is a Blueprint that doesn't compile;
//                                                 with FAKE_UNREAL_UNBUILT, C++ modules that aren't built
//   editor <uproject>                             the Editor: leaves editor-opened next to the .uproject
//   build <Target> <Platform> <Config> -Project=… a Source/**/*.cpp containing BUG doesn't compile (exit 6)
// FAKE_UNREAL_LOG names a file each call appends its arguments to.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [mode, ...args] = process.argv.slice(2);
if (process.env.FAKE_UNREAL_LOG) appendFileSync(process.env.FAKE_UNREAL_LOG, `${mode} ${args.join(" ")}\n`);
const files = (folder: string, extension: string): string[] =>
  !existsSync(folder) ? [] : readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(folder, entry.name), extension) : entry.name.endsWith(extension) ? [path.join(folder, entry.name)] : []));

if (mode === "build") {
  const project = path.dirname(args.find((arg) => arg.startsWith("-Project="))!.slice("-Project=".length));
  console.log(`Using bundled DotNet SDK version: 8.0.300\nRunning UnrealBuildTool: dotnet "../../Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll" ${args.join(" ")}`);
  const broken = files(path.join(project, "Source"), ".cpp").filter((file) => readFileSync(file, "utf8").includes("BUG"));
  if (broken.length) {
    for (const file of broken) console.log(`${file}(12,5): error: use of undeclared identifier 'BUG'`);
    console.log("Result: Failed (OtherCompilationError)");
    process.exit(6);
  }
  console.log("Result: Succeeded");
  process.exit(0);
}

const project = path.dirname(args[0]!);
if (!args.some((arg) => arg.startsWith("-run="))) {
  writeFileSync(path.join(project, "editor-opened"), "");
  process.exit(0);
}
console.log("LogInit: Display: Running engine for game: Tanks");
if (process.env.FAKE_UNREAL_UNBUILT) {
  console.log("LogInit: Warning: Incompatible or missing module: Tanks\nLogCore: Error: The following modules are missing or built with a different engine version:\n\n  Tanks\n\nEngine modules cannot be compiled at runtime. Please build through your IDE.");
  process.exit(1);
}
const broken = files(path.join(project, "Content"), ".txt").filter((file) => readFileSync(file, "utf8").includes("BUG"));
for (const file of broken) console.log(`[2026.12.05-10.00.00:000][  0]LogBlueprint: Error: [Compiler] In use pin  Target  no longer exists on node  Jump . Please refresh node or break links to remove pin. from Source: /Game/${path.basename(file, ".txt")}.${path.basename(file, ".txt")}`);
console.log(`LogCompileAllBlueprintsCommandlet: Display: ===================================================================================\nCompiling Completed with ${broken.length} errors and 0 warnings and 0 blueprints that failed to load.`);
process.exit(broken.length ? 1 : 0);
