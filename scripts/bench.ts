// Is the real `omg` fast with the engine running, and quick to start it?
// Builds the release binary, runs it in a temp home and fails if a target is missed.
// RUNS=40 by default; the cold start runs RUNS / 4 times.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const runs = Number(process.env.RUNS ?? 40);
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const binary = path.join(root, `crates/omg/target/release/omg${process.platform === "win32" ? ".exe" : ""}`);
const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omg-h3-")));
const env = { ...process.env, OMG_HOME: home, OMG_TEST_ENTRIES: "1", OMG_NODE: process.execPath, NO_COLOR: "1" };

function time(args: string[]): number {
  const start = process.hrtime.bigint();
  const result = spawnSync(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (result.status !== 0) throw new Error(`omg ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  return ms;
}

function measure(name: string, count: number, args: string[], before?: () => void) {
  const samples: number[] = [];
  for (let index = 0; index < count; index++) {
    before?.();
    samples.push(time(args));
  }
  samples.sort((a, b) => a - b);
  const pick = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!;
  return { name, p50: pick(0.5), p95: pick(0.95), min: samples[0]! };
}

const stop = () => spawnSync(binary, ["stop", "--no-start"], { env, stdio: "ignore" });

// Cold first: each run starts the engine from nothing (stop, then a read command).
const cold = measure("omg status, engine stopped (autostart)", Math.max(3, Math.round(runs / 4)), ["status"], stop);
for (let index = 0; index < 5; index++) time(["status"]); // warm up
const rows = [
  measure("omg --version (no engine)", runs, ["--version"]),
  measure("omg --help (cached catalog)", runs, ["--help"]),
  measure("omg plugin --help (cached group)", runs, ["plugin", "--help"]),
  measure("omg status (engine running)", runs, ["status"]),
  measure("omg plugin list --all", runs, ["plugin", "list", "--all"]),
  measure("omg test echo hi --times 3", runs, ["test", "echo", "hi", "--times", "3"]),
  measure("omg jobs --json", runs, ["jobs", "--json"]),
  cold,
];
stop();
rmSync(home, { recursive: true, force: true });

// The targets are for a person's computer; CI's shared runners are several times slower to start a process, so CI
// scales them (BENCH_SLACK) and catches only a large regression.
const slack = Number(process.env.BENCH_SLACK ?? 1);
const targets: Record<string, number> = { [cold.name]: 1500 * slack };
const readTarget = 100 * slack;
const format = (ms: number) => ms.toFixed(1);
console.log(`omg ${(statSync(binary).size / 1024).toFixed(0)} KB · ${os.platform()} ${os.arch()} · node ${process.versions.node} · runs ${runs}\n`);
console.log("| Command | p50 ms | p95 ms | min ms | Target p50 |");
console.log("| --- | ---: | ---: | ---: | ---: |");
let missed = 0;
for (const row of rows) {
  const target = targets[row.name] ?? readTarget;
  if (row.p50 > target) missed++;
  console.log(`| ${row.name} | ${format(row.p50)} | ${format(row.p95)} | ${format(row.min)} | < ${target}${row.p50 > target ? " ✗" : ""} |`);
}
if (missed) {
  console.error(`\nbench: ${missed} target${missed === 1 ? "" : "s"} missed`);
  process.exit(1);
}
