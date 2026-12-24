// Fails when compatibility code is due to go, or marked so it can't say when (docs/compatibility.md).
// A marker is a comment starting `compat:` in one of these forms:
//   compat: since 1.2.0, remove from 1.4 and 2027-03-01. <why>      due once the date has passed
//   compat: until the first release. <why>                            due once a release is out
//   compat: since the first release, remove from <…>. <why>          its numbers are due once a release is out
// A release is out once crates/omg/Cargo.toml's version isn't a `-next` one.
//   node scripts/check-compat.ts
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const version = /^version = "([^"]+)"/m.exec(readFileSync(path.join(root, "crates/omg/Cargo.toml"), "utf8"))![1]!;
const released = !version.endsWith("-next");
const today = new Date().toISOString().slice(0, 10);

const DATED = /^since [\w.-]+, remove from [\w.-]+ and (\d{4}-\d{2}-\d{2})\./;
const UNTIL_RELEASE = /^until the first release\./;
const FROM_RELEASE = /^since the first release, remove from /;

const grep = spawnSync("git", ["grep", "-n", "-I", "-E", "(//|#|\\*) compat:", "--", ":!docs", ":!scripts/check-compat.ts", ":!*.md"], { cwd: root, encoding: "utf8" });
// Exit 1 means no matches (clean repository); anything else is an actual git error.
if (grep.status !== 0 && grep.status !== 1) {
  console.error(grep.stderr || grep.error?.message || `git grep failed with status ${grep.status}`);
  process.exit(1);
}
const found = (grep.stdout ?? "").trim();
const problems: string[] = [];
// A checkout with CRLF line ends (Git for Windows' default) gives its lines with \r.
for (const line of found ? found.split(/\r?\n/) : []) {
  const [, where, marker] = /^([^:]+:\d+):.*?compat: (.*)$/.exec(line)!;
  const dated = DATED.exec(marker!);
  if (dated) {
    if (dated[1]! < today) problems.push(`${where}: due since ${dated[1]}; remove it (or say why it stays and move the date)`);
  } else if (UNTIL_RELEASE.test(marker!) || FROM_RELEASE.test(marker!)) {
    if (released) problems.push(`${where}: ${version} is out; ${UNTIL_RELEASE.test(marker!) ? "remove it" : "put the release and the date in"}`);
  } else problems.push(`${where}: say when it goes: "compat: since <version>, remove from <version> and <YYYY-MM-DD>." or "compat: until the first release."`);
}
if (problems.length) {
  console.error(`Compatibility code to look at (docs/compatibility.md):\n${problems.join("\n")}`);
  process.exit(1);
}
