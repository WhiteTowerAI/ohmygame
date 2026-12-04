import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { NativeActivity, NativeTask } from "../../shared/contracts.js";
import { record } from "./driver-context.js";

export const NATIVE_TASK_RESULT_ENTRY = "ohmygame-native-task-result";
export const MAX_FINISHED_TASKS = 20;

export type NativeTaskResult = Pick<NativeTask, "kind" | "title" | "description" | "output"> & {
  status: Exclude<NativeTask["status"], "running">;
};

export function readNativeTaskHistory(entries: readonly SessionEntry[]): NativeTask[] {
  const tasks: NativeTask[] = [];
  for (let index = entries.length - 1; index >= 0 && tasks.length < MAX_FINISHED_TASKS; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== NATIVE_TASK_RESULT_ENTRY) continue;
    const data = record(entry.data);
    if (data?.version !== 1) continue;
    const { kind, title, description, status, output } = data;
    if ((kind !== "subagent" && kind !== "terminal") || typeof output !== "string" ||
      (status !== "completed" && status !== "failed" && status !== "cancelled" && status !== "interrupted")) continue;
    tasks.push({
      id: entry.id, kind, status, output, canCancel: false, stopping: false,
      ...(typeof title === "string" ? { title } : {}),
      ...(typeof description === "string" ? { description } : {}),
    });
  }
  return tasks;
}

/** Live tasks keep their controls. Each finished run has its own record, even for a reused subagent. */
export function activityWithTaskHistory(activity: NativeActivity | undefined, history: readonly NativeTask[]): NativeActivity | undefined {
  if (history.length === 0) return activity;
  return {
    tasks: [...(activity?.tasks.filter(({ status }) => status === "running") ?? []), ...history],
    approvals: activity?.approvals ?? [],
  };
}
