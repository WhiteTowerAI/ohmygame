// The Unreal plugin's entries. The OhMyGame app's Unreal plugin was a Skill and a connection to the Editor's
// experimental MCP server; here the engine version a project names (its .uproject's EngineAssociation; the Epic
// Games Launcher installs each in UE_<version>), Blueprint compiles and C++ builds without a window, and the Editor
// are entries, and `mcp` says how to connect an agent CLI to the Editor's MCP server, which the agent then uses
// directly. Unreal itself is started by the engine (`host.run`, the "editor" and "build" programs).

const ENGINE_FOLDER = /^UE_(\d+\.\d+)$/;
const MCP_STEPS =
  "In the Unreal Editor (5.8 or later): Edit › Plugins › Model Context Protocol, turn it on and restart; then run ModelContextProtocol.StartServer in the Editor's console (or turn on Auto Start Server in its project settings).";

const text = (bytes) => new TextDecoder().decode(bytes);

/** The project's .uproject (at the top of the project), its name, engine version and whether it has C++. */
async function uproject(host) {
  const names = (await host.list(".")).filter((name) => name.endsWith(".uproject"));
  if (!names.length) throw new Error("This isn't an Unreal project: there's no .uproject at the top of the project. Make one with the Epic Games Launcher, or run this in the project's folder.");
  if (names.length > 1) throw new Error(`This folder has ${names.length} .uproject files (${names.join(", ")}); keep one.`);
  const file = names[0];
  let parsed;
  try {
    parsed = JSON.parse(text(await host.read(file)));
  } catch {
    throw new Error(`${file} isn't valid JSON.`);
  }
  const association = String(parsed.EngineAssociation ?? "");
  return { file, path: `${host.project}/${file}`, name: file.slice(0, -".uproject".length), version: /^\d+\.\d+$/.test(association) ? association : undefined, association, cpp: Array.isArray(parsed.Modules) && parsed.Modules.length > 0 };
}

/** Every copy of a program found, with the engine version its UE_<version> folder says. */
async function found(host, program) {
  return ((await host.which(program, { all: true })) ?? []).map((at) => ({ at, version: at.split(/[\\/]/).map((part) => ENGINE_FOLDER.exec(part)?.[1]).find(Boolean) }));
}

/** The program of the project's engine version; another version would convert the project, so it's never used. */
async function forProject(host, program, project) {
  if (!project.version)
    throw new Error(
      project.association
        ? `${project.file} uses an engine built from source (${project.association}); this plugin finds the Epic Games Launcher's engines only.`
        : `${project.file} names no engine version (EngineAssociation); open it once in the Unreal Editor to set one.`,
    );
  const all = await found(host, program);
  const match = all.find((each) => each.version === project.version);
  if (match) return match;
  const have = all.map((each) => each.version ?? each.at);
  throw new Error(
    `This project needs Unreal Engine ${project.version}${have.length ? `; this computer has ${have.join(", ")}` : ", which isn't on this computer"}. Install it with the Epic Games Launcher: Unreal Engine › Library › +.` +
      (have.length ? "\nOpening the project in another version converts it; do that in the Editor if you mean to." : ""),
  );
}

const relative = (host, file) => (file.startsWith(host.project) && /[\\/]/.test(file[host.project.length] ?? "") ? file.slice(host.project.length + 1).replaceAll("\\", "/") : file);
const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");
const once = (list) => [...new Set(list)].slice(0, 40);

/** C++ errors, as the compiler or Unreal's build tool prints them, as file:line:column. */
function cppErrors(host, output) {
  return once(
    [...output.matchAll(/^\s*(.+?\.(?:cpp|h|hpp|inl|cs))(?:\((\d+),(\d+)\)|:(\d+):(\d+)):\s*(?:fatal )?error(?: \w+)?:\s*(.+)$/gm)].map(
      (match) => `${relative(host, match[1])}:${match[2] ?? match[4]}:${match[3] ?? match[5]} ${match[6].trim()}`,
    ),
  );
}

export default [
  {
    name: "status",
    summary: "Say which Unreal Engine the project needs and which ones this computer has",
    risk: "read",
    async run(_input, host) {
      const editors = await found(host, "editor");
      const have = editors.length ? editors.map((each) => `Unreal Engine ${each.version ?? "(version unknown)"}: ${each.at}`).join("\n") : "No Unreal Engine on this computer. Install one with the Epic Games Launcher (unrealengine.com).";
      const project = host.project ? await uproject(host).catch(() => undefined) : undefined;
      if (!project) return { text: host.project ? `${have}\nThis folder isn't an Unreal project (no .uproject).` : have, data: { editors } };
      const editor = project.version && editors.find((each) => each.version === project.version);
      const line = !project.version ? `${project.file} uses an engine built from source (${project.association || "none named"}).` : editor ? `The project needs Unreal Engine ${project.version}: found.` : `The project needs Unreal Engine ${project.version}, which isn't here. Install it with the Epic Games Launcher.`;
      return { text: `${line}${project.cpp ? " It has C++: omg unreal build compiles it." : ""}\n${have}`, data: { needs: project.version ?? project.association, cpp: project.cpp, ...(editor ? { editor: editor.at } : {}), editors } };
    },
  },
  {
    name: "check",
    summary: "Compile the project's Blueprints without a window and report their errors",
    description:
      "Runs the project's Unreal Editor without a window (the CompileAllBlueprints commandlet) and reports each Blueprint that doesn't compile or load. Run it after changing C++ that Blueprints use, or assets. A project with C++ needs `omg unreal build` first. When editing an Unreal project: change .uasset and .umap files only in the Editor (or through its MCP server, see `omg unreal mcp`); edit C++, config (Config/*.ini) and the .uproject as text.",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const project = await uproject(host);
      let program = "commandlet";
      let editor;
      try {
        editor = await forProject(host, "commandlet", project);
      } catch (cause) {
        if (process.platform === "win32") throw cause;
        program = "editor";
        editor = await forProject(host, "editor", project);
      }
      host.progress(`Compiling Blueprints with Unreal Engine ${project.version}`);
      const { exitCode, output } = await host.run(program, [project.path, "-run=CompileAllBlueprints", "-unattended", "-nullrhi", "-nosplash", "-nopause", "-stdout", "-FullStdOutLogOutput"], { at: editor.at, timeoutMs: 1_800_000 });
      if (/modules are missing or built with a different engine version|could not be compiled\. Try rebuilding from source manually/i.test(output))
        throw new Error(`The project's C++ isn't built for Unreal Engine ${project.version}. Run omg unreal build first.`);
      const errors = once([...output.matchAll(/^.*LogBlueprint: Error: (.+)$/gm)].map((match) => match[1].trim()));
      const summary = /Compiling Completed with (\d+) errors? and (\d+) warnings?(?: and (\d+) blueprints? that failed to load)?/.exec(output);
      const failedToLoad = Number(summary?.[3] ?? 0);
      const count = summary ? Number(summary[1]) : errors.length;
      const head =
        count || failedToLoad
          ? `${count} Blueprint error${count === 1 ? "" : "s"}${failedToLoad ? `, ${failedToLoad} Blueprint${failedToLoad === 1 ? "" : "s"} that failed to load` : ""} (Unreal Engine ${project.version}, exit ${exitCode}):\n${errors.join("\n")}`
          : exitCode === 0
            ? `Compiled the Blueprints with Unreal Engine ${project.version}: no errors.`
            : `Unreal Engine ${project.version} stopped with exit ${exitCode}:\n${tail(output)}`;
      return { text: head.trimEnd(), data: { version: project.version, exitCode, errors, ...(summary ? { warnings: Number(summary[2]), failedToLoad } : {}), output: output.slice(-8000) } };
    },
  },
  {
    name: "build",
    summary: "Compile the project's C++ for the Editor and report the errors",
    description:
      "Builds the project's Editor target (<Project>Editor, Development) with Unreal's own build script, as the Editor does when it asks to rebuild, and reports each C++ error as file:line:column. Run it after editing C++ and before `omg unreal check` or opening the Editor. A Blueprint-only project has nothing to build.",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const project = await uproject(host);
      if (!project.cpp) return { text: `${project.file} has no C++ modules: nothing to build.`, data: { built: false } };
      const script = await forProject(host, "build", project);
      const platform = { darwin: "Mac", win32: "Win64" }[process.platform] ?? "Linux";
      host.progress(`Building ${project.name}Editor with Unreal Engine ${project.version}`);
      const { exitCode, output } = await host.run("build", [`${project.name}Editor`, platform, "Development", `-Project=${project.path}`, "-WaitMutex"], { at: script.at, timeoutMs: 1_800_000 });
      const errors = cppErrors(host, output);
      if (exitCode === 0) return { text: `Built ${project.name}Editor with Unreal Engine ${project.version}.`, data: { built: true, version: project.version } };
      const head = errors.length ? `${errors.length} C++ error${errors.length === 1 ? "" : "s"} (exit ${exitCode}):\n${errors.join("\n")}` : `The build stopped with exit ${exitCode}:\n${tail(output, 30)}`;
      return { text: head, data: { built: false, version: project.version, exitCode, errors, output: output.slice(-8000) } };
    },
  },
  {
    name: "open",
    summary: "Open the project in its Unreal Editor",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const project = await uproject(host);
      const editor = await forProject(host, "editor", project);
      await host.run("editor", [project.path], { at: editor.at, background: true });
      return `Opened ${project.file} in Unreal Engine ${project.version}.`;
    },
  },
  {
    name: "mcp",
    summary: "Check the Unreal Editor's MCP server and say how to connect an agent to it",
    description:
      "The Unreal Editor (5.8 or later) can run an MCP server that lets agents look at and change levels and actors. This checks whether it answers on this computer and gives the commands that add it to Claude Code or Codex; the agent then uses its tools directly. The server has no password, so it only listens on this computer.",
    risk: "read",
    input: { type: "object", properties: { port: { type: "integer", minimum: 1, maximum: 65535, default: 8000, description: "The port the Editor's server listens on" } } },
    async run(input, host) {
      const url = `http://127.0.0.1:${input.port ?? 8000}/mcp`;
      // A POST, which the server answers and closes (a GET would open an event stream that doesn't end); without a
      // session it refuses, and any answer means it's running.
      const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      const answers = await host.fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: ping }).then(
        () => true,
        () => false,
      );
      const connect = `To connect an agent:\n  Claude Code: claude mcp add --transport http unreal ${url}\n  Codex: add to ~/.codex/config.toml:\n    [mcp_servers.unreal]\n    url = "${url}"`;
      return {
        text: answers ? `The Unreal Editor's MCP server answers at ${url}.\n${connect}` : `Nothing answers at ${url}. ${MCP_STEPS}\n${connect}`,
        data: { url, running: answers },
      };
    },
  },
];
