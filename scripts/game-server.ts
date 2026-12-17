// `node scripts/game-server.ts [--ref HEAD]`: copies the game service in sdk/ into
// packages/game-server/. Shared games play in rooms on games.ohmygame.ai, which
// runs this code, so the rooms run on this computer are the same code, not a rewrite. Reads the commit with
// `git show`, so files being edited don't slip in.
//
//   packages/game-server/src/server/  sdk/server/src, without what only the hosted service or the
//                                     standalone command line uses (Postgres, cli.ts, dev.ts)
//   packages/game-server/src/games/   the built-in rules (sdk/games/src), without the hosted entry
//
// Imports are rewritten to the copied files (`./x.js` → `./x.ts`, `@ohmygame/server` → the copy), and constructor
// parameter properties become fields, which Node's type stripping needs; nothing else changes. Don't edit the
// copies: change sdk/ and copy again. Our own code is packages/game-server/src/index.ts.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const flag = (name: string, fallback: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? fallback : process.argv[at + 1]!;
};
const repo = path.join(import.meta.dirname, "..");
const ref = flag("--ref", "HEAD");
const target = path.join(import.meta.dirname, "../packages/game-server/src");

const SERVER = ["adapters", "auth", "client-address", "define-game", "deployment-registration", "game", "game-data", "game-data-routes", "local-accounts", "service", "store", "turn-room"];
const GAMES = ["arena", "direction", "gomoku", "gomoku-board", "match-board", "roam", "stones", "index"];

const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
const commit = git("rev-parse", "--short", ref).trim();

/** The copy, with imports that point at the copied files. */
function rewrite(source: string, folder: "server" | "games"): string {
  let text = withoutParameterProperties(source).replace(/(from\s+["'])(\.\.?\/[^"']+)\.js(["'])/g, "$1$2.ts$3");
  if (folder === "games") text = text.replace(/(from\s+["'])@ohmygame\/server\/adapters(["'])/g, "$1../server/adapters.ts$2").replace(/(from\s+["'])@ohmygame\/server(["'])/g, "$1../server/exports.ts$2");
  return text;
}

/** Splits at the commas outside brackets. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if ("<([{".includes(char)) depth++;
    if (">)]}".includes(char)) depth--;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += char;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/**
 * Constructor parameter properties (`constructor(private readonly x: T)`) as a field and an assignment: Node runs
 * the engine's TypeScript by stripping types, which can't do them.
 */
function withoutParameterProperties(source: string): string {
  return source.replace(/^(\s*)constructor\(([\s\S]*?)\)\s*\{\n((?:\s*super\([\s\S]*?\);\n)?)/gm, (whole, indent: string, list: string, superCall: string) => {
    const params = splitTop(list).map((param) => /^\s*((?:(?:private|public|protected|readonly)\s+)+)(\w+)(\??:[\s\S]*)$/.exec(param));
    if (!params.some(Boolean)) return whole;
    const fields = params.flatMap((match) => (match ? [`${indent}${match[1]!.trim()} ${match[2]}${match[3]!.trim()};`] : []));
    const plain = splitTop(list).map((param, index) => (params[index] ? param.replace(params[index]![1]!, "") : param));
    const assignments = params.flatMap((match) => (match ? [`${indent}  this.${match[2]} = ${match[2]};`] : []));
    return `${fields.join("\n")}\n${indent}constructor(${plain.join(",")}) {\n${superCall}${assignments.join("\n")}\n`;
  });
}

const header = (file: string) => `// Copied from ${file} at ${commit} by scripts/game-server.ts; don't edit, copy again.\n`;

// Read everything from the selected ref before replacing the copies.
const files = new Map<string, string>();
for (const [folder, from, names] of [["server", "sdk/server/src", SERVER], ["games", "sdk/games/src", GAMES]] as const) {
  for (const name of names) {
    const file = `${from}/${name}.ts`;
    files.set(path.join(target, folder, `${name}.ts`), header(file) + rewrite(git("show", `${ref}:${file}`), folder));
  }
}
// What the built-in rules import from "@ohmygame/server": the copied files' part of its index, without dev.ts's.
const indexPath = "sdk/server/src/index.ts";
const index = git("show", `${ref}:${indexPath}`)
  .split(/\n(?=export )/)
  .filter((statement) => !statement.includes('"./dev.js"'))
  .join("\n");
files.set(path.join(target, "server", "exports.ts"), header(`${indexPath} (without dev.ts)`) + rewrite(index, "server"));
for (const folder of ["server", "games"]) {
  rmSync(path.join(target, folder), { recursive: true, force: true });
  mkdirSync(path.join(target, folder), { recursive: true });
}
for (const [file, source] of files) writeFileSync(file, source);
writeFileSync(path.join(target, "..", "SOURCE"), `OhMyGame ${commit} (${ref})\n`);
console.log(`Copied OhMyGame's game service at ${commit} into ${path.relative(process.cwd(), target)}`);
