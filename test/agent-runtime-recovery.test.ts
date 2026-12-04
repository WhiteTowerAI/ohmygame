import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
  readdir,
  readFile,
} from "node:fs/promises";
import { execFile, execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeSettingsStore } from "../src/daemon/agent-runtimes/settings.js";
import {
  processIdentity,
  recoverAgentProcesses,
  trackAgentProcess,
  leaseAgentDirectory,
  recoverAgentDirectories,
} from "../src/daemon/agent-runtimes/process-recovery.js";
import { stageSkills } from "../src/daemon/agent-runtimes/skills.js";
import { loadProjectSkills } from "../src/daemon/agent-runtimes/project-skills.js";
import {
  descendantGroups,
  signalProcessTree,
  terminateProjectProcess,
} from "../src/daemon/process-lifecycle.js";

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return {
    ...original,
    execFile: vi.fn(original.execFile),
    spawn: vi.fn(original.spawn),
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, writeFile: vi.fn(original.writeFile) };
});

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.mocked(execFile).mockReset();
  vi.mocked(writeFile).mockReset();
});
async function folder() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ohmygame-native-policy-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
it("keeps runtimes opt-in and persists native defaults independently of Pi", async () => {
  const root = await folder();
  await writeFile(
    path.join(root, "agent-runtimes.json"),
    JSON.stringify({
      version: 1,
      runtimes: Object.fromEntries(
        ["claude-code-cli", "codex-cli", "opencode-cli"].map((id) => [
          id,
          { isolateUserConfig: true },
        ]),
      ),
    }),
  );
  const store = new AgentRuntimeSettingsStore(root);
  await store.load();
  for (const id of ["claude-code-cli", "codex-cli", "opencode-cli"] as const)
    expect(store.get(id)).not.toHaveProperty("isolateUserConfig");
  expect(store.get("codex-cli").enabled).toBe(false);
  expect(store.get("codex-cli").permissionMode).toBe(":danger-full-access");
  expect(store.get("codex-cli").autoContinue).toBe(true);
  expect(store.get("claude-code-cli").identifyAsOhMyGame).toBe(true);
  await store.update("claude-code-cli", { identifyAsOhMyGame: false });
  await store.update("codex-cli", {
    enabled: true,
    autoContinue: false,
    permissionMode: ":workspace",
  });
  // A mode of another agent is not one of Codex's.
  await expect(
    store.update("codex-cli", { permissionMode: "acceptEdits" }),
  ).rejects.toThrow("not a permission mode");
  await store.setDefaultModel({
    model: { provider: "codex-cli", id: "test" },
    nativeReasoningLevel: "custom-effort",
  });
  const restarted = new AgentRuntimeSettingsStore(root);
  await restarted.load();
  expect(restarted.defaultModel()?.nativeReasoningLevel).toBe("custom-effort");
  expect(restarted.get("codex-cli").enabled).toBe(true);
  expect(restarted.get("codex-cli").autoContinue).toBe(false);
  expect(restarted.get("claude-code-cli").autoContinue).toBe(true);
  expect(restarted.get("claude-code-cli").identifyAsOhMyGame).toBe(false);
  // A choice saved after the move to asking nothing is kept.
  expect(restarted.get("codex-cli").permissionMode).toBe(":workspace");
  expect(restarted.get("opencode-cli").enabled).toBe(false);
  const saved = await readFile(path.join(root, "agent-runtimes.json"), "utf8");
  expect(saved).not.toContain("isolateUserConfig");
  expect(JSON.parse(saved).version).toBe(2);
});

it("moves settings saved with OhMyGame's former modes to each agent's own", async () => {
  const root = await folder();
  const file = path.join(root, "agent-runtimes.json");
  const asksNothing = {
    "claude-code-cli": "bypassPermissions",
    "codex-cli": ":danger-full-access",
    "opencode-cli": "allow",
  } as const;
  // Version 1 saved "standard" with any setting, chosen or not.
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      runtimes: {
        "claude-code-cli": { enabled: true, permissionMode: "standard" },
        "codex-cli": { enabled: true, permissionMode: "full" },
        "opencode-cli": { enabled: false },
      },
    }),
  );
  const legacy = new AgentRuntimeSettingsStore(root);
  await legacy.load();
  for (const id of ["claude-code-cli", "codex-cli", "opencode-cli"] as const)
    expect(legacy.get(id).permissionMode).toBe(asksNothing[id]);
  expect(legacy.get("claude-code-cli").enabled).toBe(true);
  // A mode chosen from then on survives restarts.
  await legacy.update("claude-code-cli", { permissionMode: "auto" });
  for (let restart = 0; restart < 2; restart++) {
    const store = new AgentRuntimeSettingsStore(root);
    await store.load();
    expect(store.get("claude-code-cli").permissionMode).toBe("auto");
    expect(store.get("codex-cli").permissionMode).toBe(":danger-full-access");
  }
  // A file without a version is as old as version 1.
  await writeFile(
    file,
    JSON.stringify({
      runtimes: { "codex-cli": { enabled: true, permissionMode: "standard" } },
    }),
  );
  const unversioned = new AgentRuntimeSettingsStore(root);
  await unversioned.load();
  expect(unversioned.get("codex-cli").permissionMode).toBe(
    ":danger-full-access",
  );
  // A later file naming the former modes keeps their meaning in each agent's own words.
  await writeFile(
    file,
    JSON.stringify({
      version: 2,
      runtimes: {
        "claude-code-cli": { permissionMode: "standard" },
        "codex-cli": { permissionMode: "standard" },
        "opencode-cli": { permissionMode: "full" },
      },
    }),
  );
  const named = new AgentRuntimeSettingsStore(root);
  await named.load();
  expect(named.get("claude-code-cli").permissionMode).toBe("acceptEdits");
  expect(named.get("codex-cli").permissionMode).toBe(":workspace");
  expect(named.get("opencode-cli").permissionMode).toBe("allow");
});

it.skipIf(process.platform !== "win32")(
  "keeps the shutdown grace period for partial successes and unknown taskkill results",
  async () => {
    const actual = await vi.importActual<typeof import("node:child_process")>(
      "node:child_process",
    );
    for (const [code, output, allowGrace] of [
      [128, "", false],
      [128, "one descendant accepted the request", true],
      [0, "", true],
      [1, "", true],
    ] as const) {
      vi.mocked(spawn).mockImplementationOnce(() =>
        actual.spawn(process.execPath, [
          "-e",
          `process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${code}`,
        ]),
      );
      await expect(signalProcessTree(0, false)).resolves.toBe(allowGrace);
    }
  },
);

describe.skipIf(process.platform === "win32")("force-stopping a process tree", () => {
  /** A parent whose child leads a process group of its own, as a PTY terminal does. */
  async function parentOfDetachedChild(parentOnTerm = "") {
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
        ${parentOnTerm}
        console.log(child.pid);
        setInterval(() => {}, 1000);`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    const [line] = await once(parent.stdout!, "data");
    const child = Number(String(line).trim());
    cleanup.push(async () => {
      for (const pid of [parent.pid!, child]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });
    return { parent, child };
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.skipIf(process.platform !== "darwin")("does not throw for a leader that died but was not reaped yet, whose group macOS refuses to signal", async () => {
    // perl forks a child that leads its own group and exits; perl never reaps it.
    const perl = spawn("perl", ["-e", '$| = 1; my $p = fork(); if (!$p) { setpgrp(0, 0); exit 0 } print "$p\\n"; sleep 30'], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanup.push(async () => perl.kill("SIGKILL"));
    const [line] = await once(perl.stdout!, "data");
    const zombie = Number(String(line).trim());
    await vi.waitFor(() =>
      expect(execFileSync("/bin/ps", ["-o", "stat=", "-p", String(zombie)], { encoding: "utf8" })).toMatch(/^\s*Z/),
    );
    await expect(signalProcessTree(zombie, true, { leaderRunning: false })).resolves.toBe(true);
  });

  it.each([
    ["holds only zombies", "Z", true],
    ["holds only exiting processes", "RE", true],
    ["still runs a process", "S", false],
    ["cannot be listed", undefined, false],
  ] as const)("treats a refused signal to the leader's group as done only when the group %s, still signalling the others", async (_case, stat, done) => {
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === -4_000_000) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return true;
    });
    cleanup.push(async () => kill.mockRestore());
    vi.mocked(execFile).mockImplementation(((
      _command: string,
      _args: unknown,
      _options: unknown,
      callback: (error: Error | null, stdout: string) => void,
    ) => {
      if (stat)
        callback(
          null,
          `4000000     1 4000000 ${stat}    Thu Dec  4 17:00:00 2026\n4000001     1 4000001 S    Thu Dec  4 17:00:01 2026\n`,
        );
      else callback(new Error("ps failed"), "");
      return { stdin: { end() {} } };
    }) as never);
    // A detached descendant found before the leader exited; only a listed one can be confirmed.
    const earlier = new Map([[4_000_001, [{ pid: 4_000_001, start: "Thu Dec  4 17:00:01 2026" }]]]);
    const stopping = signalProcessTree(4_000_000, true, { earlier, leaderRunning: false });
    if (done) await expect(stopping).resolves.toBe(true);
    else await expect(stopping).rejects.toMatchObject({ code: "EPERM" });
    expect(kill).toHaveBeenCalledWith(-4_000_000, "SIGKILL");
    if (stat) expect(kill).toHaveBeenCalledWith(-4_000_001, "SIGKILL");
  });

  it("kills descendants that lead their own process group", async () => {
    const { parent, child } = await parentOfDetachedChild();
    expect(alive(child)).toBe(true);
    await signalProcessTree(parent.pid!, true);
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  it("leaves a process's descendants alone unless it still leads its own group", async () => {
    // Not detached, so like a reused PID it leads no group.
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
        console.log(child.pid);
        setInterval(() => {}, 1000);`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const [line] = await once(parent.stdout!, "data");
    const child = Number(String(line).trim());
    cleanup.push(async () => {
      for (const pid of [parent.pid!, child]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    });
    await signalProcessTree(parent.pid!, true);
    expect(alive(child)).toBe(true);
  });

  it("kills a group found earlier only while the same process is still in it", async () => {
    const { parent, child } = await parentOfDetachedChild();
    const earlier = await descendantGroups(parent.pid!);
    expect([...earlier.keys()]).toEqual([child]);
    const reused = new Map([[child, [{ pid: child, start: "an earlier process" }]]]);
    await signalProcessTree(parent.pid!, true, { earlier: reused, leaderRunning: false });
    expect(alive(child)).toBe(true);
    await signalProcessTree(parent.pid!, true, { earlier, leaderRunning: false });
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  it("still stops the process when the process list cannot be read", async () => {
    const { parent } = await parentOfDetachedChild();
    vi.mocked(execFile).mockImplementation(() => {
      throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
    });
    const closed = once(parent, "close");
    await terminateProjectProcess(parent);
    await closed;
  });

  it("kills them when the parent exits on its own while stopping", async () => {
    const { parent, child } = await parentOfDetachedChild(
      `process.on("SIGTERM", () => process.exit(0));`,
    );
    await terminateProjectProcess(parent);
    expect(parent.exitCode).toBe(0);
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });
});

it("reclaims a verified orphan, preserving a live daemon and unrelated PID identities", async () => {
  const root = await folder();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  trackAgentProcess(root, child);
  cleanup.push(() => terminateProjectProcess(child));
  await once(child, "spawn");
  const identity = (await processIdentity(child.pid!))!;
  expect(identity).toBeTruthy();
  await vi.waitFor(async () => expect(await readdir(root)).toHaveLength(1), {
    timeout: 30_000,
  });
  await recoverAgentProcesses(root);
  expect(await processIdentity(child.pid!)).toBe(identity);
  const journal = path.join(root, `2147483647-${child.pid}.json`);
  await writeFile(
    journal,
    JSON.stringify({
      version: 1,
      owner: 2147483647,
      ownerIdentity: "dead",
      pid: child.pid,
      identity: "different birth time",
    }),
  );
  await recoverAgentProcesses(root);
  expect(await processIdentity(child.pid!)).toBe(identity);
  const closed = once(child, "close");
  await writeFile(
    journal,
    JSON.stringify({
      version: 1,
      owner: 2147483647,
      ownerIdentity: "dead",
      pid: child.pid,
      identity,
    }),
  );
  await recoverAgentProcesses(root);
  await closed;
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
}, 60_000);

it("preserves a live daemon's private folders while reclaiming verified orphan folders", async () => {
  const root = await folder();
  const live = path.join(root, "live"),
    orphan = path.join(root, "orphan"),
    unknown = path.join(root, "legacy");
  for (const directory of [live, orphan, unknown]) await mkdir(directory);
  await leaseAgentDirectory(live).written;
  await writeFile(
    path.join(orphan, ".owner.json"),
    JSON.stringify({ version: 1, pid: 2147483647, identity: "gone" }),
  );
  await recoverAgentDirectories(root);
  expect((await readdir(root)).sort()).toEqual(["legacy", "live"]);
  expect(await readdir(live)).toEqual([".owner.json"]);
  // A folder released before its lease is written gets none, so removing it
  // cannot race the write.
  const released = leaseAgentDirectory(unknown);
  await released.release();
  await released.written;
  expect(await readdir(unknown)).toEqual([]);
});

// Control lookup completion rather than depending on ps/PowerShell startup speed.
async function controlledRecovery() {
  vi.resetModules();
  const lookups = new EventEmitter();
  type Finish = (identity?: string) => void;
  vi.mocked(execFile).mockImplementation(((
    _command: string,
    _args: unknown,
    _options: unknown,
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    lookups.emit("lookup", (identity?: string) =>
      callback(
        identity ? null : new Error("Identity unavailable"),
        identity ?? "",
        "",
      ),
    );
    return { stdin: { end() {} } };
  }) as typeof execFile);
  return {
    runtime: await import("../src/daemon/agent-runtimes/process-recovery.js"),
    nextLookup: () =>
      once(lookups, "lookup").then(([finish]) => finish as Finish),
  };
}

describe("process ownership with delayed identity lookups", () => {
  it("serializes lookups, shares in-flight requests and retries failures", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    await expect(runtime.processIdentity(0)).resolves.toBeUndefined();
    expect(execFile).not.toHaveBeenCalled();
    const started = nextLookup();
    const first = runtime.processIdentity(101);
    expect(runtime.processIdentity(101)).toBe(first);
    const second = runtime.processIdentity(102);
    const finishFirst = await started;
    expect(execFile).toHaveBeenCalledOnce();
    const next = nextLookup();
    finishFirst("first identity");
    await expect(first).resolves.toBe("first identity");
    const finishSecond = await next;
    finishSecond();
    await expect(second).resolves.toBeUndefined();
    const retried = nextLookup();
    const retry = runtime.processIdentity(102);
    (await retried)("second identity");
    await expect(retry).resolves.toBe("second identity");
    expect(execFile).toHaveBeenCalledTimes(3);
  });

  it("keeps the lookup queue usable after a synchronous spawn error", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    vi.mocked(execFile).mockImplementationOnce(() => {
      throw new Error("spawn EAGAIN");
    });
    const failed = runtime.processIdentity(101);
    const started = nextLookup();
    const next = runtime.processIdentity(102);
    await expect(failed).resolves.toBeUndefined();
    (await started)("next identity");
    await expect(next).resolves.toBe("next identity");
  });

  it("retries a failed daemon lookup, shares a successful one and cancels a released lease", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    const root = await folder();
    const started = nextLookup();
    const failed = runtime.leaseAgentDirectory(root);
    (await started)();
    await failed.written;
    expect(await readdir(root)).toEqual([]);
    const removed = path.join(root, "removed");
    await mkdir(removed);
    const retried = nextLookup();
    const lease = runtime.leaseAgentDirectory(root);
    const cancelled = runtime.leaseAgentDirectory(removed);
    const finish = await retried;
    await cancelled.release();
    await rm(removed, { recursive: true });
    finish("daemon identity");
    await Promise.all([lease.written, cancelled.written]);
    expect(
      JSON.parse(await readFile(path.join(root, ".owner.json"), "utf8")),
    ).toEqual({ version: 1, pid: process.pid, identity: "daemon identity" });
    expect(await readdir(root)).toEqual([".owner.json"]);
    await runtime.leaseAgentDirectory(root).written;
    expect(execFile).toHaveBeenCalledTimes(2);
  });

  it("waits for a lease write already in progress before allowing directory removal", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    const root = await folder();
    const actualWrite = vi.mocked(writeFile).getMockImplementation()!;
    let finishWrite!: () => void;
    const writeAllowed = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    let writing!: () => void;
    const writeStarted = new Promise<void>((resolve) => {
      writing = resolve;
    });
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      writing();
      await writeAllowed;
      return actualWrite(...args);
    });
    const started = nextLookup();
    const lease = runtime.leaseAgentDirectory(root);
    (await started)("daemon identity");
    await writeStarted;
    const released = vi.fn();
    const release = lease.release().then(released);
    await Promise.resolve();
    expect(released).not.toHaveBeenCalled();
    finishWrite();
    await release;
    await rm(root, { recursive: true });
    await lease.written;
  });

  it("does not journal a process that exits before its identity is known", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    const root = await folder();
    const child = Object.assign(new EventEmitter(), { pid: process.pid });
    runtime.trackAgentProcess(root, child as never);
    const started = nextLookup();
    // Await the async spawn handler, including any journal I/O it might attempt.
    const recording = child.listeners("spawn")[0]!();
    const finish = await started;
    child.emit("close", 0, null);
    finish("daemon identity");
    await recording;
    expect(await readdir(root)).toEqual([]);
  });

  it("removes a journal when its process exits during the write", async () => {
    const { runtime, nextLookup } = await controlledRecovery();
    const root = await folder();
    const child = Object.assign(new EventEmitter(), { pid: process.pid });
    const actualWrite = vi.mocked(writeFile).getMockImplementation()!;
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      child.emit("close", 0, null);
      return actualWrite(...args);
    });
    runtime.trackAgentProcess(root, child as never);
    const started = nextLookup();
    const recording = child.listeners("spawn")[0]!();
    (await started)("daemon identity");
    await recording;
    expect(writeFile).toHaveBeenCalledOnce();
    expect(await readdir(root)).toEqual([]);
  });
});

it("copies regular Skill files without following links to external credentials", async () => {
  const root = await folder();
  const skill = path.join(root, "source", "test-skill"),
    target = path.join(root, "staged");
  await mkdir(skill, { recursive: true });
  await writeFile(path.join(skill, "SKILL.md"), "# Test");
  await writeFile(path.join(skill, "guide.md"), "reference");
  await writeFile(path.join(root, "auth.json"), "DUMMY-CREDENTIAL");
  await symlink(
    path.join(root, "auth.json"),
    path.join(skill, "linked-secret"),
  );
  expect(await stageSkills([skill], target)).toEqual(["test-skill"]);
  expect((await readdir(path.join(target, "test-skill"))).sort()).toEqual([
    "SKILL.md",
    "guide.md",
  ]);
});

it("lists the project's own Skills from the folders each agent reads", async () => {
  const root = await folder();
  const skill = async (folder: string, frontmatter: string) => {
    await mkdir(path.join(root, folder), { recursive: true });
    await writeFile(path.join(root, folder, "SKILL.md"), `---\n${frontmatter}\n---\n\nSteps`);
  };
  await skill(".claude/skills/start", "name: start\ndescription: Begin here\ndisable-model-invocation: true");
  await skill(".claude/skills/helper", "name: helper\ndescription: Only for the agent\nuser-invocable: false");
  await skill(".claude/skills/broken", "name: [unclosed");
  await skill(".agents/skills/shared", "name: shared\ndescription: Shared");
  await writeFile(path.join(root, ".agents/skills/flat.md"), "---\nname: Flat skill\n---\nSteps");
  await skill(".agents/skills/group/nested", "name: Friendly label\ndescription: Nested skill");
  await skill(".agents/skills/group/nested/child", "description: A parent skill stops discovery");
  await skill(".agents/skills/.hidden/skipped", "description: Hidden");
  await skill(".agents/skills/venv/skipped", "description: Ignored directory");
  await writeFile(path.join(root, ".agents/skills/shared.md"), "Shadows only when no directory skill exists");
  await writeFile(path.join(root, ".agents/skills/group/ignored.md"), "Nested flat files are ignored");
  await skill(".codex/skills/codex-only", "name: codex-only\ndescription: Codex");
  await skill(".opencode/skills/start", "name: start\ndescription: OpenCode's own start");
  await skill(".pi/skills/pi-only", "name: pi-only\ndescription: Pi");
  await mkdir(path.join(root, ".claude/commands"), { recursive: true });
  await writeFile(path.join(root, ".claude/commands/review.md"), "Review the last change.\n");
  const names = async (runtime: Parameters<typeof loadProjectSkills>[0]) =>
    (await loadProjectSkills(runtime, root)).map(({ file: _file, ...skill }) => skill);
  expect(await names("claude-code-cli")).toEqual([
    { name: "start", description: "Begin here", userOnly: true },
    { name: "review", description: "Review the last change.", userOnly: false },
  ]);
  expect(await names("codex-cli")).toEqual([
    { name: "shared", description: "Shared", userOnly: false },
    { name: "codex-only", description: "Codex", userOnly: false },
  ]);
  // OpenCode's own folder comes first, so its start is the one listed.
  expect(await names("opencode-cli")).toEqual([
    { name: "start", description: "OpenCode's own start", userOnly: false },
    { name: "flat", displayName: "Flat skill", description: "", userOnly: false },
    { name: "nested", displayName: "Friendly label", description: "Nested skill", userOnly: false },
    { name: "shared", description: "Shared", userOnly: false },
  ]);
  expect((await loadProjectSkills("claude-code-cli", root))[0]!.file).toBe(path.join(root, ".claude/skills/start/SKILL.md"));
  expect(await loadProjectSkills("agent.example.studio.helper", root)).toEqual([]);
});
