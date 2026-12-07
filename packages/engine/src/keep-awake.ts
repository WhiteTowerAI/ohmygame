// Settings › General's "Keep the computer awake", as OhMyGame's: while an agent works, the computer doesn't go to sleep
// (`power.keepAwake`, on unless "off"). On a Mac, `caffeinate -i -w <engine pid>`: it lets the display sleep, and goes
// when the engine does even if the engine dies. Elsewhere it does nothing (Settings says so). `OMG_CAFFEINATE` names
// another command for tests.
import { type ChildProcess, spawn } from "node:child_process";

export const keepAwakeAvailable = () => process.platform === "darwin" || !!process.env.OMG_CAFFEINATE;

export class KeepAwake {
  #child: ChildProcess | undefined;
  readonly #wanted: () => boolean;

  constructor(wanted: () => boolean) {
    this.#wanted = wanted;
  }

  /** Whether something is working now: the computer stays awake while it is and the setting is on. */
  set(working: boolean): void {
    const on = working && keepAwakeAvailable() && this.#wanted();
    if (on && !this.#child) {
      const child = spawn(process.env.OMG_CAFFEINATE || "caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      child.on("exit", () => {
        if (this.#child === child) this.#child = undefined;
      });
      child.unref();
      this.#child = child;
    } else if (!on && this.#child) {
      this.#child.kill();
      this.#child = undefined;
    }
  }
}
