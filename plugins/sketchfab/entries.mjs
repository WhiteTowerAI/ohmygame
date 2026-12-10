// Sketchfab for OhMyGame: downloadable 3D models under licenses that allow commercial use and changes (CC0, CC BY and
// CC BY-SA), with `omg sketchfab search|add` and a project panel. Searching and thumbnails need no account; downloading
// a model needs the person's Sketchfab API token, which only goes to api.sketchfab.com. OhMyGame's sign-in with
// Sketchfab is left out: its OAuth app was never registered.

const API = "https://api.sketchfab.com/v3";
const TOKEN = { Authorization: "Token {{secret:apiToken}}" };
/** What host.fetch reads at most. */
const MAX_BYTES = 100 * 1024 * 1024;
const PER_LICENSE = 8;

/** The licenses it searches and adds, by Sketchfab's slug: each allows commercial use and changes. Sketchfab searches one at a time. */
const LICENSES = {
  by: { uid: "322a749bcfa841b29dff1e8a1bb74b0b", name: "CC BY" },
  cc0: { uid: "7c23a1ba438d4306920229c12afcb5f9", name: "CC0" },
  "by-sa": { uid: "b9ddc40b93e34cdca1fc152f39b9f375", name: "CC BY-SA" },
};
const LICENSE_BY_UID = new Map(Object.values(LICENSES).map((license) => [license.uid, license]));
/** Each collection and its Sketchfab category. */
const COLLECTIONS = {
  all: undefined,
  characters: "characters-creatures",
  animals: "animals-pets",
  vehicles: "cars-vehicles",
  weapons: "weapons-military",
  nature: "nature-plants",
  buildings: "architecture",
  furniture: "furniture-home",
  food: "food-drink",
  tech: "science-technology",
};
const UID = /^[0-9a-f]{32}$/;

const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);
const https = (value) => (typeof value === "string" && value.startsWith("https://") && value.length <= 2000 ? value : undefined);

function licenseOf(model) {
  const license = model?.license;
  const uid = license?.uid ?? /\/licenses\/([0-9a-f]{32})\/?$/.exec(String(license?.uri ?? ""))?.[1];
  return LICENSE_BY_UID.get(String(uid ?? "")) ?? (Object.hasOwn(LICENSES, String(license?.slug)) ? LICENSES[license.slug] : undefined);
}

/** Who made it, its license and its page. */
function credit(model) {
  const author = text(model?.user?.displayName, 200) ?? text(model?.user?.username, 200);
  const url = https(model?.viewerUrl);
  const license = licenseOf(model);
  return { ...(author ? { author } : {}), ...(license ? { license: license.name } : {}), ...(url ? { url } : {}) };
}

/** The smallest thumbnail at least 400 pixels wide, or the largest there is. */
function thumbnailOf(model) {
  const images = (Array.isArray(model?.thumbnails?.images) ? model.thumbnails.images : []).filter((image) => https(image?.url) && Number.isInteger(image.width)).sort((a, b) => a.width - b.width);
  return (images.find((image) => image.width >= 400) ?? images.at(-1))?.url;
}

/** A search result, or undefined for one it can't add: another license, age-restricted, or no GLB small enough. */
function item(model) {
  if (!UID.test(String(model?.uid)) || !licenseOf(model) || model.isAgeRestricted === true) return undefined;
  const archives = model.archives;
  if (archives && typeof archives === "object") {
    const size = archives.glb?.size;
    if (!archives.glb || (Number.isFinite(size) && size > MAX_BYTES)) return undefined;
  }
  const thumbnail = thumbnailOf(model);
  return { id: model.uid, name: text(model.name, 200) ?? "Untitled", media: "3d", ...(thumbnail ? { thumbnail } : {}), ...credit(model) };
}

/** A file name from the title and short id, without characters a file name can't hold. */
function fileName(title, id) {
  const base = String(title ?? "").replace(/[\p{Cc}/\\:*?"<>|]+/gu, " ").replace(/\s+/g, " ").trim().replace(/\.+$/, "").slice(0, 110);
  const tag = String(id ?? "").slice(0, 8);
  return `${base || "sketchfab"}${tag ? `-${tag}` : ""}.glb`;
}

/** Where each license's results go on: a Sketchfab cursor, or null once it has no more. */
function readCursor(cursor) {
  let value;
  try {
    value = JSON.parse(Buffer.from(String(cursor), "base64url").toString());
  } catch {
    value = undefined;
  }
  const valid = value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([license, next]) => Object.hasOwn(LICENSES, license) && (next === null || (typeof next === "string" && /^[\w-]{1,64}$/.test(next))));
  if (!valid) throw new Error("That isn't a Sketchfab page this plugin gave");
  return value;
}
const writeCursor = (cursors) => Buffer.from(JSON.stringify(cursors)).toString("base64url");

/** Asks the Data API, with the person's token when `token` is true. */
async function call(host, url, token = false) {
  let response;
  try {
    response = await host.fetch(url, { headers: token ? TOKEN : {}, signal: host.signal });
  } catch (cause) {
    if (host.signal.aborted) throw cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(message.startsWith("Couldn't reach ") ? message : `Could not reach Sketchfab (${message})`);
  }
  if (response.status === 429) throw new Error("Sketchfab is limiting requests. Try again later.");
  if (token && (response.status === 401 || response.status === 403)) throw new Error("Sketchfab didn't accept the API token. Copy it again from sketchfab.com/settings/password and run omg plugin config sketchfab apiToken <token>.");
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    const said = text(body?.detail ?? body?.error, 300);
    throw new Error(`Sketchfab answered ${response.status}${said ? `: ${said}` : ""}`);
  }
  return response.json();
}

export default [
  {
    name: "search",
    summary: "Search Sketchfab's downloadable CC0, CC BY and CC BY-SA 3D models",
    description: "Nothing typed shows the most liked. Add one with omg sketchfab add <id>, which needs a Sketchfab API token.",
    risk: "read",
    positional: ["query"],
    input: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200, default: "" },
        collection: { enum: Object.keys(COLLECTIONS), default: "all" },
        cursor: { type: "string", maxLength: 2000, description: "The next page, as the last answer gave it" },
      },
    },
    run: async (input, host) => {
      const category = COLLECTIONS[input.collection];
      const cursors = input.cursor ? readCursor(input.cursor) : Object.fromEntries(Object.keys(LICENSES).map((license) => [license, ""]));
      const licenses = Object.keys(LICENSES).filter((license) => typeof cursors[license] === "string");
      const words = String(input.query ?? "").trim();
      const pages = await Promise.all(
        licenses.map(async (license) => {
          const params = new URLSearchParams({ type: "models", downloadable: "true", license, count: String(PER_LICENSE) });
          if (cursors[license]) params.set("cursor", cursors[license]);
          // Browsing shows the most liked first; a search, the best matches.
          if (words) params.set("q", words.slice(0, 200));
          else params.set("sort_by", "-likeCount");
          if (category) params.set("categories", category);
          const body = await call(host, `${API}/search?${params}`);
          const next = body?.cursors?.next;
          return { license, results: Array.isArray(body?.results) ? body.results : [], next: typeof next === "string" && next ? next : null };
        }),
      );
      // One of each license in turn, so no license fills the page alone.
      const items = [];
      const seen = new Set();
      for (let index = 0; index < PER_LICENSE * 2; index++)
        for (const page of pages) {
          const found = page.results[index] && item(page.results[index]);
          if (found && !seen.has(found.id)) {
            seen.add(found.id);
            items.push(found);
          }
        }
      const nexts = Object.fromEntries(Object.keys(LICENSES).map((license) => [license, pages.find((page) => page.license === license)?.next ?? null]));
      const more = Object.values(nexts).some((next) => next !== null);
      const lines = items.map((found) => `${found.id}  ${found.name}${found.author ? `, by ${found.author}` : ""}, ${found.license}`);
      return { text: lines.join("\n") || "No models match", data: { items, ...(more ? { next: writeCursor(nexts) } : {}) } };
    },
  },
  {
    name: "add",
    summary: "Download a Sketchfab 3D model as GLB into the project, with its credit in CREDITS.md",
    description: "Needs the Sketchfab API token (omg plugin config sketchfab apiToken <token>). Saves CC0, CC BY or CC BY-SA models as GLB and records required attribution in CREDITS.md.",
    risk: "write",
    scope: "project",
    positional: ["id"],
    input: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^[0-9a-f]{32}$", description: "From omg sketchfab search" },
        saveAs: { type: "string", description: "Where in the project, e.g. assets/tree.glb; saved to project assets when omitted" },
      },
      required: ["id"],
    },
    run: async (input, host) => {
      const model = await call(host, `${API}/models/${input.id}`);
      const name = text(model?.name, 200) ?? input.id;
      const license = licenseOf(model);
      if (!license) throw new Error(`${name} is under ${text(model?.license?.label, 100) ?? "a license"} this plugin doesn't add: only CC0, CC BY and CC BY-SA, which allow commercial use and changes`);
      if (model.isDownloadable !== true) throw new Error(`${name}'s author doesn't allow downloading it`);
      host.progress(`Asking Sketchfab for ${name}`);
      const download = await call(host, `${API}/models/${input.id}/download`, true);
      const glb = download?.glb;
      const source = https(glb?.url);
      if (!source) throw new Error(`Sketchfab has no GLB download for ${name}`);
      if (Number.isFinite(glb.size) && glb.size > MAX_BYTES) throw new Error(`${name} is larger than 100 MB`);
      host.progress(`Downloading ${name}`);
      // The download address is signed for a while; it goes without the token.
      const response = await host.fetch(source, { signal: host.signal });
      if (!response.ok) throw new Error(`Sketchfab's download of ${name} answered ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.subarray(0, 4).toString("latin1") !== "glTF") throw new Error("Sketchfab's download isn't a GLB file");
      const credited = credit(model);
      const savedName = fileName(model.name, input.id);
      const options = { credit: { source: "Sketchfab", ...credited } };
      const file = input.saveAs ? await host.write(input.saveAs, bytes, options) : await host.save(savedName, bytes, options);
      const note =
        license.name === "CC0"
          ? "License: CC0."
          : `Credit: ${credited.author ?? "unnamed author"}, ${license.name}${credited.url ? `, ${credited.url}` : ""}. Added to CREDITS.md; show these credits in the game.`;
      return { text: `Added ${name} at ${file}.\n${note}`, data: { file, name: savedName, ...credited }, files: [file] };
    },
  },
];
