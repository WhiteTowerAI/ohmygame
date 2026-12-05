// Stands in for the old OhMyGame daemon in tests: the same start-up contract,
// `/external-mcp` with sessions, roots and jobs, and `POST /projects`.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { writePicture } from "../../packages/engine/src/image/cutout.ts";
import { CANVAS_TOOLS, canvasEdit, generateCanvasMedia } from "./fake-legacy-canvas.ts";

/** What the fake "generates": a blue square on magenta, 32×32. */
function sprite() {
  const data = new Uint8Array(32 * 32 * 4);
  for (let pixel = 0; pixel < 32 * 32; pixel++) {
    const [x, y] = [pixel % 32, Math.floor(pixel / 32)];
    data.set(x >= 8 && x < 24 && y >= 8 && y < 24 ? [30, 60, 220, 255] : [255, 0, 255, 255], pixel * 4);
  }
  return { width: 32, height: 32, data };
}

const port = Number(process.env.DAEMON_PORT);
const appToken = process.env.OHMYGAME_DAEMON_TOKEN!;
const data = process.env.OHMYGAME_DATA_DIR!;
const mcpToken = randomUUID();
const url = `http://127.0.0.1:${port}`;
// Tests read this to see what the daemon was asked to do.
const calls = path.join(data, "calls.log");
const note = (line: string) => appendFileSync(calls, `${line}\n`);

const TOOLS = [
  { name: "list_projects", description: "List OhMyGame projects.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "list_background_removal_models", description: "List available background removal models.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "generate_audio", description: "Generate a sound.", inputSchema: { type: "object", properties: { prompt: { type: "string" }, kind: { type: "string" } }, additionalProperties: false } },
  { name: "generate_3d_asset", description: "Generate a 3D model.", inputSchema: { type: "object", properties: { prompt: { type: "string" } }, additionalProperties: false } },
  { name: "get_job", description: "Report a job.", inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] } },
  { name: "wait_job", description: "Wait for a job.", inputSchema: { type: "object", properties: { jobId: { type: "string" }, timeoutSeconds: { type: "integer" } }, required: ["jobId"] } },
  { name: "cancel_job", description: "Cancel a job.", inputSchema: { type: "object", properties: { jobId: { type: "string" } }, required: ["jobId"] } },
  {
    name: "generate_image",
    description: "Generate an image with the configured provider. Saves it in the project.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1 },
        aspectRatio: { anyOf: [{ const: "1:1" }, { const: "16:9" }] },
        imageModel: { type: "object", properties: { provider: { type: "string" }, model: { type: "string" } } },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  { name: "inspect_media_models", description: "Inspect the effective generation model.", inputSchema: { type: "object", properties: { media: { type: "string" }, kind: { type: "string" }, model: { type: "object" }, alternatives: { type: "boolean" } }, required: ["media"] } },
  { name: "asset_search", description: "Search asset sources.", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "web_fetch", description: "Fetch a page.", inputSchema: { type: "object", properties: { url: { type: "string" } } } },
  { name: "game_use", description: "Play the game in the desktop app.", inputSchema: { type: "object", properties: {} } },
  { name: "mystery_tool", description: "Something new in the old app. Works like generate_image.", inputSchema: { type: "object", properties: {} } },
  ...CANVAS_TOOLS,
];

interface Project { id: string; name: string; type: string; workspacePath: string }
const projects: Project[] = [];
const sessions = new Map<string, { projectId?: string }>();
const jobs = new Map<string, { status: "running" | "succeeded" | "cancelled"; done: Promise<void>; text: string }>();

const text = (value: string, isError = false) => ({ content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) });

async function body(request: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

function projectAt(location: string): Project | undefined {
  let real: string;
  try {
    real = realpathSync(location);
  } catch {
    return undefined;
  }
  return projects.find((project) => real === project.workspacePath || real.startsWith(`${project.workspacePath}${path.sep}`));
}

async function settle(id: string, waitMs: number) {
  const job = jobs.get(id)!;
  if (job.status === "running") await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, waitMs))]);
  if (job.status === "running") return text(`generate_image is still running as job ${id}. Call wait_job with {"jobId":"${id}"} to wait for the result.`);
  if (job.status === "cancelled") return text(`Job ${id} was cancelled`, true);
  return { ...text(job.text), structuredContent: { files: ["assets/slow.png"] } };
}

async function call(session: { projectId?: string }, name: string, args: Record<string, unknown>) {
  note(`${name} ${JSON.stringify(args)}`);
  if (name === "list_projects") return text(JSON.stringify({ projects }));
  if (name === "wait_job") return settle(String(args.jobId), Math.min(Number(args.timeoutSeconds ?? 45), 45) * 1000);
  if (name === "get_job") return settle(String(args.jobId), 0);
  if (name === "cancel_job") {
    const job = jobs.get(String(args.jobId));
    if (job?.status === "running") job.status = "cancelled";
    return settle(String(args.jobId), 0);
  }
  const project = projects.find((candidate) => candidate.id === session.projectId);
  if (!project) return text("No OhMyGame project is selected. Work in a project folder, or call list_projects and open_project.", true);
  // Project tools in the real app, like most.
  if (name === "list_background_removal_models") return text("[]");
  if (name === "canvas_edit" || name === "generate_canvas_media") {
    const done = name === "canvas_edit" ? canvasEdit(project.workspacePath, args) : await generateCanvasMedia(project.workspacePath, args);
    return text(done.text, done.isError);
  }
  if (name === "inspect_media_models") {
    // Images run on Codex Image (the local Codex CLI), audio on a paid provider; one account model is free.
    const models = [
      { provider: "codex-cli", id: "codex-image", name: "Codex Image" },
      { provider: "elevenlabs", id: "sound-effects", name: "Sound Effects" },
      { provider: "ohmygame", id: "flux", name: "Flux · Free" },
    ];
    const effective = models[args.media === "audio" ? 1 : 0];
    const asked = args.model as { provider: string; id: string } | undefined;
    // With alternatives, the image models the canvas can pick, with their sizes as the real tool gives them.
    const alternatives =
      args.alternatives && args.media === "image"
        ? {
            models: [
              { provider: "fake", id: "fake-image", name: "Fake Image", acceptsResolution: true, acceptsAspectRatio: true, aspectRatiosByResolution: { "1K": ["1:1", "16:9", "9:16"], "2K": ["1:1"] } },
              { provider: "fake", id: "fake-image-pro", name: "Fake Image Pro", acceptsResolution: false, acceptsAspectRatio: true, aspectRatios: ["1:1", "3:2", "2:3"] },
            ],
          }
        : {};
    return text(JSON.stringify({ effective, ...(asked ? { model: models.find((model) => model.provider === asked.provider && model.id === asked.id) ?? null } : {}), ...alternatives }));
  }
  if (name === "web_fetch") return text(`Tool web_fetch is not available for project ${project.name} (web-game). Turn on web access in OhMyGame.`, true);
  if (name === "generate_image") {
    const prompt = String(args.prompt);
    if (prompt.includes("fail")) return text("The provider refused the prompt", true);
    if (!prompt.includes("slow")) {
      // Like the real tool: the file is in the project, the text names it.
      mkdirSync(path.join(project.workspacePath, "assets"), { recursive: true });
      await writePicture(path.join(project.workspacePath, "assets", "image.png"), sprite());
      return { ...text(`Generated image saved to assets/image.png in ${project.name}`), structuredContent: { files: ["assets/image.png"], prompt } };
    }
    const id = randomUUID();
    const ms = Number(/slow(\d+)/.exec(prompt)?.[1] ?? 1500);
    const job = { status: "running" as const, done: Promise.resolve(), text: `Saved assets/slow.png in ${project.name}` } as { status: "running" | "succeeded" | "cancelled"; done: Promise<void>; text: string };
    job.done = new Promise((resolve) => setTimeout(() => {
      if (job.status === "running") job.status = "succeeded";
      resolve();
    }, ms));
    jobs.set(id, job);
    // The real daemon holds the call 45 s; this one answers at once.
    return settle(id, 0);
  }
  return text(`${name} ran`);
}

const server = createServer(async (request, response) => {
  const send = (status: number, value?: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(value === undefined ? "" : JSON.stringify(value));
  };
  const route = `${request.method} ${request.url}`;
  if (route === "POST /external-mcp") {
    if (request.headers.authorization !== `Bearer ${mcpToken}`) return send(401, { error: "Unauthorized" });
    const message = (await body(request)) as { id?: number; method: string; params?: Record<string, unknown> };
    let sessionId = request.headers["mcp-session-id"] as string | undefined;
    if (message.method === "initialize") {
      sessionId = randomUUID();
      sessions.set(sessionId, {});
    }
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) return send(404, { error: "Session not found; initialize again" });
    const roots = request.headers["x-ohmygame-roots"];
    if (typeof roots === "string") for (const root of JSON.parse(roots) as string[]) {
      const project = projectAt(root);
      if (project) {
        session.projectId = project.id;
        break;
      }
    }
    if (message.id === undefined) return send(202, undefined, { "mcp-session-id": sessionId! });
    const result =
      message.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : message.method === "tools/list" ? { tools: TOOLS }
      : message.method === "tools/call" ? await call(session, String(message.params?.name), (message.params?.arguments ?? {}) as Record<string, unknown>)
      : undefined;
    if (!result) return send(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }, { "mcp-session-id": sessionId! });
    return send(200, { jsonrpc: "2.0", id: message.id, result }, { "mcp-session-id": sessionId! });
  }
  // Like the real daemon, even /health needs the app's token.
  if (request.headers.authorization !== `Bearer ${appToken}`) return send(401, { error: "Unauthorized" });
  if (route === "GET /health") return send(200, { status: "ok" });
  if (route === "PUT /settings/external-agents") {
    const directory = path.join(data, "external-mcp");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "tools.json"), JSON.stringify({ version: 1, contractVersion: 1, tools: TOOLS }));
    writeFileSync(path.join(directory, "endpoint.json"), JSON.stringify({ version: 1, url: `${url}/external-mcp`, token: mcpToken, contractVersion: 1, pid: process.pid }));
    return send(200, { enabled: true });
  }
  if (route === "POST /projects") {
    const input = (await body(request)) as { name: string; type: string; workspacePath: string };
    const workspacePath = realpathSync(input.workspacePath);
    const existing = projects.find((project) => project.workspacePath === workspacePath);
    if (existing) return send(200, existing);
    const project = { id: randomUUID(), name: input.name, type: input.type, workspacePath };
    projects.push(project);
    note(`POST /projects ${workspacePath}`);
    // The real app names the type in a folder that has no project file yet.
    if (!existsSync(path.join(workspacePath, "ohmygame.json"))) writeFileSync(path.join(workspacePath, "ohmygame.json"), `${JSON.stringify({ type: "general" })}\n`);
    return send(201, project);
  }
  send(404, { error: "Not found" });
});

const startDelay = Number(process.env.FAKE_LEGACY_START_MS ?? 0);
setTimeout(() => server.listen(port, "127.0.0.1"), startDelay);
note(`started ${process.pid}`);
process.on("disconnect", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
