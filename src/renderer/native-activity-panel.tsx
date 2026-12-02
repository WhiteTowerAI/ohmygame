import { useState } from "react";
import type { NativeTask } from "../shared/contracts.js";
import { t } from "./i18n.js";
import { Button } from "./ui/index.js";

interface NativeActivityPanelProps {
  tasks: NativeTask[];
  disabled: boolean;
  onCancel: (id: string) => Promise<void>;
}

function TaskRow({
  task,
  disabled,
  onCancel,
}: Omit<NativeActivityPanelProps, "tasks"> & { task: NativeTask }) {
  const [sending, setSending] = useState(false);
  const kind = t(`nativeActivity.${task.kind}`);
  const status = t(
    `nativeActivity.status.${task.stopping || sending ? "stopping" : task.status}`,
  );
  const title = task.title ?? kind;
  async function stop() {
    setSending(true);
    try {
      await onCancel(task.id);
    } finally {
      setSending(false);
    }
  }
  return (
    <li>
      <div className="native-task-row">
        <div className="native-task-copy">
          <strong title={title}>{title}</strong>
          <small>{task.title ? `${kind} · ${status}` : status}</small>
        </div>
        {task.canCancel ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled || sending}
            onClick={() => void stop()}
          >
            {t("nativeActivity.stop")}
          </Button>
        ) : null}
      </div>
      {task.description ? <p>{task.description}</p> : null}
      {task.output ? (
        <details>
          <summary>{t("nativeActivity.output")}</summary>
          <pre className="approval-card-detail">{task.output}</pre>
        </details>
      ) : null}
    </li>
  );
}

export function NativeActivityPanel({
  tasks,
  ...controls
}: NativeActivityPanelProps) {
  const count = tasks.filter((task) => task.status === "running").length;
  return (
    <details className="native-activity-panel">
      <summary>
        <strong>{t("nativeActivity.title")}</strong>
        {count > 0 ? (
          <small>{t("nativeActivity.runningCount", { count })}</small>
        ) : null}
      </summary>
      <ul>
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} {...controls} />
        ))}
      </ul>
    </details>
  );
}
