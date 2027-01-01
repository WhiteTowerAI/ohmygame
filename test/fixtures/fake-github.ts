// GitHub's device sign-in and the parts of its REST API `omg skill publish` and `omg plugin publish` use, in memory,
// on a local port, with release assets that download without signing in, as `omg plugin add owner/repo` reads
// them. Point OMG_GITHUB_API and OMG_GITHUB_LOGIN at `origin`. As OhMyGame's test/fake-github.ts.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRepo {
  full_name: string;
  default_branch: string;
  topics: string[];
  fork: boolean;
  private: boolean;
  html_url: string;
  head?: string;
  files: Map<string, Buffer>;
  /** Tag refs created via `POST /git/refs` or `POST /releases`, mapping tag name → commit SHA. */
  tags?: Map<string, string>;
  releases: { tag: string; name?: string; body?: string; commit?: string; draft?: boolean; assets: { id?: number; name: string; type: string; bytes: Buffer; state?: string }[] }[];
}

/**
 * `answers` are what the token endpoint says, one poll each; the last one repeats. Polls come every `interval`
 * seconds, at once by default.
 */
export async function startFakeGitHub(login = "Octo", answers: Record<string, unknown>[] = [{ access_token: "gho_valid" }], interval = 0, expiresIn = 900) {
  const repos = new Map<string, FakeRepo>();
  const starred = new Set<string>();
  const objects = new Map<string, unknown>();
  const treeModes = new Map<string, Map<string, string>>();
  let token = "gho_valid";
  // Right after an empty repository's first commit, GitHub still says it is empty.
  let settling = false;
  let next = 0;
  let nextAssetId = 100;
  const sha = () => (++next).toString(16).padStart(40, "0");
  const requests: string[] = [];
  const json = (status: number, data: unknown) => ({ status, data });

  const answer = (method: string, url: URL, body: any, authorization: string | undefined, raw: Buffer, type: string): { status: number; data: unknown } => {
    // Public: a release, and its assets, as anyone downloads them.
    const download = /^\/download\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && download) {
      const asset = repos.get(`${download[1]}/${download[2]}`.toLowerCase())?.releases.find((each) => each.tag === download[3])?.assets.find((each) => each.name === download[4]);
      return asset ? { status: 200, data: asset.bytes } : json(404, { message: "Not Found" });
    }
    const latest = /^\/repos\/([^/]+)\/([^/]+)\/releases\/(?:latest|tags\/(.+))$/.exec(url.pathname);
    if (method === "GET" && latest && !authorization) {
      const repo = repos.get(`${latest[1]}/${latest[2]}`.toLowerCase());
      const at =
        repo && !repo.private
          ? latest[3]
            ? repo.releases.findIndex((each) => !each.draft && each.tag === decodeURIComponent(latest[3]!))
            : repo.releases.findLastIndex((each) => !each.draft)
          : -1;
      return repo && at >= 0 ? json(200, release(repo, at)) : json(404, { message: "Not Found" });
    }
    if (url.pathname === "/login/device/code") return json(200, { device_code: "device", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: expiresIn, interval });
    if (url.pathname === "/login/oauth/access_token") return json(200, (answers.length > 1 ? answers.shift() : answers[0]) ?? { error: "expired_token" });
    if (authorization !== `Bearer ${token}`) return json(401, { message: "Bad credentials" });
    const route = `${method} ${url.pathname}`;
    if (route === "GET /user") return json(200, { login });
    const starring = /^\/user\/starred\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (method === "PUT" && starring) {
      starred.add(`${starring[1]}/${starring[2]}`.toLowerCase());
      return { status: 204, data: Buffer.alloc(0) };
    }
    if (route === "POST /user/repos") {
      const key = `${login}/${body.name}`.toLowerCase();
      if (repos.has(key)) return json(422, { message: "Repository creation failed.", errors: [{ resource: "Repository", code: "custom", field: "name", message: "name already exists on this account" }] });
      repos.set(key, { full_name: `${login}/${body.name}`, default_branch: "main", topics: [], fork: false, private: body.private, html_url: `https://github.com/${login}/${body.name}`, files: new Map(), releases: [] });
      return json(201, view(repos.get(key)!));
    }
    const uploading = /^\/uploads\/repos\/([^/]+)\/([^/]+)\/releases\/(\d+)\/assets$/.exec(url.pathname);
    if (method === "POST" && uploading) {
      const target = repos.get(`${uploading[1]}/${uploading[2]}`.toLowerCase())?.releases[Number(uploading[3])];
      const name = url.searchParams.get("name");
      if (!target || !name) return json(404, { message: "Not Found" });
      if (target.assets.some((asset) => asset.name === name)) return json(422, { message: "Validation Failed", errors: [{ resource: "ReleaseAsset", code: "already_exists", field: "name" }] });
      target.assets.push({ id: ++nextAssetId, name, type, bytes: raw, state: "uploaded" });
      return json(201, { id: nextAssetId, name, size: raw.length, content_type: type, state: "uploaded" });
    }
    const [, owner, name, ...rest] = url.pathname.split("/").slice(1);
    const repo = repos.get(`${owner}/${name}`.toLowerCase());
    if (!repo || repo.private) return json(404, { message: "Not Found" });
    const part = rest.join("/");
    if (route === `GET /repos/${owner}/${name}`) return json(200, view(repo));
    // Like GitHub, an empty repository answers any ref lookup with 409.
    if (method === "GET" && part.startsWith("git/ref/") && !repo.head) return json(409, { message: "Git Repository is empty." });
    if (part === `git/ref/heads/${repo.default_branch}`) return json(200, { object: { sha: repo.head } });
    if (method === "GET" && part.startsWith("git/ref/tags/")) {
      const tagName = decodeURIComponent(part.slice("git/ref/tags/".length));
      const directSha = repo.tags?.get(tagName);
      if (directSha) return json(200, { object: { type: "commit", sha: directSha } });
      const tagged = repo.releases.find((release) => !release.draft && release.tag === tagName);
      return tagged ? json(200, { object: { type: "commit", sha: tagged.commit ?? repo.head ?? "tagged" } }) : json(404, { message: "Not Found" });
    }
    if (method === "POST" && part === "git/refs") {
      const ref = String(body.ref ?? "");
      if (ref.startsWith("refs/tags/")) {
        const tagName = ref.slice("refs/tags/".length);
        repo.tags ??= new Map();
        const exists = repo.tags.has(tagName) || repo.releases.some((each) => !each.draft && each.tag === tagName);
        if (exists) return json(422, { message: "Reference already exists" });
        const targetSha = String(body.sha ?? repo.head ?? "tagged");
        repo.tags.set(tagName, targetSha);
        return json(201, { ref, object: { type: "commit", sha: targetSha } });
      }
    }
    if (part.startsWith("contents/")) {
      const file = decodeURIComponent(part.slice("contents/".length));
      if (method === "PUT") {
        repo.files = new Map([[file, Buffer.from(body.content, "base64")]]);
        repo.head = commitOf(repo.files);
        settling = true;
        return json(201, { commit: { sha: repo.head } });
      }
      const bytes = repo.files.get(file);
      return bytes ? json(200, { content: bytes.toString("base64") }) : json(404, { message: "Not Found" });
    }
    const made = (value: unknown) => {
      const key = sha();
      objects.set(key, value);
      return json(201, { sha: key });
    };
    if (settling && (part.startsWith("git/commits/") || part.startsWith("git/trees") || part === "git/blobs")) {
      settling = false;
      return json(409, { message: "Git Repository is empty." });
    }
    if (route.endsWith("/git/blobs")) return made(Buffer.from(body.content, "base64"));
    // A tree is the files it holds: its base tree's, then its own, by blob or as text.
    if (route.endsWith("/git/trees")) {
      const files = new Map(body.base_tree ? (objects.get(body.base_tree) as Map<string, Buffer>) : []);
      const modes = new Map(body.base_tree ? (treeModes.get(body.base_tree) ?? new Map<string, string>()) : []);
      for (const item of body.tree as { path: string; mode?: string; sha?: string | null; content?: string }[]) {
        if (item.sha === null) {
          files.delete(item.path);
          modes.delete(item.path);
        } else {
          files.set(item.path, item.content === undefined ? (objects.get(item.sha!) as Buffer) : Buffer.from(item.content, "utf8"));
          modes.set(item.path, item.mode ?? "100644");
        }
      }
      const created = made(files);
      treeModes.set((created.data as { sha: string }).sha, modes);
      return created;
    }
    if (method === "GET" && part.startsWith("git/trees/")) {
      const treeSha = part.slice("git/trees/".length);
      const modes = treeModes.get(treeSha);
      return json(200, {
        tree: [...(objects.get(treeSha) as Map<string, Buffer>)].map(([file, bytes]) => ({
          path: file,
          type: "blob",
          mode: modes?.get(file) ?? "100644",
          sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
        })),
      });
    }
    if (method === "GET" && part.startsWith("git/commits/")) return json(200, { tree: { sha: objects.get(part.slice("git/commits/".length)) } });
    if (route.endsWith("/git/commits")) return body.parents[0] === repo.head ? made(body.tree) : json(422, { message: "stale parent" });
    if (method === "PATCH" && part === `git/refs/heads/${repo.default_branch}`) {
      repo.files = new Map(objects.get(objects.get(body.sha) as string) as Map<string, Buffer>);
      repo.head = body.sha;
      return json(200, {});
    }
    if (method === "GET" && part === "releases") return json(200, repo.releases.map((_, index) => release(repo, index)));
    if (method === "GET" && part.startsWith("releases/tags/")) {
      const at = repo.releases.findIndex((each) => !each.draft && each.tag === decodeURIComponent(part.slice("releases/tags/".length)));
      return at >= 0 ? json(200, release(repo, at)) : json(404, { message: "Not Found" });
    }
    if (method === "GET" && part === "releases/latest") {
      const at = repo.releases.findLastIndex((each) => !each.draft);
      return at >= 0 ? json(200, release(repo, at)) : json(404, { message: "Not Found" });
    }
    if (method === "PUT" && part === "topics") {
      repo.topics = body.names;
      return json(200, { names: body.names });
    }
    if (method === "DELETE" && part.startsWith("releases/assets/")) {
      const assetId = Number(part.slice("releases/assets/".length));
      for (const rel of repo.releases) {
        const index = rel.assets.findIndex((asset) => asset.id === assetId);
        if (index >= 0) {
          rel.assets.splice(index, 1);
          return json(204, {});
        }
      }
      return json(404, { message: "Not Found" });
    }
    if (method === "PATCH" && /^releases\/\d+$/.test(part)) {
      const id = Number(part.slice("releases/".length));
      const target = repo.releases[id];
      if (!target) return json(404, { message: "Not Found" });
      if (typeof body.target_commitish === "string") target.commit = body.target_commitish;
      if (typeof body.name === "string") target.name = body.name;
      if (typeof body.body === "string") target.body = body.body;
      if (typeof body.draft === "boolean") target.draft = body.draft;
      return json(200, release(repo, id));
    }
    if (method === "POST" && part === "releases") {
      if (repo.releases.some((each) => each.tag === body.tag_name)) return json(422, { message: "Validation Failed", errors: [{ resource: "Release", code: "already_exists", field: "tag_name" }] });
      // Mirror GitHub: if the tag ref already exists, its commit wins over `target_commitish`.
      const existingTagSha = repo.tags?.get(body.tag_name);
      const effectiveCommit = existingTagSha ?? body.target_commitish;
      if (!body.draft && effectiveCommit) {
        repo.tags ??= new Map();
        if (!repo.tags.has(body.tag_name)) repo.tags.set(body.tag_name, effectiveCommit);
      }
      repo.releases.push({
        tag: body.tag_name,
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        ...(typeof body.body === "string" ? { body: body.body } : {}),
        commit: effectiveCommit,
        draft: body.draft === true,
        assets: [],
      });
      return json(201, release(repo, repo.releases.length - 1));
    }
    return json(500, { message: `Unexpected request: ${route}` });
  };

  const view = ({ files: _files, head: _head, releases: _releases, ...repo }: FakeRepo) => repo;
  /** A commit, made on GitHub, of these files. */
  function commitOf(files: Map<string, Buffer>): string {
    const tree = sha();
    objects.set(tree, new Map(files));
    const commit = sha();
    objects.set(commit, tree);
    return commit;
  }
  const release = (repo: FakeRepo, id: number) => ({
    id,
    tag_name: repo.releases[id]!.tag,
    ...(repo.releases[id]!.name !== undefined ? { name: repo.releases[id]!.name } : {}),
    ...(repo.releases[id]!.body !== undefined ? { body: repo.releases[id]!.body } : {}),
    ...(repo.releases[id]!.commit !== undefined ? { target_commitish: repo.releases[id]!.commit } : {}),
    draft: Boolean(repo.releases[id]!.draft),
    html_url: `${repo.html_url}/releases/tag/${repo.releases[id]!.tag}`,
    upload_url: `${origin}/uploads/repos/${repo.full_name}/releases/${id}/assets{?name,label}`,
    assets: repo.releases[id]!.assets.map((asset) => ({
      ...(asset.id !== undefined ? { id: asset.id } : {}),
      name: asset.name,
      size: asset.bytes.length,
      ...(asset.state ? { state: asset.state } : {}),
      browser_download_url: `${origin}/download/${repo.full_name}/${repo.releases[id]!.tag}/${encodeURIComponent(asset.name)}`,
    })),
  });

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url!, "http://github.test");
      const raw = Buffer.concat(chunks);
      const type = request.headers["content-type"] ?? "";
      const text = raw.toString("utf8");
      const body = type.startsWith("application/json") && text ? JSON.parse(text) : type.startsWith("application/x-www-form-urlencoded") || !type ? Object.fromEntries(new URLSearchParams(text)) : {};
      requests.push(`${request.method} ${url.pathname}`);
      const { status, data } = answer(request.method!, url, body, request.headers.authorization, raw, type);
      if (Buffer.isBuffer(data)) return void response.writeHead(status, { "content-type": "application/octet-stream" }).end(data);
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    repos,
    starred,
    requests,
    /** The token stops working, as when the person revokes the app. */
    revoke: () => {
      token = "revoked";
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
