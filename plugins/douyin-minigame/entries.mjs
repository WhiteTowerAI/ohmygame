// The Douyin mini game plugin's entries, as the OhMyGame app's plugin asked its agent to work (skills/douyin-minigame),
// done here instead, with Douyin's own mini game command line `tmg` (tt-minigame-ide-cli, installed by the person):
// it keeps its own sign-in, made once in a terminal (`tmg login` asks for a phone number and a code), so no key is
// kept anywhere. A mini game is a folder with project.config.json and game.json: the project itself, or what an engine
// builds for Douyin (Cocos Creator's build/bytedance-mini-game). A web build isn't one.

import { rm } from "node:fs/promises";
import path from "node:path";

/** Each preview's own QR code, so two at once can't take each other's. */
const qrFile = () => `.ohmygame/build/douyin-preview-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.png`;
/** Where a mini game is looked for when none is named: the project, then Cocos Creator's Douyin build. */
const PLACES = [".", "build/bytedance-mini-game"];
const TEST_APPID = "testappid";
const SIGN_IN = "Sign in to Douyin's developer platform once in a terminal: tmg login (it asks for your phone number and a code).";

const text = (bytes) => new TextDecoder().decode(bytes);
const exists = (host, file) => host.read(file).then(() => true, () => false);
const join = (folder, file) => (folder === "." ? file : `${folder}/${file}`);

/** The mini game: the folder named, else the first place that has one. */
async function miniGame(host, folder) {
  const places = folder ? [folder.replace(/^\.\/|\/$/g, "") || "."] : PLACES;
  for (const place of places) {
    const config = await host.read(join(place, "project.config.json")).then((bytes) => JSON.parse(text(bytes)), () => undefined);
    if (!config) continue;
    if (!(await exists(host, join(place, "game.json")))) throw new Error(`${place === "." ? "The project" : `${place}/`} has no game.json: it's a mini app, not a mini game.`);
    return { folder: place, at: place === "." ? host.project : `${host.project}/${place}`, appid: typeof config.appid === "string" ? config.appid : "" };
  }
  throw new Error(
    folder
      ? `There's no project.config.json in ${folder}.`
      : "There's no Douyin mini game here: no project.config.json in the project or build/bytedance-mini-game/. Build one with the engine's Douyin target first (Cocos Creator: omg cocos-creator build --platform bytedance-mini-game), or pass --folder. A web build isn't a mini game.",
  );
}

const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");
const signedOut = (output) => /未登录|请先登录|重新登录|not logged in/i.test(output);

async function requireTmg(host) {
  const at = await host.which("tmg");
  if (!at) throw new Error("There's no tmg on this computer. Install it with npm install -g tt-minigame-ide-cli, then sign in once in a terminal: tmg login.");
  return at;
}

/**
 * Runs tmg with OhMyGame's own Node: its launcher looks for `node` on the PATH, which an app started from the Dock
 * hasn't got. A Windows wrapper (.cmd) found on the PATH runs as it is. Its own words when it fails.
 */
async function tmg(host, args, found) {
  const at = found ?? (await requireTmg(host));
  const { exitCode, output } = /\.(cmd|bat|exe|ps1)$/i.test(at) ? await host.run("tmg", args, { timeoutMs: 900_000 }) : await host.run("node", [at, ...args], { timeoutMs: 900_000 });
  if (signedOut(output)) throw new Error(SIGN_IN);
  if (exitCode !== 0) throw new Error(`tmg failed (exit ${exitCode}):\n${tail(output)}`);
  return output;
}

const folderInput = { type: "string", minLength: 1, description: "The mini game's folder in the project, when it isn't the project or build/bytedance-mini-game" };

export default [
  {
    name: "status",
    summary: "Say whether Douyin's tmg is here and which mini game the project has",
    risk: "read",
    async run(_input, host) {
      const at = await host.which("tmg");
      const tool = at ? `tmg: ${at}\n${SIGN_IN.replace("Sign in", "It needs you signed in")}` : "No tmg on this computer. Install it with npm install -g tt-minigame-ide-cli, then sign in once: tmg login.";
      if (!host.project) return { text: tool, data: { tmg: at ?? null } };
      const game = await miniGame(host).catch((error) => error);
      if (game instanceof Error) return { text: `${tool}\n${game.message}`, data: { tmg: at ?? null } };
      const appid = game.appid.toLowerCase() === TEST_APPID ? "the test AppID (it can preview, not upload)" : game.appid ? `AppID ${game.appid}` : "no AppID";
      return { text: `${tool}\nMini game in ${game.folder === "." ? "the project" : `${game.folder}/`}, ${appid}.`, data: { tmg: at ?? null, folder: game.folder, appid: game.appid } };
    },
  },
  {
    name: "preview",
    summary: "Make a QR code to try the mini game in Douyin",
    description: "Uploads the mini game for a preview and writes a QR code image to scan with Douyin, as the account tmg is signed in with. Rebuild the mini game first when it comes from an engine.",
    risk: "write",
    scope: "project",
    input: { type: "object", properties: { folder: folderInput } },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      const executable = await requireTmg(host);
      // tmg says a failed preview and still exits 0: only the image tells.
      const qr = qrFile();
      // Empty, which makes its folder; tmg's image fills it.
      await host.write(qr, "");
      host.progress("Uploading the mini game for a preview");
      try {
        const output = await tmg(host, ["preview", game.at, "--output", `${host.project}/${qr}`], executable);
        if (!(await host.read(qr).then((bytes) => bytes.byteLength, () => 0))) throw new Error(`tmg made no QR code:\n${tail(output)}`);
        return { text: `Scan ${qr} with Douyin to play it.`, data: { qr } };
      } catch (cause) {
        await rm(path.join(host.project, qr), { force: true }).catch(() => {});
        throw cause;
      }
    },
  },
  {
    name: "upload",
    summary: "Upload the mini game to Douyin's developer platform",
    description:
      "Needs tmg signed in with an account that may upload for the AppID. The upload becomes a test version on the developer platform (developer.open-douyin.com); submitting it for review and releasing it are done there. Confirm the AppID, version and description with the person first; check an upload whose outcome is unknown there before trying again.",
    risk: "public",
    scope: "project",
    positional: ["release"],
    input: {
      type: "object",
      properties: {
        folder: folderInput,
        release: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$", description: "The version number, major.minor.patch, such as 1.0.3" },
        description: { type: "string", minLength: 1, maxLength: 200, description: "What changed, shown on the developer platform" },
      },
      required: ["release"],
    },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      if (!game.appid || game.appid.toLowerCase() === TEST_APPID) throw new Error(`${join(game.folder, "project.config.json")} has ${game.appid ? "the test AppID" : "no AppID"}, which can't upload. Put the mini game's AppID there (for an engine's build, in its Douyin build settings) first.`);
      host.progress(`Uploading ${input.release} to Douyin`);
      const output = await tmg(host, ["upload", game.at, "--app-version", input.release, "--app-changelog", input.description ?? `Version ${input.release}`]);
      // A failed upload exits 0 too: only tmg's own success line counts.
      if (!/Upload success/i.test(output)) throw new Error(`The upload didn't go through:\n${tail(output)}`);
      return { text: `Uploaded ${input.release} for AppID ${game.appid}. Submit it for review on the developer platform (developer.open-douyin.com).`, data: { version: input.release, appid: game.appid } };
    },
  },
];
