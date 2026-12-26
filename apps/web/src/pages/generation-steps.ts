import type { ChatItem } from "@omg/protocol";

type Tool = Extract<ChatItem, { kind: "tool" }>;

/**
 * Folds standalone `job_wait` (or raw `chat_delegate` receipt) tool items whose entire `waitForJobs` list belongs
 * to delegated worker helper items in the same turn. Runs before `group()` splits helpers from regular tools.
 * Preserves unmatched, compound, and mixed generation+delegate waits untouched.
 */
export function foldDelegateWaits(items: ChatItem[]): ChatItem[] {
  const isTurnBoundary = (item: ChatItem) => (item.kind === "user" && !item.steered) || item.kind === "rewound" || item.kind === "switched";
  const out: ChatItem[] = [];
  let start = 0;
  while (start < items.length) {
    let end = start + 1;
    while (end < items.length && !isTurnBoundary(items[end]!)) end += 1;
    const slice = items.slice(start, end);
    const delegateJobs = new Set<string>();
    for (const item of slice) {
      if (item.kind === "tool" && item.step?.action === "helper" && item.step.helper?.delegate?.jobId) {
        delegateJobs.add(item.step.helper.delegate.jobId);
      }
    }
    if (delegateJobs.size === 0) {
      out.push(...slice);
    } else {
      for (const item of slice) {
        if (item.kind === "tool" && item.step?.action !== "helper" && !item.generation && item.status !== "failed") {
          const ids = item.step?.waitForJobs;
          if (ids?.length && ids.every((id) => delegateJobs.has(id))) continue;
        }
        out.push(item);
      }
    }
    start = end;
  }
  return out;
}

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
