// Fails the run when tests leave folders in the system temp directory: they
// once left about 30 a run, 1,665 before anyone noticed (M3 retro).
import { readdirSync } from "node:fs";
import os from "node:os";

const ours = () => new Set(readdirSync(os.tmpdir()).filter((name) => name.startsWith("omg-")));

export default function setup(): () => void {
  const before = ours();
  return () => {
    const left = [...ours()].filter((name) => !before.has(name));
    if (left.length) throw new Error(`Tests left ${left.length} folder(s) in ${os.tmpdir()}: ${left.slice(0, 5).join(", ")}. Delete them in afterEach/afterAll.`);
  };
}
