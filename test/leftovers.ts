// Fails the run when tests leave things behind or touch this person's own things:
// - folders in the system temp directory: they once left about 30 a run, 1,665 before anyone noticed (M3 retro);
// - new entries in the home folder: a test once made ~/tilde, because Bun's os.homedir() ignores a changed HOME (M5);
// - sign-ins in the login keychain: `security` once wrote there when given a keychain path that wasn't there (M5);
// - npm's debug logs in ~/.npm/_logs: building test games wrote one per `npm run build` (M23).
// All read-only: it says what it found and leaves the deleting to a person.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ours = () => new Set(readdirSync(os.tmpdir()).filter((name) => name.startsWith("omg-")));
const home = () => new Set(readdirSync(os.homedir()));
const npmLogs = () => {
  try {
    return new Set(readdirSync(path.join(os.homedir(), ".npm", "_logs")));
  } catch {
    return new Set<string>();
  }
};
/** macOS only: whether the login keychain has an item the engine would make. */
const keychainItem = () => process.platform === "darwin" && spawnSync("security", ["find-generic-password", "-s", "OhMyGame Next"]).status === 0;

export default function setup(): () => void {
  const before = ours();
  const homeBefore = home();
  const itemBefore = keychainItem();
  const logsBefore = npmLogs();
  return () => {
    const problems: string[] = [];
    const left = [...ours()].filter((name) => !before.has(name));
    if (left.length) problems.push(`Tests left ${left.length} folder(s) in ${os.tmpdir()}: ${left.slice(0, 5).join(", ")}. Delete them in afterEach/afterAll.`);
    const added = [...home()].filter((name) => !homeBefore.has(name));
    if (added.length) problems.push(`Something new appeared in ${os.homedir()} during the tests: ${added.join(", ")}. Tests stay in temp folders; check it, and delete it if a test made it.`);
    const logs = [...npmLogs()].filter((name) => !logsBefore.has(name));
    if (logs.length) problems.push(`npm wrote ${logs.length} debug log(s) to ~/.npm/_logs during the tests (${logs[0]}). Run npm with npm_config_logs_max=0, as vitest.config.ts sets.`);
    if (!itemBefore && keychainItem()) problems.push('The login keychain now has an "OhMyGame Next" item: a test signed in outside a temp keychain. Find it in Keychain Access and delete it.');
    if (problems.length) throw new Error(problems.join("\n"));
  };
}
