// The WeChat mini game plugin's entries, as the OhMyGame app's plugin asked its agent to work (skills/wechat-minigame),
// done here instead, with WeChat DevTools' own command line: the person signs in there with their WeChat, so no upload
// key is kept anywhere. A mini game is a folder with project.config.json (compileType "game") and game.json: the
// project itself, or what an engine builds for WeChat (Cocos Creator's build/wechatgame). A web build isn't one.

const BUILD = ".ohmygame/build";
const QR_FILE = `${BUILD}/wechat-preview.png`;
const INFO_FILE = `${BUILD}/wechat-info.json`;
/** Where a mini game is looked for when none is named: the project, then Cocos Creator's WeChat build. */
const PLACES = [".", "build/wechatgame"];
const TEST_APPID = "touristappid";
const DOWNLOAD = "developers.weixin.qq.com/minigame/dev/devtools/download.html";

const text = (bytes) => new TextDecoder().decode(bytes);
const readJson = (host, file) =>
  host
    .read(file)
    .then((bytes) => JSON.parse(text(bytes)))
    .catch(() => undefined);
const join = (folder, file) => (folder === "." ? file : `${folder}/${file}`);
const absolute = (host, folder) => (folder === "." ? host.project : `${host.project}/${folder}`);

/** The mini game: the folder named, else the first place that has one. */
async function miniGame(host, folder) {
  const places = folder ? [folder.replace(/^\.\/|\/$/g, "") || "."] : PLACES;
  for (const place of places) {
    const config = await readJson(host, join(place, "project.config.json"));
    if (!config) continue;
    // compileType says which it is; without one, a game.json does.
    const game = config.compileType ? config.compileType === "game" : await host.read(join(place, "game.json")).then(() => true, () => false);
    if (!game) throw new Error(`${join(place, "project.config.json")} is a mini program's, not a mini game's (its compileType isn't "game").`);
    return { folder: place, at: absolute(host, place), appid: typeof config.appid === "string" ? config.appid : "", name: typeof config.projectname === "string" ? config.projectname : "" };
  }
  throw new Error(
    folder
      ? `There's no project.config.json in ${folder}.`
      : "There's no WeChat mini game here: no project.config.json in the project or build/wechatgame/. Build one with the engine's WeChat target first (Cocos Creator: omg cocos-creator build --platform wechatgame), or pass --folder. A web build isn't a mini game.",
  );
}

const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");

/** Runs DevTools' command line; its own words when it fails, with what to do for the usual two. */
async function devtools(host, args, timeoutMs) {
  const { exitCode, output } = await host.run("devtools", [...args, "--lang", "en"], { timeoutMs });
  if (exitCode === 0) return output;
  if (/service port|服务端口/i.test(output)) throw new Error("Turn on WeChat DevTools' service port first: Settings › Security › Service port. Then try again.");
  if (/not log(ged)? ?in|login|未登录|重新登录/i.test(output)) throw new Error("Sign in to WeChat DevTools first: omg wechat-minigame open, then scan the code it shows with WeChat.");
  throw new Error(`WeChat DevTools failed (exit ${exitCode}):\n${tail(output)}`);
}

/** The package's size from DevTools' info file, as a phrase, when it says. */
async function size(host) {
  const total = (await readJson(host, INFO_FILE))?.size?.total;
  return typeof total === "number" ? ` (package ${Math.round(total / 1024)} KB)` : "";
}

const folderInput = { type: "string", minLength: 1, description: "The mini game's folder in the project, when it isn't the project or build/wechatgame" };

export default [
  {
    name: "status",
    summary: "Say whether WeChat DevTools is here and which mini game the project has",
    risk: "read",
    async run(_input, host) {
      const at = await host.which("devtools");
      const tools = at ? `WeChat DevTools: ${at}` : `No WeChat DevTools on this computer. Download it from ${DOWNLOAD}.`;
      if (!host.project) return { text: tools, data: { devtools: at ?? null } };
      const game = await miniGame(host).catch((error) => error);
      if (game instanceof Error) return { text: `${tools}\n${game.message}`, data: { devtools: at ?? null } };
      const appid = game.appid === TEST_APPID ? "the test AppID (it can preview, not upload)" : game.appid ? `AppID ${game.appid}` : "no AppID";
      return { text: `${tools}\nMini game${game.name ? ` ${game.name}` : ""} in ${game.folder === "." ? "the project" : `${game.folder}/`}, ${appid}.`, data: { devtools: at ?? null, folder: game.folder, appid: game.appid } };
    },
  },
  {
    name: "open",
    summary: "Open the mini game in WeChat DevTools, to sign in, play it in the simulator and debug",
    risk: "write",
    scope: "project",
    input: { type: "object", properties: { folder: folderInput } },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      await devtools(host, ["open", "--project", game.at], 120_000);
      return `Opened ${game.folder === "." ? "the project" : `${game.folder}/`} in WeChat DevTools.`;
    },
  },
  {
    name: "preview",
    summary: "Send the mini game to your own WeChat to try, or make a QR code for it",
    description:
      "Needs WeChat DevTools signed in (open shows its sign-in code). --on phone (the default) or pc sends it straight to the WeChat you signed in with; qr writes a QR code image to scan instead, for someone on the project's member list. Only those people can open a preview. Rebuild the mini game first when it comes from an engine.",
    risk: "write",
    scope: "project",
    input: { type: "object", properties: { folder: folderInput, on: { type: "string", enum: ["phone", "pc", "qr"], default: "phone", description: "Where it goes: your phone's WeChat, your computer's, or a QR code" } } },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      const on = input.on ?? "phone";
      await host.write(INFO_FILE, "");
      host.progress("Sending the mini game to WeChat");
      if (on === "qr") {
        await devtools(host, ["preview", "--project", game.at, "--qr-format", "image", "--qr-output", `${host.project}/${QR_FILE}`, "--info-output", `${host.project}/${INFO_FILE}`], 600_000);
        return { text: `Scan ${QR_FILE} with WeChat to play it${await size(host)}.`, data: { qr: QR_FILE } };
      }
      await devtools(host, ["auto-preview", "--project", game.at, "--auto-preview-type", on === "pc" ? "pc" : "mobile", "--info-output", `${host.project}/${INFO_FILE}`], 600_000);
      return `Sent to your ${on === "pc" ? "computer's" : "phone's"} WeChat${await size(host)}: it opens there.`;
    },
  },
  {
    name: "upload",
    summary: "Upload the mini game to WeChat as a development version",
    description:
      "Needs WeChat DevTools signed in with an account that may upload for the AppID. The upload becomes a development version in the WeChat admin (mp.weixin.qq.com › Management › Version management); making it the trial version, submitting it for review and releasing it are done there. Confirm the AppID, version and description with the person first; check an upload whose outcome is unknown there before trying again.",
    risk: "public",
    scope: "project",
    positional: ["release"],
    input: {
      type: "object",
      properties: {
        folder: folderInput,
        release: { type: "string", pattern: "^[0-9A-Za-z][0-9A-Za-z.+-]*$", description: "The version number, such as 1.0.3" },
        description: { type: "string", maxLength: 200, description: "What changed, shown in the WeChat admin" },
      },
      required: ["release"],
    },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      if (!game.appid || game.appid === TEST_APPID) throw new Error(`${join(game.folder, "project.config.json")} has ${game.appid ? "the test AppID" : "no AppID"}, which can't upload. Put the mini game's AppID there (for an engine's build, in its WeChat build settings) first.`);
      await host.write(INFO_FILE, "");
      host.progress(`Uploading ${input.release} to WeChat`);
      await devtools(host, ["upload", "--project", game.at, "--version", input.release, "--desc", input.description ?? `Version ${input.release}`, "--info-output", `${host.project}/${INFO_FILE}`], 900_000);
      return { text: `Uploaded ${input.release} for AppID ${game.appid}${await size(host)}. It's a development version: make it the trial version, or submit it for review, at mp.weixin.qq.com › Management › Version management.`, data: { version: input.release, appid: game.appid } };
    },
  },
];
