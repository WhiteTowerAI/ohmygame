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
        running: false,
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

  it("puts finished tasks away when the next turn starts", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const task = (id: string, status: NativeTask["status"]): NativeTask =>
      ({ id, kind: "terminal", title: id, status, output: "", canCancel: false, stopping: false });
    const render = (running: boolean, tasks: NativeTask[]) =>
      act(async () => root.render(createElement(NativeTasks, { tasks, running, disabled: false, onCancel: async () => undefined })));

    await render(false, [task("old", "completed")]);
    expect(container.textContent).toContain("1 finished");
    await render(true, [task("old", "completed"), task("new", "running")]);
    expect(container.textContent).not.toContain("finished");
    await render(true, [task("old", "completed"), task("new", "failed")]);
    expect(container.textContent).toContain("1 finished");
    await render(false, [task("old", "completed"), task("new", "failed")]);
    expect(container.textContent).toContain("1 finished");

    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });
});
