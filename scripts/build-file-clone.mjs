// Builds the native module that clones files on macOS and Windows: see src/daemon/file-clone.ts.
// Without it the app copies files instead, so a machine that cannot compile it only warns, unless
// OHMYGAME_REQUIRE_FILE_CLONE is set, as for a release build. Linux clones through Node itself.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const module = path.join(root, "native", "file-clone");
const required = !!process.env.OHMYGAME_REQUIRE_FILE_CLONE;

if (process.platform !== "darwin" && process.platform !== "win32") {
  console.log("File cloning needs no native module on this platform.");
  process.exit(0);
}
const gyp = path.join(root, "node_modules", "node-gyp", "bin", "node-gyp.js");
const result = spawnSync(process.execPath, [gyp, "rebuild"], { cwd: module, stdio: "inherit" });
const built = path.join(module, "build", "Release", "file_clone.node");
if (result.status === 0 && existsSync(built)) {
  console.log(`Built ${path.relative(root, built)}.`);
  process.exit(0);
}
const message = "Could not build the native file clone module; checkpoints will copy files instead of cloning them.";
if (required) {
  console.error(message);
  process.exit(1);
}
console.warn(message);
