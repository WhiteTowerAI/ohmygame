import { createHash } from "node:crypto";
import { vi } from "vitest";

/**
 * GitHub's device flow and the parts of its REST API publishing uses, in
 * memory: `answers` are what the token endpoint says, one poll each.
 */
export function fakeGitHub(login = "Octo", answers: Record<string, unknown>[] = [{ access_token: "gho_valid" }]) {
  type Repo = { full_name: string; default_branch: string; topics: string[]; fork: boolean; private: boolean; html_url: string;
    head?: string; files: Map<string, Buffer>; tags: Set<string>; releases: { tag: string; commit?: string; assets: { name: string; bytes: Buffer }[] }[] };
  const repos = new Map<string, Repo>();
  const objects = new Map<string, unknown>();
  let token = "gho_valid";
  let failUpload = false;
  let workflowFirst = false;
  // Right after an empty repository's first commit, GitHub still says it is empty.
  let settling = false;
  let next = 0;
  const sha = () => (++next).toString(16).padStart(40, "0");
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" && url.host === "api.github.com" ? JSON.parse(init.body) : init.body;
    if (url.href === "https://github.com/login/device/code") return Response.json({ device_code: "device", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    if (url.href === "https://github.com/login/oauth/access_token") {
      const answer = answers.shift() ?? { error: "expired_token" };
      return typeof answer.status === "number" ? new Response("Bad gateway", { status: answer.status }) : Response.json(answer);
    }
    if ((init.headers as Record<string, string>).authorization !== `Bearer ${token}`) return Response.json({ message: "Bad credentials" }, { status: 401 });
    if (url.host === "uploads.github.com") {
      if (failUpload) { failUpload = false; return Response.json({ message: "Server Error" }, { status: 502 }); }
      const [, owner, name, , id] = url.pathname.split("/").slice(1);
      const assets = repos.get(`${owner}/${name}`.toLowerCase())!.releases[Number(id)]!.assets;
      // The release workflow attached its package first.
      if (workflowFirst) {
        workflowFirst = false;
        assets.push({ name: url.searchParams.get("name")!, bytes: Buffer.from("from the workflow") });
        return Response.json({ message: "Validation Failed", errors: [{ resource: "ReleaseAsset", code: "already_exists", field: "name" }] }, { status: 422 });
      }
      assets.push({ name: url.searchParams.get("name")!, bytes: Buffer.from(body as Uint8Array) });
      return Response.json({}, { status: 201 });
    }
    const route = `${method} ${url.pathname}`;
    if (route === "GET /user") return Response.json({ login });
    if (route === "POST /user/repos") {
      const key = `${login}/${body.name}`.toLowerCase();
      if (repos.has(key)) return Response.json({ message: "Repository creation failed.", errors: [{ resource: "Repository", code: "custom", field: "name", message: "name already exists on this account" }] }, { status: 422 });
      repos.set(key, { full_name: `${login}/${body.name}`, default_branch: "main", topics: [], fork: false, private: body.private, html_url: `https://github.com/${login}/${body.name}`, files: new Map(), tags: new Set(), releases: [] });
      return Response.json(repos.get(key), { status: 201 });
    }
    const [, owner, name, ...rest] = url.pathname.split("/").slice(1);
    const repo = repos.get(`${owner}/${name}`.toLowerCase());
    if (!repo || repo.private) return Response.json({ message: "Not Found" }, { status: 404 });
    const part = rest.join("/");
    if (route === `GET /repos/${owner}/${name}`) return Response.json(repo);
    if (part === `git/ref/heads/${repo.default_branch}`) return repo.head ? Response.json({ object: { sha: repo.head } }) : Response.json({ message: "Git Repository is empty." }, { status: 409 });
    if (method === "GET" && part.startsWith("git/ref/tags/")) {
      const tagged = repo.releases.find((release) => release.tag === part.slice("git/ref/tags/".length));
      return tagged ? Response.json({ object: { sha: tagged.commit ?? "tagged" } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (part.startsWith("contents/")) {
      const file = part.slice("contents/".length);
      if (method === "PUT") {
        repo.files = new Map([[file, Buffer.from(body.content, "base64")]]);
        repo.head = commitOf(repo.files);
        settling = true;
        return Response.json({ commit: { sha: repo.head } }, { status: 201 });
      }
      const bytes = repo.files.get(file);
      return bytes ? Response.json({ content: bytes.toString("base64") }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    const made = (value: unknown) => { const key = sha(); objects.set(key, value); return Response.json({ sha: key }, { status: 201 }); };
    if (route.endsWith("/git/blobs")) {
      if (settling) { settling = false; return Response.json({ message: "Git Repository is empty." }, { status: 409 }); }
      return made(Buffer.from(body.content, "base64"));
    }
    // A tree is the files it holds: its base tree's, then its own.
    if (route.endsWith("/git/trees")) {
      const files = new Map(body.base_tree ? objects.get(body.base_tree) as Map<string, Buffer> : []);
      for (const item of body.tree as { path: string; sha: string | null }[])
        if (item.sha === null) files.delete(item.path);
        else files.set(item.path, objects.get(item.sha) as Buffer);
      return made(files);
    }
    if (method === "GET" && part.startsWith("git/trees/"))
      return Response.json({ tree: [...(objects.get(part.slice("git/trees/".length)) as Map<string, Buffer>)].map(([file, bytes]) => ({
        path: file, type: "blob", mode: "100644", sha: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") })) });
    if (method === "GET" && part.startsWith("git/commits/")) return Response.json({ tree: { sha: objects.get(part.slice("git/commits/".length)) } });
    if (route.endsWith("/git/commits")) return body.parents[0] === repo.head ? made(body.tree) : Response.json({ message: "stale parent" }, { status: 422 });
    if (method === "PATCH" && part === `git/refs/heads/${repo.default_branch}`) {
      repo.files = new Map(objects.get(objects.get(body.sha) as string) as Map<string, Buffer>);
      repo.head = body.sha;
      return Response.json({});
    }
    if (method === "GET" && part === "releases/latest")
      return repo.releases.length ? Response.json(release(owner!, name!, repo.releases.length - 1)) : Response.json({ message: "Not Found" }, { status: 404 });
    if (method === "GET" && part.startsWith("releases/tags/")) {
      const id = repo.releases.findIndex((release) => release.tag === part.slice("releases/tags/".length));
      return id < 0 ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(release(owner!, name!, id));
    }
    if (method === "PUT" && part === "topics") { repo.topics = body.names; return Response.json({ names: body.names }); }
    if (method === "POST" && part === "releases") {
      if (repo.tags.has(body.tag_name)) return Response.json({ message: "Validation Failed", errors: [{ resource: "Release", code: "already_exists", field: "tag_name" }] }, { status: 422 });
      repo.tags.add(body.tag_name);
      repo.releases.push({ tag: body.tag_name, commit: body.target_commitish, assets: [] });
      return Response.json(release(owner!, name!, repo.releases.length - 1), { status: 201 });
    }
    throw new Error(`Unexpected request: ${route}`);
  });
  /** A commit, made on GitHub, of these files. */
  function commitOf(files: Map<string, Buffer>): string {
    const tree = sha();
    objects.set(tree, new Map(files));
    const commit = sha();
    objects.set(commit, tree);
    return commit;
  }
  function release(owner: string, name: string, id: number) {
    const repo = repos.get(`${owner}/${name}`.toLowerCase())!;
    const { tag, assets } = repo.releases[id]!;
    return { tag_name: tag, upload_url: `https://uploads.github.com/repos/${owner}/${name}/releases/${id}/assets{?name,label}`, html_url: `${repo.html_url}/releases/tag/${tag}`, assets: assets.map((asset) => ({ name: asset.name })) };
  }
  return { fetch, repos, commitOf, revoke: () => { token = "revoked"; }, failNextUpload: () => { failUpload = true; }, workflowAttachesFirst: () => { workflowFirst = true; } };
}
