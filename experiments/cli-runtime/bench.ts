// Runs every client variant through version / help / status and reports
// wall-clock p50, p95 and min over N runs, after warmups.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const here = import.meta.dirname;
const runs = Number(process.env.RUNS ?? 40);
const home = mkdtempSync(path.join(os.tmpdir(), "omg-bench-"));
const cacheDir = path.join(home, "node-compile-cache");
mkdirSync(cacheDir);

const engine = spawn(process.execPath, [path.join(here, "engine.ts"), home], { stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>((resolve) => engine.stdout.once("data", () => resolve()));

const out = (name: string) => path.join(here, "out", name);
const variants: { name: string; command: string[]; env?: Record<string, string>; size?: string }[] = [
  { name: "node + TS source (fetch)", command: [process.execPath, path.join(here, "ts/cli.ts")] },
  { name: "node + bundled JS (fetch)", command: [process.execPath, out("cli.mjs")] },
  { name: "node + bundled JS (node:http)", command: [process.execPath, out("cli-http.mjs")] },
  { name: "node + bundled + compile cache", command: [process.execPath, out("cli-http.mjs")], env: { NODE_COMPILE_CACHE: cacheDir } },
  { name: "bun + TS source", command: ["bun", path.join(here, "ts/cli-http.ts")] },
  { name: "bun --compile binary", command: [out("omg-bun")], size: out("omg-bun") },
  { name: "Go binary", command: [out("omg-go")], size: out("omg-go") },
  { name: "Rust binary", command: [out("omg-rust")], size: out("omg-rust") },
];

function time(command: string[], op: string, env: Record<string, string>): number {
  const start = process.hrtime.bigint();
  const result = spawnSync(command[0]!, [...command.slice(1), op], { env: { ...process.env, OMG_HOME: home, ...env }, encoding: "utf8" });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.status !== 0 || !result.stdout) throw new Error(`${command.join(" ")} ${op} failed: ${result.stderr}`);
  return ms;
}

const stats = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  return { p50: at(0.5), p95: at(0.95), min: sorted[0]! };
};

const rows: string[] = [];
for (const variant of variants) {
  const cells: string[] = [];
  for (const op of ["version", "help", "status"]) {
    for (let i = 0; i < 5; i++) time(variant.command, op, variant.env ?? {});
    const values = Array.from({ length: runs }, () => time(variant.command, op, variant.env ?? {}));
    const { p50, p95 } = stats(values);
    cells.push(`${p50.toFixed(1)} / ${p95.toFixed(1)}`);
  }
  const size = variant.size ? `${(statSync(variant.size).size / 1e6).toFixed(1)} MB` : "needs Node";
  rows.push(`| ${variant.name} | ${cells.join(" | ")} | ${size} |`);
  console.error(`done: ${variant.name}`);
}
engine.kill();

const table = [
  `Runs per cell: ${runs} after 5 warmups. Times are p50 / p95 in ms, wall clock including process spawn.`,
  `Machine: ${os.cpus()[0]?.model}, ${os.platform()} ${os.release()}, node ${process.version}, bun ${spawnSync("bun", ["--version"], { encoding: "utf8" }).stdout.trim()}.`,
  "",
  "| Variant | version | help (80 entries) | status (HTTP) | Size |",
  "| --- | --- | --- | --- | --- |",
  ...rows,
].join("\n");
writeFileSync(path.join(here, "results.md"), `${table}\n`);
console.log(table);
