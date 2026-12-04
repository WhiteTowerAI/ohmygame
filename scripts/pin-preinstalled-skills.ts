// Pins the preinstalled Skills to what the Skills market lists now:
//
//   bun run pin:preinstalled-skills [collection ...]
//
// Without collections it re-pins the ones `config/preinstalled-skills.json`
// already has. Each Skill's signed release is copied from the market's index,
// and checked with the app's key. See docs/skills.md.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isPreinstalledSkillsLock, type PreinstalledSkillsLock } from "../src/daemon/preinstalled-skills.js";
import { SKILL_INDEX_URL, SKILL_RELEASE_KEYS, verifySkillRelease, type SkillRelease } from "../src/daemon/skill-market.js";

interface MarketIndex {
  collections: { id: string; skills: string[] }[];
  skills: { name: string; collection?: string; release: SkillRelease }[];
}

const lockPath = path.resolve(import.meta.dirname, "..", "config", "preinstalled-skills.json");
const current = await readFile(lockPath, "utf8").then((text) => JSON.parse(text) as unknown, () => undefined);
if (current !== undefined && !isPreinstalledSkillsLock(current)) throw new Error("config/preinstalled-skills.json is invalid");
const collections = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [...new Set((current as PreinstalledSkillsLock | undefined)?.skills.map((entry) => entry.collection) ?? [])];
if (!collections.length) throw new Error("Name the collections to pin");

const url = process.env.OHMYGAME_SKILL_INDEX_URL || SKILL_INDEX_URL;
const pointer = await fetchJson(url) as { latest: string };
const index = await fetchJson(new URL(pointer.latest, url).href) as MarketIndex;
const lock: PreinstalledSkillsLock = { version: 1, skills: [] };
for (const id of collections) {
  const collection = index.collections.find((item) => item.id === id);
  if (!collection) throw new Error(`The market has no collection named ${id}`);
  for (const name of collection.skills) {
    const skill = index.skills.find((item) => item.name === name);
    if (!skill) throw new Error(`The market lists ${name} in ${id} but not the Skill`);
    if (!verifySkillRelease(skill.release, SKILL_RELEASE_KEYS)) throw new Error(`${name}'s release isn't signed with the app's key`);
    lock.skills.push({ collection: id, release: skill.release });
  }
}
if (!isPreinstalledSkillsLock(lock)) throw new Error("The pinned Skills don't make a valid lock file");
await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
console.log(`Pinned ${lock.skills.length} Skills from ${collections.join(", ")}`);

async function fetchJson(address: string): Promise<unknown> {
  const response = await fetch(address, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${address}: HTTP ${response.status}`);
  return response.json();
}
