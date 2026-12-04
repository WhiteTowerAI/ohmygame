// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../src/renderer/message-queue.js";
import { NativeTasks } from "../src/renderer/native-tasks.js";
import type { NativeTask } from "../src/shared/contracts.js";

describe("MessageQueue", () => {
  it("offers edit, steer, and remove actions for queued messages", () => {
    const html = renderToStaticMarkup(
      createElement(MessageQueue, {
        items: [{
          turnId: "turn-1",
          prompt: "Add a pause menu",
          mentions: [],
          references: [],
          images: [],
          attachments: [],
        }],
        disabled: false,
        onEdit: () => undefined,
        onSteer: () => undefined,
        onRemove: () => undefined,
      }),
    );

    expect(html).toContain("Add a pause menu");
    expect(html).toContain('aria-label="Edit queued message"');
    expect(html).toContain("Steer");
    expect(html).toContain('aria-label="Remove queued message"');
  });
});

describe("NativeTasks", () => {
  it("shows running tasks with a stop and folds finished ones away", () => {
    const html = renderToStaticMarkup(
      createElement(NativeTasks, {
        tasks: [
          { id: "a", kind: "subagent", title: "Explore assets", status: "running", output: "reading", canCancel: true, stopping: false },
          { id: "b", kind: "terminal", title: "npm test", status: "completed", output: "ok", canCancel: false, stopping: false },
        ],
        disabled: false,
        onCancel: async () => undefined,
      }),
    );

    expect(html).toContain("Explore assets");
    expect(html).toContain('aria-label="Stop task"');
    expect(html).toContain("1 finished");
    expect(html).not.toContain("npm test");
    expect(html).not.toContain("<pre");
  });

  it("keeps finished results available when new tasks run and finish", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const task = (id: string, status: NativeTask["status"]): NativeTask =>
      ({ id, kind: "terminal", title: id, status, output: `Output for ${id}`, canCancel: false, stopping: false });
    const render = (tasks: NativeTask[]) =>
      act(async () => root.render(createElement(NativeTasks, { tasks, disabled: false, onCancel: async () => undefined })));

    await render([task("old", "completed")]);
    await render([task("old", "completed"), task("new", "running")]);
    expect(container.textContent).toContain("1 finished");
    await render([task("old", "completed"), task("new", "failed")]);
    expect(container.textContent).toContain("2 finished");
    await act(async () => container.querySelector<HTMLButtonElement>(".native-tasks-toggle")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".native-task.is-completed button")!.click());
    expect(container.querySelector("pre")?.textContent).toBe("Output for old");

    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
