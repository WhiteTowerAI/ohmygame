// Scores the saved runs again with probes.ts (RESULT.md says why): node experiments/M39-text/rescore.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { score } from "./probes.ts";

const raw = path.join(import.meta.dirname, "raw");
for (const run of readdirSync(raw).filter((name) => /^[ABC]\d+$/.test(name) && existsSync(path.join(raw, name, "result.json"))).sort()) {
  const file = path.join(raw, run, "result.json");
  const result = JSON.parse(readFileSync(file, "utf8"));
  const calls = result.engineCalls as Record<string, number>;
  const probes = score({
    ...result.probes,
    generations: Object.entries(calls).filter(([key]) => /^(gen_|codex_image)[^:]*:succeeded$/.test(key)).reduce((sum, [, count]) => sum + count, 0),
    media: result.game.media,
    files: result.game.files,
    referenced: result.game.referenced,
    missing: result.game.missing,
    usedGenerated: result.probes.generatedUsed ? 3 : 0,
    steps: result.steps,
    playJobs: Object.keys(calls).some((key) => key.startsWith("play:")),
  });
  result.probes = probes;
  result.probeScore = Object.values(probes).filter(Boolean).length;
  writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`${run}: ${result.probeScore}/8 ${Object.entries(probes).filter(([, ok]) => !ok).map(([name]) => name).join(" ")}`);
}
