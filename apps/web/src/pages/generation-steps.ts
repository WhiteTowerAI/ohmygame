import type { ChatItem } from "@omg/protocol";

type Tool = Extract<ChatItem, { kind: "tool" }>;

/** Fold only pure waits whose entire job list belongs to this group. Keep compound shell commands visible. */
export function foldGenerationWaits(steps: Tool[]): Tool[] {
  if (!steps.some((tool) => tool.generation)) return steps;
  const jobs = new Map<string, number>();
  const out: Tool[] = [];
  for (const tool of steps) {
    if (tool.generation) jobs.set(tool.generation.jobId, out.length);
    const step = tool.step;
    const ids = step?.waitForJobs;
    if (!ids?.length || !ids.every((id) => jobs.has(id))) {
      out.push(tool);
      continue;
    }
    for (const id of ids) {
      const index = jobs.get(id)!;
      const source = out[index]!;
      // Only attach wait output for a single-job wait so a batch wait doesn't duplicate mixed output onto every step.
      const detail = [source.detail, step?.target ? `$ ${step.target}` : `job_wait ${ids.join(" ")}`, ids.length === 1 ? tool.detail : undefined].filter(Boolean).join("\n");
      out[index] = { ...source, detail };
    }
  }
  return out;
}
