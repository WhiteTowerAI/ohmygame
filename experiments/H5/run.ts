// H5: is headless Chromium playtesting enough? Runs `omg play` with the same
// exploratory steps on every game given, and keeps the reports and screenshots.
//
//   node experiments/H5/run.ts <name>=<folder> ...
//
// Output: experiments/H5/raw/<time>/ (not committed).
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const games = process.argv.slice(2).map((arg) => {
  const [name, folder] = arg.split("=");
  return { name: name!, folder: path.resolve(folder!) };
});
if (!games.length) {
  console.error("Usage: run.ts <name>=<folder> ...");
  process.exit(2);
}

const root = path.resolve(import.meta.dirname, "../..");
execFileSync("cargo", ["build", "-q", "--release", "--manifest-path", path.join(root, "crates/omg/Cargo.toml")], { stdio: "inherit" });
const omg = path.join(root, "crates/omg/target/release/omg");
const out = path.join(import.meta.dirname, "raw", new Date().toISOString().replace(/[:.]/g, "-"));
const home = mkdtempSync(path.join(os.tmpdir(), "omg-h5-"));
mkdirSync(out, { recursive: true });
const env = { ...process.env, OMG_HOME: home, OMG_NODE: process.execPath };

// The same blind exploration for every game: what an agent does before it knows the controls.
const steps = ["shot", "click 480 320", "wait 800", "press Enter", "press Space", "wait 800", "shot", "hold ArrowRight 600", "hold ArrowLeft 600", "click 480 400", "wait 1500"];
const results = [];
for (const game of games) {
  const started = Date.now();
  const run = spawnSync(omg, ["play", "--settle", "3000", "--json", ...steps.flatMap((step) => ["--step", step])], { cwd: game.folder, env, encoding: "utf8" });
  const seconds = (Date.now() - started) / 1000;
  let report: Record<string, any> = {};
  try {
    report = JSON.parse(run.stdout);
  } catch {
    report = { ok: false, raw: run.stdout + run.stderr };
  }
  const data = report.result?.data ?? {};
  const shots: string[] = data.screenshots ?? [];
  shots.forEach((file, index) => cpSync(file, path.join(out, `${game.name}-${index + 1}.png`)));
  const row = {
    game: game.name,
    exit: run.status,
    seconds,
    title: data.title,
    screenshots: shots.length,
    errors: data.errors ?? [],
    failedLoads: data.failedRequests ?? [],
    console: data.console ?? [],
    state: data.state,
    error: report.ok === false ? report.error ?? report.raw : undefined,
  };
  results.push(row);
  console.log(`${game.name}: exit ${run.status}, ${seconds.toFixed(1)} s, ${row.errors.length} errors, ${row.failedLoads.length} failed loads, ${row.console.length} console`);
}
writeFileSync(path.join(out, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
spawnSync(omg, ["stop", "--no-start"], { env });
rmSync(home, { recursive: true, force: true });
console.log(`\n${out}`);
