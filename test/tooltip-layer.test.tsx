// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipLayer } from "../src/renderer/ui/index.js";

let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows controls' titles as the app's own tips, holding the title aside only while one shows", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(<>
    <button type="button" title="Save the board">Save</button>
    <button type="button" title={"Undo\n⌘Z"}>Undo</button>
    <button type="button" data-tooltip="Pan the canvas">Pan</button>
    <button type="button" title="Add" aria-expanded="true">Add</button>
    <TooltipLayer />
  </>));
  const [save, undo, pan, add] = [...container.querySelectorAll("button")];
  const point = (type: string, target: Element, relatedTarget: Element | null = null) => act(async () => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", relatedTarget }));
  });
  const tip = () => document.querySelector('[role="tooltip"]');
  await point("pointerover", save!);
  // The browser's own tooltip can't show: the title is held aside.
  expect(save!.getAttribute("title")).toBe("");
  expect(tip()).toBeNull();
  await act(async () => { vi.advanceTimersByTime(450); });
  expect(tip()?.textContent).toBe("Save the board");
  expect(tip()?.className).toContain("ui-tooltip");
  await point("pointerout", save!, document.body);
  expect(tip()).toBeNull();
  expect(save!.getAttribute("title")).toBe("Save the board");
  // Running along a toolbar, the next tip shows at once.
  await point("pointerover", undo!);
  await act(async () => { vi.advanceTimersByTime(0); });
  expect(tip()?.textContent).toBe("Undo\n⌘Z");
  // Pressing the control hides its tip until the pointer leaves it.
  await point("pointerdown", undo!);
  expect(tip()).toBeNull();
  await point("pointerover", undo!);
  await act(async () => { vi.advanceTimersByTime(450); });
  expect(tip()).toBeNull();
  await point("pointerout", undo!, document.body);
  await point("pointerover", pan!);
  await act(async () => { vi.advanceTimersByTime(0); });
  expect(tip()?.textContent).toBe("Pan the canvas");
  await point("pointerout", pan!, document.body);
  // A button whose menu is open shows no tip over it.
  await point("pointerover", add!);
  await act(async () => { vi.advanceTimersByTime(450); });
  expect(tip()).toBeNull();
  expect(add!.getAttribute("title")).toBe("Add");
});

it("follows a title the page changes or removes while its tip shows, and hides when the control opens", async () => {
  vi.useFakeTimers();
  const show = async (props: { title?: string; expanded?: boolean }) => act(async () => root.render(<>
    <button type="button" title={props.title} aria-expanded={props.expanded}>Run</button>
    <TooltipLayer />
  </>));
  await show({ title: "Run the game" });
  const run = container.querySelector("button")!;
  const tip = () => document.querySelector('[role="tooltip"]');
  const hover = async () => {
    await act(async () => { run.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    await act(async () => { vi.advanceTimersByTime(450); });
  };
  await hover();
  await show({ title: "Stop the game" });
  expect(tip()?.textContent).toBe("Stop the game");
  expect(run.getAttribute("title")).toBe("");
  // Removed by the page while held: it stays removed once the tip goes.
  await show({});
  expect(tip()).toBeNull();
  expect(run.hasAttribute("title")).toBe(false);
  expect(run.hasAttribute("data-ui-title")).toBe(false);
  await show({ title: "Options" });
  await act(async () => { run.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body })); });
  await act(async () => { vi.advanceTimersByTime(1000); });
  await hover();
  expect(tip()?.textContent).toBe("Options");
  // Opened from the keyboard, the control's menu covers what its tip would say.
  await show({ title: "Options", expanded: true });
  expect(tip()).toBeNull();
  expect(run.getAttribute("title")).toBe("Options");
});

it("keeps a title-named control's name while its tip shows, and leaves frames' titles alone", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(<>
    <button type="button" title="Close"><svg /></button>
    <button type="button" title="Run the game" aria-label="Run">▶</button>
    <iframe title="Example game" />
    <TooltipLayer />
  </>));
  const [close, run] = [...container.querySelectorAll("button")];
  const frame = container.querySelector("iframe")!;
  const tip = () => document.querySelector('[role="tooltip"]');
  const point = (type: string, target: Element) => act(async () => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse", relatedTarget: document.body }));
  });
  await point("pointerover", close!);
  expect(close!.getAttribute("aria-label")).toBe("Close");
  await point("pointerout", close!);
  expect(close!.hasAttribute("aria-label")).toBe(false);
  expect(close!.getAttribute("title")).toBe("Close");
  // A control named some other way keeps its own name.
  await point("pointerover", run!);
  expect(run!.getAttribute("aria-label")).toBe("Run");
  await point("pointerout", run!);
  expect(run!.getAttribute("aria-label")).toBe("Run");
  await act(async () => { vi.advanceTimersByTime(1000); });
  await point("pointerover", frame);
  await act(async () => { vi.advanceTimersByTime(450); });
  expect(tip()).toBeNull();
  expect(frame.getAttribute("title")).toBe("Example game");
});

it("shows a title that repeats the control's text only while that text is cut off", async () => {
  vi.useFakeTimers();
  await act(async () => root.render(<>
    <button type="button" title="Projects"><span style={{ overflow: "hidden" }}>Projects</span></button>
    <TooltipLayer />
  </>));
  const item = container.querySelector("button")!;
  const label = item.querySelector("span")!;
  const tip = () => document.querySelector('[role="tooltip"]');
  const hover = async () => {
    await act(async () => { item.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })); });
    await act(async () => { vi.advanceTimersByTime(450); });
  };
  const leave = () => act(async () => { item.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: document.body })); });
  await hover();
  expect(tip()).toBeNull();
  // Still held, so the browser's tip doesn't say it either.
  expect(item.getAttribute("title")).toBe("");
  await leave();
  expect(item.getAttribute("title")).toBe("Projects");
  // A narrow sidebar cuts the name off: now the tip shows it in full.
  Object.defineProperty(label, "scrollWidth", { configurable: true, value: 120 });
  Object.defineProperty(label, "clientWidth", { configurable: true, value: 60 });
  await act(async () => { vi.advanceTimersByTime(1000); });
  await hover();
  expect(tip()?.textContent).toBe("Projects");
});
