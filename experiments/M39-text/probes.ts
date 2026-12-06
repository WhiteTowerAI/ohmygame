// The automatic probes (RESULT.md), from what a run saw. Shared by run.ts and rescore.ts, so every run is scored the
// same way. Generations and playtests count from the game's media folder and the chat's steps as well as the engine's
// jobs: the jobs list holds the last 200 calls, and polling the chat fills it during a long run.
export interface Facts {
  indexHtml: boolean;
  noPageErrors: boolean;
  noFailedLoads: boolean;
  reactsToKeys: boolean;
  /** Finished generations among the jobs listed. */
  generations: number;
  /** Pictures in .ohmygame/media (what OhMyGame generated). */
  media: string[];
  /** The game's files, outside .ohmygame and node_modules. */
  files: string[];
  referenced: string[];
  missing: string[];
  /** Generated pictures whose names the game's code has. */
  usedGenerated: number;
  steps: string[];
  playJobs: boolean;
}

const IMAGE = /\.(png|jpe?g|webp)$/i;

export function score(facts: Facts): Record<string, boolean> {
  const images = facts.files.filter((file) => IMAGE.test(file));
  return {
    indexHtml: facts.indexHtml,
    noPageErrors: facts.noPageErrors,
    noFailedLoads: facts.noFailedLoads,
    generatedThree: facts.generations >= 3 || facts.media.length >= 3,
    imagesThere: facts.missing.length === 0 && (facts.referenced.length >= 3 || images.length >= 3),
    // Copied into the game's own folder counts as used.
    generatedUsed: facts.usedGenerated >= 3 || (facts.media.length >= 3 && images.length >= 3),
    agentPlaytested: facts.playJobs || facts.steps.some((step) => /OhMyGame: play\b/.test(step)),
    reactsToKeys: facts.reactsToKeys,
  };
}
