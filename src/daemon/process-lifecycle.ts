import { execFile, spawn, type ChildProcess } from "node:child_process";

/** Only the desktop's own daemon can register process groups for crash cleanup. */
export function registerProjectProcess(child: ChildProcess): void {
  if (process.env.OHMYGAME_PROJECT_PROCESS_IPC !== "1" || !process.connected)
    return;
  const send = (action: "started" | "stopped") => {
    if (child.pid && process.connected)
      process.send?.(
        { channel: "ohmygame:project-process", action, pid: child.pid },
        () => {},
      );
  };
  child.once("spawn", () => send("started"));
  child.once("close", () => send("stopped"));
}

/**
 * A daemon started over IPC stops when that channel closes, so an app that
 * crashed or was killed cannot leave it running and holding the profile.
 * `expected` says the launcher opened a channel, which may close before this runs.
 * Nothing kills a hung shutdown once the parent is gone, so this exits anyway after `deadlineMs`.
 */
export function stopWhenParentLeaves(
  shutdown: () => unknown,
  { expected = false, deadlineMs = 20_000 } = {},
): void {
  const leave = () => {
    setTimeout(() => process.exit(1), deadlineMs).unref();
    void shutdown();
  };
  if (process.connected) process.once("disconnect", leave);
  else if (expected) leave();
}

/** Descendants by process group, each with its birth time to tell it from a later process with its PID. */
export type DescendantGroups = Map<
  number,
  Array<{ pid: number; start: string }>
>;

interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `ps` state: Z marks a zombie, and E (macOS) a process trying to exit. */
  stat: string;
  start: string;
}

/** Every process, or undefined when `ps` fails. */
function listProcesses(): Promise<ProcessRow[] | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        "/bin/ps",
        ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="],
        { encoding: "utf8", timeout: 2_000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => {
          if (error) return resolve(undefined);
          const rows: ProcessRow[] = [];
          for (const line of stdout.split("\n")) {
            const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(
              line,
            );
            if (match)
              rows.push({
                pid: Number(match[1]),
                ppid: Number(match[2]),
                pgid: Number(match[3]),
                stat: match[4]!,
                start: match[5]!,
              });
          }
          resolve(rows);
        },
      ).stdin?.end();
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * The descendants of the group leader `pid` that lead or belong to another
 * group, as a terminal on a PTY does, so a signal to the leader's group misses
 * them. Empty unless `pid` still leads its group, since a PID that does not was
 * reused by something else.
 */
function groupsBelow(
  rows: readonly ProcessRow[],
  pid: number,
): DescendantGroups {
  const groups: DescendantGroups = new Map();
  if (rows.find((row) => row.pid === pid)?.pgid !== pid) return groups;
  const children = new Map<number, ProcessRow[]>();
  for (const row of rows)
    children.set(row.ppid, [...(children.get(row.ppid) ?? []), row]);
  const seen = new Set([pid]);
  const queue = [pid];
  for (let parent = queue.pop(); parent !== undefined; parent = queue.pop()) {
    for (const row of children.get(parent) ?? []) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      queue.push(row.pid);
      if (row.pgid === pid || row.pgid === process.pid) continue;
      groups.set(row.pgid, [
        ...(groups.get(row.pgid) ?? []),
        { pid: row.pid, start: row.start },
      ]);
    }
  }
  return groups;
}

/** Whether group `pgid` still has a process that is neither a zombie nor exiting; undefined when `ps` fails. */
async function groupRunning(pgid: number): Promise<boolean | undefined> {
  return (await listProcesses())?.some(
    (row) => row.pgid === pgid && !/^Z|E/.test(row.stat),
  );
}

/** See `groupsBelow`; empty on Windows or when `ps` fails. */
export async function descendantGroups(pid: number): Promise<DescendantGroups> {
  if (process.platform === "win32") return new Map();
  return groupsBelow((await listProcesses()) ?? [], pid);
}

/**
 * False only when Windows rejected the request without reporting a successful signal.
 * On other platforms a forced stop also kills the groups of the leader's
 * descendants, which a graceful stop leaves to the process itself. `earlier`
 * names groups found before the leader could exit and orphan them; each is
 * killed only while one of the same processes is still in it. A descendant's
 * group that refuses the signal is skipped; the leader's own only when `ps`
 * shows nothing but zombies or exiting processes left in it, and otherwise
 * throws once every other group was signalled.
 */
export async function signalProcessTree(
  pid: number,
  force: boolean,
  {
    earlier,
    leaderRunning = true,
  }: { earlier?: DescendantGroups; leaderRunning?: boolean } = {},
): Promise<boolean> {
  if (process.platform === "win32") {
    return new Promise<boolean>((resolve, reject) => {
      const killer = spawn(
        "taskkill",
        ["/pid", String(pid), "/t", ...(force ? ["/f"] : [])],
        { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      );
      // Rejected console processes produce code 128 and errors on stderr.
      // /T can also report success on stdout for other descendants.
      let reportedSuccess = false;
      killer.stdout.on("data", () => {
        reportedSuccess = true;
      });
      killer.once("error", reject);
      killer.once("close", (code) => resolve(code !== 128 || reportedSuccess));
    });
  }
  const targets = new Set([pid]);
  if (force && (leaderRunning || earlier?.size)) {
    const rows = (await listProcesses()) ?? [];
    if (leaderRunning)
      for (const group of groupsBelow(rows, pid).keys()) targets.add(group);
    for (const [group, members] of earlier ?? []) {
      const alive = members.some((member) =>
        rows.some(
          (row) =>
            row.pid === member.pid &&
            row.pgid === group &&
            row.start === member.start,
        ),
      );
      if (alive) targets.add(group);
    }
  }
  let refused: unknown;
  for (const group of targets) {
    try {
      process.kill(-group, force ? "SIGKILL" : "SIGTERM");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") continue;
      // EPERM: a descendant's group may hold processes run as another user.
      // macOS also reports it for a group left with only zombies, such as a
      // leader that died before Node reaped it.
      if (
        code === "EPERM" &&
        (group !== pid || (await groupRunning(group)) === false)
      )
        continue;
      if (group === pid && code === "EPERM") refused = error;
      else throw error;
    }
  }
  if (refused) throw refused;
  return true;
}

export async function terminateProjectProcess(
  child: ChildProcess,
): Promise<void> {
  if (!child.pid) return; // A failed spawn emits close, but never exit.
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  // Even when the group leader exited, its descendants may still be running.
  // Its PID may belong to another process by now, so nothing is found from it.
  if (exited()) {
    await signalProcessTree(child.pid, true, { leaderRunning: false });
    return;
  }
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  // Once the leader exits, its descendants belong to init and can't be found from it.
  const earlier = await descendantGroups(child.pid);
  const requested = await signalProcessTree(child.pid, false);
  const closedGracefully = requested && (await waitForClose(closed, 3_000));
  // close only describes the leader and its streams, not every descendant.
  await signalProcessTree(child.pid, true, {
    earlier,
    leaderRunning: !exited(),
  });
  if (!closedGracefully) await waitForClose(closed, 500);
}

async function waitForClose(
  closed: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
