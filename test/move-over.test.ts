import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { quit: vi.fn() } }));
import { MoveOver } from "../src/desktop/move-over.js";

let home: string;
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("finds the new OhMyGame where its installer puts it, and offers the website where it has no desktop app", async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "move-over-"));
  const mac = new MoveOver(home, "darwin", {});
  expect(mac.appPath()).toBe(path.join(home, ".local", "share", "omg", "OhMyGame.app"));
  expect(mac.state()).toEqual({ status: "ready" });
  mkdirSync(mac.appPath(), { recursive: true });
  expect(new MoveOver(home, "darwin", {}).state()).toEqual({ status: "installed" });

  const windows = new MoveOver(home, "win32", { LOCALAPPDATA: path.join(home, "Local") });
  expect(windows.appPath()).toBe(path.join(home, "Local", "omg", "bin", "omg-desktop.exe"));
  expect(windows.state()).toEqual({ status: "ready" });

  const linux = new MoveOver(home, "linux", {});
  expect(linux.state()).toEqual({ status: "unsupported" });
  await linux.install();
  expect(linux.state()).toEqual({ status: "unsupported" });
});
