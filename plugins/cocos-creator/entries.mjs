// The Cocos Creator plugin's entries, as the OhMyGame app's Cocos plugin asked its agent to work (skills/cocos-creator),
// done here instead: the Creator of the project's version (package.json's creator.version; Cocos Dashboard installs
// each version in its own folder), command-line builds for any platform Creator builds for, the editor for the
// person, and the web build the preview plays. Creator itself is started by the engine (`host.run`, the "cocos"
// program in omg-plugin.json). Creator's command line still needs a desktop session (it opens no window).

const WEB_FOLDER = ".ohmygame/build/web";
const LOG_FILE = ".ohmygame/build/cocos-build.log";
const VERSION = /\b(\d+\.\d+\.\d+)\b/;
const CREATOR_3 = /^3\./;
/**
 * Creator's exit codes for --build: 36 built, 32 bad parameters, 34 the build failed (its log says why). 3.0–3.2 add
 * 300, which an exit status cut to a byte makes 80 and 76.
 */
const BUILT = [36, 336, 80];
const BAD_PARAMETERS = [32, 332, 76];

const text = (bytes) => new TextDecoder().decode(bytes);

/** The Creator version the project names (package.json's creator.version). */
async function projectVersion(host) {
  const file = await host.read("package.json").then(text, () => undefined);
  let version;
  try {
    version = JSON.parse(file ?? "")?.creator?.version;
  } catch {
    version = undefined;
  }
  if (typeof version !== "string" || !version) throw new Error("This isn't a Cocos Creator project: its package.json names no creator.version. Make one with Cocos Dashboard, or run this in the project's folder.");
  return version;
}

/** Every Creator found, with its version from the Dashboard's folder name. */
async function editors(host) {
  return ((await host.which("cocos", { all: true })) ?? []).map((at) => ({ at, version: at.split(/[\\/]/).map((part) => VERSION.exec(part)?.[1]).find(Boolean) }));
}

/** The Creator of the project's version; another one would migrate the project, so it's never picked for it. */
async function editorFor(host) {
  const version = await projectVersion(host);
  if (!CREATOR_3.test(version)) {
    throw new Error(`This project uses Cocos ${version} (package.json creator.version), while the cocos-creator plugin is for Cocos Creator 3.x projects.`);
  }
  const found = await editors(host);
  const editor = found.find((each) => each.version === version);
  if (editor) return editor;
  const have = found.map((each) => each.version ?? each.at);
  throw new Error(
    `This project needs Cocos Creator ${version}${have.length ? `; this computer has ${have.join(", ")}` : ", and there's no Cocos Creator on this computer"}. Install it with Cocos Dashboard (cocos.com/creator-download).` +
      (have.length ? "\nOpening the project in another version migrates it; do that in Cocos Dashboard if you mean to." : ""),
  );
}

/** The lines of a build log that say what failed, once each. */
function errors(log) {
  const found = [];
  for (const line of log.split("\n")) {
    const trimmed = line.trim();
    if (!/\berror\b|\[error\]|failed/i.test(trimmed) || /^\s*at\s/.test(line) || found.includes(trimmed)) continue;
    found.push(trimmed);
  }
  return found.slice(0, 30);
}

const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");

/** Builds with Creator's command line; the build log goes to LOG_FILE, read back for what failed. */
async function build(host, editor, options) {
  const parameters = [`platform=${options.platform}`, `debug=${options.debug ? "true" : "false"}`, `logDest=${host.project}/${LOG_FILE}`, ...(options.buildPath ? [`buildPath=${options.buildPath}`] : []), ...(options.outputName ? [`outputName=${options.outputName}`] : []), ...(options.config ? [`configPath=${options.config}`] : [])];
  // Emptied first, so an old log isn't read as this build's.
  await host.write(LOG_FILE, "");
  host.progress(`Building ${options.platform} with Cocos Creator ${editor.version}`);
  const { exitCode, output } = await host.run("cocos", ["--project", host.project, "--build", parameters.join(";")], { at: editor.at, timeoutMs: 1_800_000 });
  if (BUILT.includes(exitCode)) return;
  const log = await host.read(LOG_FILE).then(text, () => "");
  const both = [log.trim(), output.trim()].filter(Boolean).join("\n");
  const said = errors(both);
  const why = BAD_PARAMETERS.includes(exitCode) ? "Creator didn't accept the build's parameters" : `the build failed (exit ${exitCode})`;
  throw new Error(`Cocos Creator ${editor.version}: ${why}.\n${said.length ? said.join("\n") : tail(both, 30)}`);
}

export default [
  {
    name: "status",
    summary: "Say which Cocos Creator the project needs and which ones this computer has",
    risk: "read",
    async run(_input, host) {
      const found = await editors(host);
      const have = found.length ? found.map((each) => `Cocos Creator ${each.version ?? "(version unknown)"}: ${each.at}`).join("\n") : "No Cocos Creator on this computer. Install one with Cocos Dashboard (cocos.com/creator-download).";
      if (!host.project) return { text: have, data: { editors: found } };
      const version = await projectVersion(host).catch(() => undefined);
      if (!version) return { text: `${have}\nThis folder isn't a Cocos Creator project (its package.json names no creator.version).`, data: { editors: found } };
      if (!CREATOR_3.test(version)) {
        return {
          text: `This project uses Cocos ${version} (package.json creator.version); cocos-creator is for Cocos Creator 3.x projects.\n${have}`,
          data: { needs: version, unsupported: true, editors: found },
        };
      }
      const editor = found.find((each) => each.version === version);
      const line = editor ? `The project needs Cocos Creator ${version}: found.` : `The project needs Cocos Creator ${version}, which isn't here. Install it with Cocos Dashboard.`;
      return { text: `${line}\n${have}`, data: { needs: version, ...(editor ? { editor: editor.at } : {}), editors: found } };
    },
  },
  {
    name: "build",
    summary: "Build the project for a platform with its Cocos Creator, and report what failed",
    description:
      "Runs the project's Creator version from the command line (no window, but it needs a desktop session) and builds for --platform: web-mobile (the default), web-desktop, wechatgame (WeChat mini game), bytedance-mini-game (Douyin mini game), or any other platform Creator's Build panel lists. The output goes to build/<platform>/ unless the config says otherwise. For a mini game, export the platform's settings from Creator's Build panel (Export) into a JSON file in the project and pass it as --config, so the AppID and options come with it. When editing a Cocos project: keep each asset's .meta file with it (its UUID is how scenes and prefabs refer to it), never edit library/, temp/ or build/, and use the engine APIs of the project's version. A successful build proves packaging only: play the result.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        platform: { type: "string", pattern: "^[a-z0-9-]+$", default: "web-mobile", description: "Creator's platform id: web-mobile, web-desktop, wechatgame, bytedance-mini-game, …" },
        config: { type: "string", minLength: 1, description: "A build configuration exported from Creator's Build panel, a path in the project" },
        debug: { type: "boolean", default: false, description: "A debug build: unminified, with source maps" },
      },
    },
    async run(input, host) {
      const editor = await editorFor(host);
      const platform = input.platform ?? "web-mobile";
      const config = input.config ? `${host.project}/${input.config.replace(/^\.\//, "")}` : undefined;
      if (input.config && !(await host.read(input.config).then(() => true, () => false))) throw new Error(`There's no ${input.config} in the project. Export the build settings from Creator's Build panel first.`);
      await build(host, editor, { platform, debug: input.debug === true, ...(config ? { config } : {}) });
      return { text: `Built ${platform} with Cocos Creator ${editor.version}${config ? ` (${input.config})` : ""}.`, data: { platform, version: editor.version } };
    },
  },
  {
    name: "export",
    summary: "Build the web version the preview, omg play and omg share publish use",
    description: `Builds web-mobile (debug, quicker) into ${WEB_FOLDER}/ with the project's Creator version. The preview, \`omg play\` and \`omg share publish\` run this by themselves when the project changed.`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const editor = await editorFor(host);
      await build(host, editor, { platform: "web-mobile", debug: true, buildPath: `${host.project}/.ohmygame/build`, outputName: "web" });
      if (!(await host.read(`${WEB_FOLDER}/index.html`).then(() => true, () => false))) throw new Error(`Cocos Creator ${editor.version} said it built, but ${WEB_FOLDER}/index.html isn't there.`);
      return { text: `Built the web version with Cocos Creator ${editor.version} into ${WEB_FOLDER}/.`, data: { folder: WEB_FOLDER, version: editor.version } };
    },
  },
  {
    name: "open",
    summary: "Open the project in its Cocos Creator",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const editor = await editorFor(host);
      await host.run("cocos", ["--project", host.project], { at: editor.at, background: true });
      return `Opened the project in Cocos Creator ${editor.version}.`;
    },
  },
];
