// Fails the run when tests leave things behind or touch this person's own things:
// - folders in the system temp directory: they once left about 30 a run, 1,665 before anyone noticed (M3 retro);
// - new entries in the home folder: a test once made ~/tilde, because Bun's os.homedir() ignores a changed HOME (M5);
// - sign-ins in the login keychain: `security` once wrote there when given a keychain path that wasn't there (M5);
// - npm's cache and logs in ~/.npm: building test games made them (M23; on a fresh machine, CI). npm gets a cache of its
//   own in the temp directory for the run instead, deleted at the end.
// It deletes only that cache: what it finds it says, and leaves the deleting to a person.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ours = () => new Set(readdirSync(os.tmpdir()).filter((name) => name.startsWith("omg-")));
const home = () => new Set(readdirSync(os.homedir()));
/** macOS only: whether the login keychain has an item the engine would make. */
const keychainItem = () => process.platform === "darwin" && spawnSync("security", ["find-generic-password", "-s", "OhMyGame Next"]).status === 0;

export default function setup(): () => void {
  const before = ours();
  const homeBefore = home();
  const itemBefore = keychainItem();
  // Workers start after this and inherit it.
  const npmCache = mkdtempSync(path.join(os.tmpdir(), "omg-npm-cache-"));
  process.env.npm_config_cache = npmCache;
  return () => {
    rmSync(npmCache, { recursive: true, force: true, maxRetries: 20 });
    const problems: string[] = [];
    const left = [...ours()].filter((name) => !before.has(name));
    if (left.length) problems.push(`Tests left ${left.length} folder(s) in ${os.tmpdir()}: ${left.slice(0, 5).join(", ")}. Delete them in afterEach/afterAll.`);
    const added = [...home()].filter((name) => !homeBefore.has(name));
    if (added.length) problems.push(`Something new appeared in ${os.homedir()} during the tests: ${added.join(", ")}. Tests stay in temp folders; check it, and delete it if a test made it.`);
    if (!itemBefore && keychainItem()) problems.push('The login keychain now has an "OhMyGame Next" item: a test signed in outside a temp keychain. Find it in Keychain Access and delete it.');
    if (problems.length) throw new Error(problems.join("\n"));
  };
}
