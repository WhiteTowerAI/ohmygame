import { memo, useState } from "react";
import type { NativeTask } from "../shared/contracts.js";
import { t } from "./i18n.js";
import { ChevronRight, CircleCheck, CircleStop, CircleX, FileText, Spinner, Stop } from "./icons.js";

interface NativeTasksProps {
  tasks: NativeTask[];
  /** A turn is running; one starting puts away what finished before it. */
  running: boolean;
  disabled: boolean;
  onCancel: (id: string) => Promise<void>;
}

const NONE: ReadonlySet<string> = new Set();

type TaskState = NativeTask["status"] | "stopping";

/**
 * The agent's own subagents and background terminals, above the queue. Running
 * work always shows; finished work shows until the next turn starts, since its
 * results are already in the conversation.
 */
export function NativeTasks({ tasks, running: turnRunning, disabled, onCancel }: NativeTasksProps) {
  const [showFinished, setShowFinished] = useState(false);
  const [wasRunning, setWasRunning] = useState(turnRunning);
  const [earlier, setEarlier] = useState(NONE);
  if (turnRunning !== wasRunning) {
    setWasRunning(turnRunning);
    if (turnRunning) {
      setEarlier(new Set(tasks.filter((task) => task.status !== "running").map((task) => task.id)));
      setShowFinished(false);
    }
  }
  const running = tasks.filter((task) => task.status === "running");
  // A subagent that starts again belongs to this turn once more.
  if (running.some((task) => earlier.has(task.id)))
    setEarlier(new Set([...earlier].filter((id) => !running.some((task) => task.id === id))));
  const finished = tasks.filter((task) => task.status !== "running" && !earlier.has(task.id));
  if (running.length === 0 && finished.length === 0) return null;
  return (
    <div className="message-queue native-tasks" aria-label={t("nativeActivity.title")}>
      {running.map((task) => <TaskRow key={task.id} task={task} disabled={disabled} onCancel={onCancel} />)}
      {finished.length ? (
        <button
          type="button"
          className="message-queue-row native-tasks-toggle"
          aria-expanded={showFinished}
          onClick={() => setShowFinished((shown) => !shown)}
        >
          <ChevronRight className="message-queue-marker native-tasks-chevron" size="xs" aria-hidden="true" />
          <span className="message-queue-text">{t("nativeActivity.finishedCount", { count: finished.length })}</span>
        </button>
      ) : null}
      {showFinished
        ? finished.map((task) => <TaskRow key={task.id} task={task} disabled={disabled} onCancel={onCancel} />)
        : null}
    </div>
  );
}

const TaskRow = memo(function TaskRow({ task, disabled, onCancel }: Pick<NativeTasksProps, "disabled" | "onCancel"> & { task: NativeTask }) {
  const [sending, setSending] = useState(false);
  const [outputShown, setOutputShown] = useState(false);
  const running = task.status === "running";
  const state: TaskState = running && (task.stopping || sending) ? "stopping" : task.status;
  const kind = t(`nativeActivity.${task.kind}`);
  const hint = [task.title ? kind : undefined, task.description].filter(Boolean).join("\n") || undefined;

  async function stop() {
    setSending(true);
    try {
      await onCancel(task.id);
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <div className={`message-queue-row native-task is-${state}`}>
        <TaskIcon state={state} />
        <span className="message-queue-text" title={hint}>{task.title ?? kind}</span>
        {state === "running" ? null : <span className="message-queue-time">{t(`nativeActivity.status.${state}`)}</span>}
        <div className="message-queue-actions">
          {task.output ? (
            <button
              type="button"
              aria-expanded={outputShown}
              onClick={() => setOutputShown((shown) => !shown)}
              title={t("nativeActivity.output")}
              aria-label={t("nativeActivity.output")}
            >
              <FileText size="xs" />
            </button>
          ) : null}
          {running && task.canCancel ? (
            <button
              type="button"
              disabled={disabled || state === "stopping"}
              onClick={() => void stop()}
              title={t("nativeActivity.stop")}
              aria-label={t("nativeActivity.stop")}
            >
              <CircleStop size="xs" />
            </button>
          ) : null}
        </div>
      </div>
      {outputShown && task.output ? <pre className="native-task-output">{task.output}</pre> : null}
    </>
  );
});

function TaskIcon({ state }: { state: TaskState }) {
  const props = { className: "message-queue-marker", size: "xs", "aria-hidden": true } as const;
  switch (state) {
    case "running":
    case "stopping":
      return <Spinner {...props} />;
    case "completed":
      return <CircleCheck {...props} />;
    case "cancelled":
      return <Stop {...props} />;
    default:
      return <CircleX {...props} />;
  }
}
