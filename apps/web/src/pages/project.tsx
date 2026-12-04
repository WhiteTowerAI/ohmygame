// One project: the game itself, its last playtest, and beside it a chat with a coding agent, its assets and files.
import { Button, Spinner, Tabs, TabsContent, TabsList, TabsTrigger } from "@pawkit/ui";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { navigate } from "../app.tsx";
import { ago, fileUrl, isLocal, listProjects, pageSettled, type Project as ProjectInfo, projectClient, useGenerating, useNow } from "../engine.ts";
import { Chat } from "./chat.tsx";
import { Bar } from "./parts.tsx";

// With its popover and QR code, after the first screen, as the account is (H3), or at once when clicked before.
let shareClicked!: () => void;
const clicked = new Promise<void>((resolve) => (shareClicked = resolve));
const Share = lazy(async () => {
  await Promise.race([pageSettled, clicked]);
  return { default: (await import("./share.tsx")).Share };
});
// React Flow and the canvas load when the canvas is first opened.
const Canvas = lazy(async () => ({ default: (await import("./canvas.tsx")).Canvas }));
/** A phone looks at the canvas and runs nodes; moving and connecting them wants a pointer. */
const narrow = () => window.matchMedia("(max-width: 700px)").matches;

interface Playtest {
  at: string;
  screenshots: string[];
  title?: string;
  errors?: string[];
  console?: string[];
  failedRequests?: string[];
  state?: unknown;
  stoppedAt?: string;
  incomplete?: boolean;
}

interface Asset {
  path: string;
  kind: "image" | "audio" | "video" | "model";
  size: number;
  inGame: boolean;
}

interface ProjectFile {
  path: string;
  size: number;
}

export function Project({ name, paid }: { name: string; paid: Set<string> }) {
  const [project, setProject] = useState<ProjectInfo | null>();

  useEffect(() => {
    void listProjects().then(
      (projects) => setProject(projects.find((candidate) => candidate.name === name && !candidate.missing) ?? null),
      () => {},
    );
  }, [name]);

  if (project === undefined) return null;
  return (
    <div className="mx-auto max-w-[1400px] px-8 pb-12 max-[700px]:px-4">
      {project ? (
        <Loaded project={project} paid={paid} />
      ) : (
        <>
          <Bar>
            <Crumb name={name} />
            <div className="flex-1" />
          </Bar>
          <p className="mt-[120px] text-center text-[13px] text-fg-2">No project called {name} here.</p>
        </>
      )}
    </div>
  );
}

function Crumb({ name }: { name: string }) {
  return (
    <div className="min-w-0 truncate text-fg-2">
      <a
        href="/"
        aria-label="Projects"
        className="hover:text-fg"
        onClick={(event) => {
          event.preventDefault();
          navigate("/");
        }}
      >
        {/* On a phone the top bar has no room for the word: the game's name matters more. */}
        <span className="max-[700px]:hidden">Projects</span>
        <span className="hidden pr-1 max-[700px]:inline">‹</span>
      </a>
      <span className="max-[700px]:hidden">{" / "}</span>
      <b className="font-semibold text-fg">{name}</b>
    </div>
  );
}

function Loaded({ project, paid }: { project: ProjectInfo; paid: Set<string> }) {
  const client = useMemo(() => projectClient(project.root), [project.root]);
  const [preview, setPreview] = useState<string>();
  const [playtest, setPlaytest] = useState<Playtest | null>();
  const [playing, setPlaying] = useState(false);
  const [playError, setPlayError] = useState<string>();
  const [assets, setAssets] = useState<Asset[]>();
  const [files, setFiles] = useState<ProjectFile[]>();
  const [failed, setFailed] = useState<string>();
  const fail = useCallback((cause: unknown) => setFailed(cause instanceof Error ? cause.message : String(cause)), []);

  const loadPlaytest = useCallback(
    () =>
      client
        .run("playtest_list", { limit: 1 })
        .then((result) => setPlaytest((result.data as { playtests: Playtest[] }).playtests[0] ?? null))
        .catch(fail),
    [client, fail],
  );
  const loadContents = useCallback(() => {
    void client
      .run("project_assets", {})
      .then((result) => setAssets((result.data as { assets: Asset[] }).assets))
      .catch(fail);
    void client
      .run("project_files", {})
      .then((result) => setFiles((result.data as { files: ProjectFile[] }).files))
      .catch(fail);
  }, [client, fail]);
  const jobs = useGenerating(paid, project.root, loadContents);

  useEffect(() => {
    void client
      .run("preview", {})
      .then((result) => {
        const { url, lanUrl } = result.data as { url: string; lanUrl?: string };
        // A paired phone can't reach this computer's 127.0.0.1.
        setPreview(isLocal() ? url : (lanUrl ?? url));
      })
      .catch(fail);
    void loadPlaytest();
    loadContents();
  }, [client, loadPlaytest, loadContents, fail]);

  const [shareWanted, setShareWanted] = useState(false);
  const [view, setView] = useState<"game" | "canvas">("game");
  const [canvasOpened, setCanvasOpened] = useState(false);

  const playtestNow = async () => {
    setPlaying(true);
    setPlayError(undefined);
    try {
      // Without knowing the controls: watch it for two seconds.
      await client.run("play", { step: ["shot", "wait 1000", "shot", "wait 1000"] });
      await loadPlaytest();
    } catch (cause) {
      setPlayError(cause instanceof Error ? cause.message : String(cause));
    }
    setPlaying(false);
  };

  return (
    <>
      <Bar>
        <Crumb name={project.name} />
        <div className="flex-1" />
        {preview && (
          <Button variant="ghost" size="sm" asChild className="max-[700px]:hidden">
            <a href={preview} target="_blank" rel="noreferrer">
              Open in browser
            </a>
          </Button>
        )}
        <Suspense
          fallback={
            <Button variant="secondary" onClick={() => (setShareWanted(true), shareClicked())}>
              Share
            </Button>
          }
        >
          <Share client={client} openAtFirst={shareWanted} />
        </Suspense>
        <Button variant="primary" loading={playing} onClick={playtestNow}>
          Playtest
        </Button>
      </Bar>
      {failed && <p className="mb-3 text-[13px] text-danger">{failed}</p>}
      <div className="grid grid-cols-[minmax(0,1fr)_380px] items-start gap-6 max-[900px]:grid-cols-1">
        <div>
          <Tabs
            value={view}
            onValueChange={(value) => {
              setView(value as "game" | "canvas");
              if (value === "canvas") setCanvasOpened(true);
            }}
          >
            <TabsList variant="pill" className="mb-2.5">
              <TabsTrigger value="game">Game</TabsTrigger>
              <TabsTrigger value="canvas">Canvas</TabsTrigger>
            </TabsList>
          </Tabs>
          {/* Hidden, not unmounted: the game keeps running and the canvas keeps its place. */}
          <div className={view === "game" ? undefined : "hidden"}>
            <div className="aspect-[16/10] overflow-hidden rounded-[10px] bg-black outline -outline-offset-1 outline-hairline">
              {preview && <iframe src={preview} title={project.name} className="size-full border-0" allow="autoplay; fullscreen; gamepad" />}
            </div>
            <Report root={project.root} playtest={playtest} error={playError} playing={playing} />
          </div>
          {canvasOpened && (
            <div className={view === "canvas" ? "h-[calc(100vh-126px)] min-h-[440px] max-[900px]:h-[70vh]" : "hidden"}>
              <Suspense fallback={<Spinner className="m-6" />}>
                <Canvas client={client} root={project.root} phone={narrow()} />
              </Suspense>
            </div>
          )}
        </div>
        {/* As tall as the window beside the game, so the chat's field stays in view; below it on a phone. */}
        <div className="flex h-[calc(100vh-84px)] min-h-[480px] flex-col rounded-[10px] bg-surface p-3 min-[901px]:sticky min-[901px]:top-3 max-[900px]:h-[75vh]">
          <Tabs defaultValue="chat" className="flex min-h-0 flex-1 flex-col">
            <TabsList variant="pill" className="mb-3 w-full [&>*]:flex-1">
              <TabsTrigger value="chat">Chat</TabsTrigger>
              <TabsTrigger value="assets">Assets</TabsTrigger>
              <TabsTrigger value="files">Files</TabsTrigger>
            </TabsList>
            {/* Kept while on another tab: the chat keeps following, and what was typed stays. */}
            <TabsContent value="chat" forceMount className="flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
              <Chat client={client} root={project.root} />
            </TabsContent>
            <TabsContent value="assets" className="min-h-0 flex-1 overflow-y-auto">
              {jobs.map((job) => (
                <Job key={job.id} subject={job.subject ?? job.progress?.message ?? "Generating"} startedAt={job.startedAt} />
              ))}
              <Assets root={project.root} assets={assets} />
            </TabsContent>
            <TabsContent value="files" className="min-h-0 flex-1 overflow-y-auto">
              <Files root={project.root} files={files} />
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </>
  );
}

function Report({ root, playtest, error, playing }: { root: string; playtest: Playtest | null | undefined; error?: string; playing: boolean }) {
  if (playtest === undefined) return null;
  if (!playtest)
    return <p className="mt-4 text-[13px] text-fg-2">{error ?? (playing ? "Playing…" : "Not played yet.")}</p>;
  const problems = [...(playtest.errors ?? []), ...(playtest.failedRequests ?? []), ...(playtest.console ?? []).filter((line) => line.startsWith("error"))];
  const status = playtest.incomplete
    ? { text: "Did not finish", className: "text-fg-2" }
    : playtest.stoppedAt
      ? { text: "Stopped early", className: "text-danger" }
      : problems.length
        ? { text: `${problems.length} error${problems.length === 1 ? "" : "s"}`, className: "text-danger" }
        : { text: "No errors", className: "text-success" };
  return (
    <section className="mt-4">
      <div className="mb-2.5 flex items-center gap-3">
        <b className="font-semibold">Last playtest</b>
        <span className={`text-[13px] ${status.className}`}>{status.text}</span>
        <div className="flex-1" />
        <span className="text-[13px] text-fg-2">{playing ? "Playing…" : ago(playtest.at)}</span>
      </div>
      {error && <p className="mb-2.5 text-[13px] text-danger">{error}</p>}
      <div className="grid grid-cols-4 gap-2 max-[700px]:grid-cols-2">
        {playtest.screenshots.slice(-4).map((shot) => (
          <a key={shot} href={fileUrl(root, shot)} target="_blank" rel="noreferrer" className="block aspect-[16/10] overflow-hidden rounded-lg bg-black outline -outline-offset-1 outline-hairline">
            <img src={fileUrl(root, shot)} alt="" className="size-full object-cover" />
          </a>
        ))}
      </div>
      {(playtest.stoppedAt || problems.length > 0) && (
        <ul className="mt-2.5 space-y-1 font-mono text-[12.5px] text-danger">
          {playtest.stoppedAt && <li>Stopped at {playtest.stoppedAt}</li>}
          {problems.slice(0, 5).map((problem, index) => (
            <li key={index} className="truncate" title={problem}>
              {problem}
            </li>
          ))}
        </ul>
      )}
      {playtest.state !== undefined && <p className="mt-2.5 font-mono text-[12.5px] text-fg-2">{describeState(playtest.state)}</p>}
    </section>
  );
}

/** score: 300 · lives: 3 · player: {"x":12} */
function describeState(state: unknown): string {
  if (!state || typeof state !== "object" || Array.isArray(state)) return JSON.stringify(state);
  return Object.entries(state)
    .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`)
    .join(" · ");
}

function Job({ subject, startedAt }: { subject: string; startedAt: string }) {
  const seconds = Math.max(0, Math.floor((useNow(true) - Date.parse(startedAt)) / 1000));
  return (
    <div className="flex min-h-11 items-center gap-2.5 text-[13px]">
      <Spinner className="size-3.5" />
      <div className="min-w-0 flex-1 truncate" title={subject}>
        {subject}
      </div>
      <div className="text-fg-2 tabular-nums">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </div>
    </div>
  );
}

function Assets({ root, assets }: { root: string; assets: Asset[] | undefined }) {
  if (!assets) return null;
  if (!assets.length) return <p className="py-6 text-center text-[13px] text-fg-2">No pictures, sounds or models yet.</p>;
  const group = (title: string, inGame: boolean) => {
    const items = assets.filter((asset) => asset.inGame === inGame);
    if (!items.length) return null;
    return (
      <>
        <div className="mt-4 mb-1.5 text-[13px] text-fg-2 first:mt-0">{title}</div>
        <div className="grid grid-cols-3 gap-2">
          {items.map((asset) => (
            <a key={asset.path} href={fileUrl(root, asset.path)} target="_blank" rel="noreferrer" className="block min-w-0" title={asset.path}>
              <div className="checker grid aspect-square place-items-center overflow-hidden rounded-lg">
                {asset.kind === "image" ? (
                  <img src={fileUrl(root, asset.path)} alt="" className="size-4/5 object-contain" />
                ) : (
                  <span className="text-[12px] text-fg-2 capitalize">{asset.kind}</span>
                )}
              </div>
              <div className="mt-1 truncate text-[12px] text-fg-2">{inGame ? asset.path : asset.path.slice(asset.path.lastIndexOf("/") + 1)}</div>
            </a>
          ))}
        </div>
      </>
    );
  };
  return (
    <>
      {group("In the game", true)}
      {group("Generated", false)}
    </>
  );
}

interface Folder {
  folders: Map<string, Folder>;
  files: ProjectFile[];
}

function Files({ root, files }: { root: string; files: ProjectFile[] | undefined }) {
  const tree = useMemo(() => {
    const top: Folder = { folders: new Map(), files: [] };
    for (const file of files ?? []) {
      const parts = file.path.split("/");
      let folder = top;
      for (const part of parts.slice(0, -1)) {
        if (!folder.folders.has(part)) folder.folders.set(part, { folders: new Map(), files: [] });
        folder = folder.folders.get(part)!;
      }
      folder.files.push(file);
    }
    return top;
  }, [files]);
  if (!files) return null;
  if (!files.length) return <p className="py-6 text-center text-[13px] text-fg-2">No files yet.</p>;
  return (
    <ul className="text-[13px]">
      <FolderRows root={root} folder={tree} depth={0} />
    </ul>
  );
}

function FolderRows({ root, folder, depth }: { root: string; folder: Folder; depth: number }) {
  const indent = { paddingLeft: depth * 14 + 6 };
  return (
    <>
      {[...folder.folders].map(([name, inner]) => (
        <li key={name}>
          <div className="flex h-7 items-center text-fg-2" style={indent}>
            {name}/
          </div>
          <ul>
            <FolderRows root={root} folder={inner} depth={depth + 1} />
          </ul>
        </li>
      ))}
      {folder.files.map((file) => (
        <li key={file.path}>
          <a href={fileUrl(root, file.path)} target="_blank" rel="noreferrer" className="flex h-7 items-center gap-3 rounded-md pr-1.5 hover:bg-fill" style={indent}>
            <span className="min-w-0 flex-1 truncate">{file.path.slice(file.path.lastIndexOf("/") + 1)}</span>
            <span className="text-[12px] text-fg-3 tabular-nums">{size(file.size)}</span>
          </a>
        </li>
      ))}
    </>
  );
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
