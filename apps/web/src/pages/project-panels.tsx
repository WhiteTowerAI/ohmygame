// The project page's Game, Playtest and Assets panels (project.tsx lays them out).
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { copyText } from "../clipboard.ts";
import { nativeGame, useNativeGame } from "../native-game.tsx";
import { ago, fileUrl, isLocal, listProjects, projectClient, useNow } from "../engine.ts";
import { within } from "../paths.ts";
import { t } from "../i18n.ts";
import { DangerCircle, Film, FolderOpen, Image, Running, Search, Spinner, X } from "../icons.ts";
import { publishProjects } from "../shell.tsx";
import { Button, CategoryMark, ContextMenu, Empty, IconButton, MediaTile, SearchInput, Tabs, useToast } from "../ui/index.ts";
import { SourceBrowser, SourceTabs, useAssetSources } from "./asset-sources.tsx";
import { type Playtest, type Asset, useOpenFile } from "./project.tsx";
import { size } from "./project-code.tsx";
import { GameIcon } from "../game-icon.tsx";

/** Sizes to try the game at, as a tablet or a phone sees it, in CSS pixels; "fit" fills the panel. */
export const GAME_SIZES = { fit: undefined, tablet: [768, 1024], mobile: [375, 667], landscape: [667, 375] } as const;
export type GameSize = keyof typeof GAME_SIZES;

/** `error`: the preview didn't start; `crash`: the game's first error since it loaded. Both can go to the chat's agent to fix (`onFix`). */
export function GamePanel({ title, preview, empty, reloads, size = "fit", error, onRetry, crash, onCrashClose, onFix, frame, picking, onMaker }: { title: string; preview?: string; empty: false | "empty" | "taptap-maker"; reloads: number; size?: GameSize; error?: string; onRetry: () => void; crash?: string; onCrashClose: () => void; onFix: (what: "start" | "crash", error: string) => void; frame: RefObject<HTMLIFrameElement | null>; picking: boolean; onMaker?: () => void }) {
  // As OhMyGame's empty preview: where the game will be, and how to get one. A TapTap Maker game runs in Maker's own
  // window, from the TapTap Maker plugin's panel; without the plugin, the Plugins page adds it.
  if (empty && !error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          {empty === "taptap-maker" ? (
            <Empty
              fill
              title={t("game.makerTitle")}
              description={t(onMaker ? "game.makerDescription" : "game.makerAdd")}
              action={onMaker ? <Button onClick={onMaker}>{t("game.makerOpen")}</Button> : <Button onClick={() => navigate("/plugins")}>{t("game.makerPlugins")}</Button>}
            />
          ) : (
            <Empty fill art={<GameIcon name="controller" tone="neutral" size={40} />} title={t("game.emptyTitle")} />
          )}
        </div>
      </section>
    );
  if (error)
    return (
      <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
        <div className="coding-workspace-preview-panel">
          <Empty
            fill
            title={t("game.notRunning")}
            description={error}
            tone="error"
            action={
              <>
                <Button onClick={onRetry}>{t("common.retry")}</Button>
                <Button onClick={() => onFix("start", error)}>{t("game.fix")}</Button>
              </>
            }
          />
        </div>
      </section>
    );
  return (
    <section className="viewer-pane coding-workspace" aria-label={t("panels.game")}>
      <div className="coding-workspace-preview-panel">
        <div className="viewer-stage viewer-stage-fit">
          {/* A device's size, smaller where the panel is: the game sees the size it really gets. */}
          <div className="preview-frame-wrap" style={GAME_SIZES[size] ? { maxWidth: GAME_SIZES[size][0], maxHeight: GAME_SIZES[size][1] } : undefined}>
            {preview && (nativeGame() ? <NativeGamePreview url={preview} reload={reloads} title={title} /> : <iframe ref={frame} key={reloads} className="preview-frame" src={preview} title={title} allow="autoplay; fullscreen; gamepad; clipboard-write" />)}
          </div>
        </div>
        {picking ? (
          <span className="preview-pick-hint" role="status">
            {t("game.pickHint")}
          </span>
        ) : null}
        {crash ? <GameError error={crash} onFix={() => onFix("crash", crash)} onClose={onCrashClose} /> : null}
      </div>
    </section>
  );
}

/** The game's error, under it (the desktop's game view would cover anything over it): the first line, copy, fix. */
function GameError({ error, onFix, onClose }: { error: string; onFix: () => void; onClose: () => void }) {
  const toast = useToast();
  return (
    <div className="game-error" role="alert">
      <DangerCircle size="sm" aria-hidden="true" />
      <span className="game-error-text" title={error}>
        {t("game.crashed")}
        <code>{error.split("\n")[0]}</code>
      </span>
      <Button
        size="sm"
        variant="ghost"
        onClick={() => void copyText(error).then((copied) => copied && toast({ title: t("game.copied") }))}
      >
        {t("game.copyError")}
      </Button>
      <Button size="sm" onClick={onFix}>
        {t("game.fix")}
      </Button>
      <IconButton size="sm" label={t("common.close")} onClick={onClose}>
        <X size="sm" />
      </IconButton>
    </div>
  );
}

/** The game in the desktop shell: its own view over this box (native-game.tsx), a still of it while a menu covers it. */
function NativeGamePreview({ url, reload, title }: { url: string; reload: number; title: string }) {
  const box = useRef<HTMLDivElement>(null);
  const still = useNativeGame(box, url, reload);
  return (
    <div ref={box} className="preview-frame" data-native-game-preview="" role="region" aria-label={title}>
      {still ? <img className="preview-frame-still" src={still} alt="" /> : null}
    </div>
  );
}

export function PlaytestPanel({ root, playtest, error, playing, onPlaytest }: { root: string; playtest: Playtest | null | undefined; error?: string; playing: boolean; onPlaytest: (record?: boolean) => void }) {
  if (playtest === undefined) return null;
  const button = (
    <Button variant="secondary" size="sm" disabled={playing} icon={playing ? <Spinner size="sm" /> : <Running size="sm" />} onClick={() => onPlaytest()}>
      {t("game.playtest")}
    </Button>
  );
  // The same playtest, kept as a video too.
  const record = (
    <Button variant="ghost" size="sm" disabled={playing} icon={<Film size="sm" />} onClick={() => onPlaytest(true)}>
      {t("playtest.record")}
    </Button>
  );
  if (!playtest)
    return <Empty fill title={playing ? t("playtest.playing") : t("playtest.none")} description={error} tone={error ? "error" : undefined} action={playing ? undefined : button} />;
  const problems = [...(playtest.errors ?? []), ...(playtest.failedRequests ?? []), ...(playtest.console ?? []).filter((line) => line.startsWith("error"))];
  const status = playtest.incomplete
    ? { text: t("playtest.incomplete"), tone: "" }
    : playtest.stoppedAt
      ? { text: t("playtest.stopped"), tone: "is-danger" }
      : problems.length
        ? { text: t(problems.length === 1 ? "playtest.oneError" : "playtest.errors", { count: problems.length }), tone: "is-danger" }
        : { text: t("playtest.clean"), tone: "is-success" };
  return (
    <div className="playtest scroll-on-hover">
      <div className="playtest-head">
        <strong>{t("playtest.last")}</strong>
        <span className={`playtest-status ${status.tone}`}>{status.text}</span>
        <span className="playtest-time">{playing ? t("playtest.playing") : ago(playtest.at)}</span>
        {record}
        {button}
      </div>
      {error && <p className="playtest-problems is-danger">{error}</p>}
      {playtest.video && (
        // A playtest has no sound, so nothing to caption.
        <video key={playtest.video} className="playtest-video" src={fileUrl(root, playtest.video)} controls muted playsInline aria-label={t("playtest.recording")} />
      )}
      <div className="playtest-shots">
        {playtest.screenshots.slice(-4).map((shot) => (
          <a key={shot} href={fileUrl(root, shot)} target="_blank" rel="noreferrer">
            <img src={fileUrl(root, shot)} alt="" />
          </a>
        ))}
      </div>
      {(playtest.stoppedAt || problems.length > 0) && (
        <ul className="playtest-problems is-danger">
          {playtest.stoppedAt && <li>{t("playtest.stoppedAt", { step: playtest.stoppedAt })}</li>}
          {problems.slice(0, 5).map((problem, index) => (
            <li key={index} title={problem}>
              {problem}
            </li>
          ))}
        </ul>
      )}
      {playtest.state !== undefined && <p className="playtest-problems">{describeState(playtest.state)}</p>}
    </div>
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
    <div className="asset-job">
      <Spinner size="sm" />
      <span className="asset-job-subject" title={subject}>
        {subject}
      </span>
      <span className="asset-job-time">
        {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
      </span>
    </div>
  );
}

/** `cover` is the card's picture: a chosen one is an asset here, marked and with a menu to go back to the playtest's. */
const KINDS = ["image", "audio", "video", "model"] as const satisfies readonly Asset["kind"][];

const IS_MAC = /Mac/.test(navigator.platform);

type AssetsProps = { root: string; cover: string | undefined; icon: string | undefined; assets: Asset[] | undefined; jobs: { id: string; subject: string; startedAt: string }[] };

/** The project's assets and, when installed plugins have them, a tab for each asset source (asset-sources.tsx). */
export function AssetsPanel(props: AssetsProps) {
  const sources = useAssetSources();
  const [tab, setTab] = useState("");
  // A source whose plugin went away takes the panel back to the project.
  const source = sources.find((each) => each.id === tab);
  const tabs = sources.length ? <SourceTabs sources={sources} value={source?.id ?? ""} onChange={setTab} /> : null;
  if (!source) return <ProjectAssets {...props} tabs={tabs} />;
  return (
    <div className="assets scroll-on-hover">
      <div className="library-filter-row assets-filter-row">{tabs}</div>
      <SourceBrowser key={source.id} root={props.root} source={source} onShow={() => setTab("")} />
    </div>
  );
}

function ProjectAssets({ root, cover, icon, assets, jobs, tabs }: AssetsProps & { tabs: ReactNode }) {
  const [openFile, dialog] = useOpenFile(root);
  const toast = useToast();
  const [kind, setKind] = useState<"all" | Asset["kind"]>("all");
  const [query, setQuery] = useState("");
  const local = isLocal();
  const reveal = async (file: string) => {
    try {
      await projectClient(root).run("project_reveal", { file });
    } catch (cause) {
      toast({ title: t("assets.revealFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  const setPicture = async (entry: "project_cover" | "project_icon", input: { image?: string; auto?: boolean; clear?: boolean }) => {
    try {
      await projectClient(root).run(entry, input);
      publishProjects(await listProjects());
    } catch (cause) {
      toast({ title: t("assets.coverFailed"), description: (cause as { body?: { message?: string } }).body?.message ?? String(cause), tone: "danger" });
    }
  };
  if (!assets) return null;
  const tabRow = tabs ? <div className="library-filter-row assets-filter-row">{tabs}</div> : null;
  if (!assets.length && !jobs.length)
    return tabRow ? (
      <div className="assets scroll-on-hover">
        {tabRow}
        <Empty fill art={<GameIcon name="palette" tone="neutral" size={40} />} title={t("assets.none")} />
      </div>
    ) : (
      <Empty fill art={<GameIcon name="palette" tone="neutral" size={40} />} title={t("assets.none")} />
    );
  // Kinds the project has, in the old app's order; with one kind there's nothing to pick.
  const kinds = KINDS.filter((each) => assets.some((asset) => asset.kind === each));
  const shownKind = kinds.includes(kind as Asset["kind"]) ? kind : "all";
  const words = query.trim().toLowerCase();
  const shown = assets.filter((asset) => (shownKind === "all" || asset.kind === shownKind) && (!words || asset.path.toLowerCase().includes(words)));
  const group = (title: string, inGame: boolean) => {
    const items = shown.filter((asset) => asset.inGame === inGame);
    if (!items.length) return null;
    return (
      <section className="asset-group">
        <h3>{title}</h3>
        <div className="asset-grid">
          {items.map((asset) => {
            const isCover = !!cover && within(root, cover) === asset.path;
            const isIcon = !!icon && within(root, icon) === asset.path;
            const canCover = asset.kind === "image" && /\.(png|jpe?g|webp|gif)$/i.test(asset.path);
            const items = [
              ...(canCover
                ? [
                    isCover ? { label: t("assets.autoCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { auto: true }) } : { label: t("assets.setCover"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_cover", { image: asset.path }) },
                    isIcon ? { label: t("assets.clearIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { clear: true }) } : { label: t("assets.setIcon"), icon: <Image size="sm" />, onSelect: () => void setPicture("project_icon", { image: asset.path }) },
                  ]
                : []),
              // Finder opens on the computer running the engine: of no use from a phone.
              ...(local ? [{ label: IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder"), icon: <FolderOpen size="sm" />, onSelect: () => void reveal(asset.path) }] : []),
            ];
            return (
              <ContextMenu key={asset.path} disabled={!items.length} items={items}>
                <MediaTile
                  src={asset.kind === "image" ? fileUrl(root, asset.path) : undefined}
                  category={asset.kind}
                  name={inGame ? asset.path : asset.path.slice(asset.path.lastIndexOf("/") + 1)}
                  meta={size(asset.size)}
                  ratio="1 / 1"
                  badge={[isCover && t("assets.cover"), isIcon && t("assets.icon")].filter(Boolean).join(" · ") || undefined}
                  onClick={() => openFile(asset.path)}
                />
              </ContextMenu>
            );
          })}
        </div>
      </section>
    );
  };
  return (
    <div className="assets scroll-on-hover">
      {tabRow}
      {assets.length > 0 && (
        <div className="assets-toolbar">
          {kinds.length > 1 && (
            <Tabs
              variant="pills"
              label={t("assets.kinds")}
              value={shownKind}
              onChange={setKind}
              tabs={[
                { value: "all" as const, label: t("assets.kind.all"), count: assets.length },
                ...kinds.map((each) => ({ value: each, label: t(`assets.kind.${each}`), icon: <CategoryMark category={each} />, count: assets.filter((asset) => asset.kind === each).length })),
              ]}
            />
          )}
          <div className="assets-search">
            <SearchInput value={query} onChange={setQuery} label={t("assets.search")} placeholder={t("assets.search")} />
          </div>
        </div>
      )}
      {jobs.map((job) => (
        <Job key={job.id} subject={job.subject} startedAt={job.startedAt} />
      ))}
      {group(t("assets.inGame"), true)}
      {group(t("assets.generated"), false)}
      {assets.length > 0 && !shown.length && <Empty icon={<Search size="md" />} title={t("assets.noMatch")} />}
      {dialog}
    </div>
  );
}
