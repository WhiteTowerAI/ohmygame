// Settings › General's "Keep the computer awake", as OhMyGame's: while an agent works, the computer doesn't go to sleep
// (`power.keepAwake`, on unless "off"). On macOS, `caffeinate -i -w <engine pid>`; on Windows, a hidden PowerShell
// child that sets ES_CONTINUOUS | ES_SYSTEM_REQUIRED and waits for the engine PID to exit. Both let the display sleep
// and go away if the engine exits or dies. `OMG_CAFFEINATE` names another command for tests.
import { type ChildProcess, spawn } from "node:child_process";

export const keepAwakeAvailable = () => process.platform === "darwin" || process.platform === "win32" || !!process.env.OMG_CAFFEINATE;

function spawnAwake(): ChildProcess {
  if (process.env.OMG_CAFFEINATE || process.platform === "darwin") {
    return spawn(process.env.OMG_CAFFEINATE || "caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", windowsHide: true });
  }
  const script = [
    "$t = Add-Type -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);' -Name Power -Namespace Omg -PassThru",
    "$t::SetThreadExecutionState(2147483649) | Out-Null",
    `try { [System.Diagnostics.Process]::GetProcessById(${process.pid}).WaitForExit() } catch {}`,
    "$t::SetThreadExecutionState(2147483648) | Out-Null",
  ].join("; ");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], { stdio: "ignore", windowsHide: true });
}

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
      const child = spawnAwake();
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
