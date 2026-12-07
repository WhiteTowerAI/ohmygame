import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import type { MoveOverState } from "../shared/move-over.js";

/** Where the new OhMyGame's installers are: its own mirror, as in its README. */
const MIRROR = "https://updates.ohmygame.ai/desktop/omg/latest";

/**
 * The new OhMyGame (beta.6 on) is a separate program. This puts it on the computer with its own installer and opens
 * it; this app and its data stay as they are, and the new one offers to bring the data over.
 */
export class MoveOver {
  #state: MoveOverState;
  #listeners = new Set<(state: MoveOverState) => void>();

  constructor(
    private readonly home = os.homedir(),
    private readonly platform = process.platform,
    private readonly env = process.env,
  ) {
    this.#state = { status: this.#supported() ? (this.installed() ? "installed" : "ready") : "unsupported" };
  }

  state(): MoveOverState {
    return this.#state;
  }

  subscribe(listener: (state: MoveOverState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The new app as its installer leaves it. */
  appPath(): string {
    if (this.platform === "win32") return path.join(this.env.LOCALAPPDATA ?? path.join(this.home, "AppData", "Local"), "omg", "bin", "omg-desktop.exe");
    return path.join(this.env.XDG_DATA_HOME ?? path.join(this.home, ".local", "share"), "omg", "OhMyGame.app");
  }

  installed(): boolean {
    return existsSync(this.appPath());
  }

  /** Runs the new app's installer: the same command its README gives. */
  async install(): Promise<void> {
    if (this.#state.status === "installing" || this.#state.status === "unsupported") return;
    this.#set({ status: "installing" });
    const [command, args] =
      this.platform === "win32"
        ? ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm ${MIRROR}/install.ps1 | iex`]]
        : ["/bin/sh", ["-c", `curl -fsSL ${MIRROR}/install.sh | sh`]];
    try {
      await run(command, args);
      if (!this.installed()) throw new Error("The installer finished, but the new OhMyGame isn't there.");
      this.#set({ status: "installed" });
    } catch (cause) {
      this.#set({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) });
    }
  }

  /**
   * Opens the new app and quits this one. Both have the same app id, so on macOS `-n` starts the new one rather
   * than bringing this one to the front.
   */
  open(): void {
    if (!this.installed()) return;
    const child = this.platform === "win32" ? spawn(this.appPath(), [], { detached: true, stdio: "ignore" }) : spawn("/usr/bin/open", ["-n", this.appPath()], { detached: true, stdio: "ignore" });
    child.unref();
    setTimeout(() => app.quit(), 500);
  }

  // The new desktop app is built for macOS and Windows; on Linux it runs in the browser (`omg open`).
  #supported(): boolean {
    return this.platform === "darwin" || this.platform === "win32";
  }

  #set(state: MoveOverState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

/** Runs a command to its end; fails with the last lines it wrote to stderr. */
function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split("\n").slice(-3).join("\n") || `The installer stopped with code ${code}.`));
    });
  });
}
