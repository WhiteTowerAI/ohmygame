// The Bilibili mini game plugin's entries, with Bilibili's own mini game command line, bili-sgame-cli (installed by
// the person). It keeps its own sign-in, made once in a terminal (`bili-sgame-cli login` asks for the account's uid,
// the mini game's appId and its secret-token), so no key is kept here. It works on the folder it's started in: a mini
// game whose game.json names its appId and version, the project itself or an engine's build (--folder).

import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

const SIGN_IN = "Sign in once in a terminal: bili-sgame-cli login (it asks for your Bilibili uid, the mini game's appId and its secret-token from the mini game open platform).";
const MISSING = "There's no bili-sgame-cli on this computer. Install it with npm install -g bili-sgame-cli, then sign in once in a terminal: bili-sgame-cli login.";

const text = (bytes) => new TextDecoder().decode(bytes);
const join = (folder, file) => (folder === "." ? file : `${folder}/${file}`);

/** The mini game: the folder named, else the project; its game.json gives the appId and version. */
async function miniGame(host, folder) {
  const place = (folder ?? ".").replace(/^\.\/|\/$/g, "") || ".";
  const config = await host
    .read(join(place, "game.json"))
    .then((bytes) => JSON.parse(text(bytes)))
    .catch(() => undefined);
  if (!config) throw new Error(`There's no Bilibili mini game ${place === "." ? "in the project" : `in ${place}/`}: no game.json. Pass the mini game's folder with --folder; a web build isn't a mini game.`);
  const missing = ["appId", "version"].filter((key) => typeof config[key] !== "string" || !config[key]);
  if (missing.length) throw new Error(`${join(place, "game.json")} has no ${missing.join(" or ")}: Bilibili takes both from there.`);
  return { folder: place, appId: config.appId, version: config.version };
}

const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");
/** Its own lines, whole: the description it echoes can't pass for one. */
const SIGNED_OUT = /^(?:未找到 uid=\S+ appId=\S+ 的登录凭证|\[cli console\]\|1\|构建失败: 登录已失效)/m;
const LINK = /^\[cli console\]\|2\|(https:\/\/[^|\s]+)\|$/m;
const FAILED = /^\[cli console\]\|1\|([^|\n]*)\|$/m;

/**
 * The PATH bili-sgame-cli needs: its build runs `npm install` and `node` in a shell, and an app started from the Dock
 * has only the system's folders. npm is beside the CLI's global install (<prefix>/lib/node_modules → <prefix>/bin);
 * OhMyGame's own Node answers for `node` when there's none there. Windows gives apps the person's whole PATH.
 */
function searchPath(at, node) {
  if (process.platform === "win32") return undefined;
  const modules = at.lastIndexOf("/lib/node_modules/");
  const bin = modules >= 0 ? `${at.slice(0, modules)}/bin` : path.dirname(at);
  return [bin, ...(node ? [path.dirname(node)] : []), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

/**
 * One upload at a time on this computer, for every project: bili-sgame-cli builds in its own installation's folder and
 * empties it when it's done. A lock in the plugin's data, taken as stale after the longest upload.
 */
async function oneAtATime(host, work) {
  const lock = path.join(host.data, "upload.lock");
  const started = Date.now();
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const since = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => 0);
      if (since > TIMEOUT_MS) await rm(lock, { recursive: true, force: true });
      else if (Date.now() - started > TIMEOUT_MS) throw new Error("Another Bilibili upload has been running for a long time; try again when it's done.");
      else {
        host.progress("Waiting for another Bilibili upload to finish");
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

const TIMEOUT_MS = 1_200_000;

/**
 * Runs bili-sgame-cli in the mini game's folder, with OhMyGame's own Node (its launcher looks for `node` on the PATH);
 * a Windows wrapper (.cmd) found on the PATH runs as it is.
 */
async function bili(host, folder, args) {
  const at = await host.which("bili");
  if (!at) throw new Error(MISSING);
  const node = await host.which("node");
  const PATH = searchPath(at, node);
  const options = { timeoutMs: TIMEOUT_MS, ...(folder === "." ? {} : { cwd: folder }), ...(PATH ? { env: { PATH } } : {}) };
  const { output } = /\.(cmd|bat|exe|ps1)$/i.test(at) ? await host.run("bili", args, options) : await host.run("node", [at, ...args], options);
  if (SIGNED_OUT.test(output)) throw new Error(SIGN_IN);
  return output;
}

const folderInput = { type: "string", minLength: 1, description: "The mini game's folder in the project, when it isn't the project itself" };

export default [
  {
    name: "status",
    summary: "Say whether bili-sgame-cli is here and which mini game the project has",
    risk: "read",
    async run(_input, host) {
      const at = await host.which("bili");
      const tool = at ? `bili-sgame-cli: ${at}\nIt needs you signed in once in a terminal: bili-sgame-cli login.` : MISSING;
      if (!host.project) return { text: tool, data: { bili: at ?? null } };
      const game = await miniGame(host).catch((error) => error);
      if (game instanceof Error) return { text: `${tool}\n${game.message}`, data: { bili: at ?? null } };
      return { text: `${tool}\nMini game in the project, appId ${game.appId}, version ${game.version}.`, data: { bili: at ?? null, appId: game.appId, version: game.version } };
    },
  },
  {
    name: "upload",
    summary: "Upload the mini game to Bilibili as a development version, with a link to test it",
    description:
      "Compiles and uploads the mini game in --folder (or the project) as a development version, the version in its game.json, and returns the link to test it on a phone (as the uploading account). --playable uploads it as a playable ad game. Needs bili-sgame-cli signed in for the uid and the game.json's appId. Submitting it for review and releasing it are done on the Bilibili mini game open platform. Confirm the uid, version and description with the person first; check an upload whose outcome is unknown there before trying again.",
    risk: "public",
    scope: "project",
    positional: ["uid"],
    input: {
      type: "object",
      properties: {
        uid: { type: "string", pattern: "^\\d+$", description: "The Bilibili account's uid the CLI is signed in with" },
        description: { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\r\\n]*$", description: "What changed, one line, shown on the open platform" },
        folder: folderInput,
        playable: { type: "boolean", default: false, description: "A playable ad game (试玩小游戏)" },
      },
      required: ["uid"],
    },
    async run(input, host) {
      const game = await miniGame(host, input.folder);
      host.progress(`Uploading ${game.version} to Bilibili`);
      const output = await oneAtATime(host, () => bili(host, game.folder, ["upload", input.uid, input.description ?? `Version ${game.version}`, ...(input.playable ? ["--playable", "1"] : [])]));
      // It exits 0 whatever happened, and says how it went in lines of its own: |2| the test link, |1| what failed.
      const link = LINK.exec(output)?.[1];
      if (!link) throw new Error(`The upload didn't go through:\n${FAILED.exec(output)?.[1]?.trim() ?? tail(output)}`);
      return { text: `Uploaded ${game.version} for appId ${game.appId}. Test it on your phone: ${link}`, data: { version: game.version, appId: game.appId, link } };
    },
  },
];
