// "Publish" in the project's title bar, as OhMyGame's: a menu, then its publish dialog: the cover, name, description,
// and publish contents size breakdown, then `share` puts the game in the community; once it is there, its link (whose
// page name can change), a QR code for phones, View in Community, and Publish update. It reaches other people, so the
// engine previews it first (a public entry); the dialog's button is the confirmation.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import qrcode from "qrcode-generator";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { navigate } from "../app.tsx";
import { engine, fileUrl } from "../engine.ts";
import { formatBytes } from "../format.ts";
import { copyText } from "../clipboard.ts";
import { language, t } from "../i18n.ts";
import { isComposing } from "../keys.ts";
import { pathName } from "../paths.ts";
import { Check, ChevronRight, Copy, ExternalLink, Image, Pencil, Share2, Spinner, Upload, UsersGroupRounded, X } from "../icons.ts";
import { Alert, Button, Dialog, DropdownMenu, Field, IconButton, Input, Select, Switch, Textarea } from "../ui/index.ts";
import { SignInForm, useUser } from "./account.tsx";
import type { DeploymentStatus, ShareReconcileResult } from "./community-health.ts";
import { invalidateCommunityCache } from "./community.tsx";
import { intoProject, MediaPicker } from "./media-picker.tsx";
import { fetchAccountShares, invalidateSharesHealthCache, notifySharesRepaired, useAccountShares } from "./share-health.tsx";

interface PackFile {
  path: string;
  bytes: number;
}

interface Preview {
  gameId?: string;
  title: string;
  description: string;
  /** The end of its page's address, once shared. */
  name?: string;
  url?: string;
  deploymentStatus?: DeploymentStatus;
  sharedAt?: string;
  source: "files" | "build" | "unbuilt";
  files: PackFile[];
  bytes: number;
  build?: string;
  /** The picture the community shows for it, inside the project. */
  cover?: string;
  /** Chosen in the project, or the latest playtest's last screenshot. */
  coverFrom?: "chosen" | "playtest";
  /** Rooms set up on this computer, which go online with it. */
  multiplayer?: { mode: string; maxClients: number };
}

export interface PublishedGameUpdate {
  gameId?: string;
  title: string;
  description: string;
  name?: string;
  url: string;
  playUrl?: string;
}

interface ExistingShare {
  id: string;
  title: string;
  url: string;
  deploymentStatus?: DeploymentStatus;
  project?: string;
}

const MAX_SHARE_BYTES = 100 * 1024 * 1024;
const message = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));
const code = (cause: unknown) => (cause as { body?: { code?: string } }).body?.code;
const isReservedError = (cause: unknown) => code(cause) === "invalid_input" && /reserved/i.test(message(cause));
const readable = (url: string) => url.replace(/^[a-z]+:\/\//i, "");
/** The cloud's rule for a page name. */
const PAGE_NAME = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/** The title bar's button, before share.tsx has loaded: the same look, and a click opens it once it has. */
export function ShareButton({ onClick }: { onClick?: () => void }) {
  return (
    <Button variant="primary" size="sm" icon={<Share2 size="sm" />} onClick={onClick}>
      {t("share.button")}
    </Button>
  );
}

/**
 * Publish's menu, as OhMyGame's: to the community (the dialog, which signs in first; signed out, the menu says so), or
 * the web build to host anywhere (`omg export --web`, downloaded). `openAtFirst`: clicked before this had loaded.
 */
export function Share({ client, root, openAtFirst = false }: { client: EngineClient; root: string; openAtFirst?: boolean }) {
  const user = useUser();
  const [open, setOpen] = useState(false);
  const accountShares = useAccountShares(user?.id);
  const linkedShare = accountShares?.find((each) => each.project === root);
  const healthTone =
    linkedShare?.deploymentStatus === "suspended"
      ? "danger"
      : linkedShare?.deploymentStatus === "degraded"
        ? "warning"
        : undefined;
  // Clicked before this loaded: the menu opens now.
  const holder = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (openAtFirst) holder.current?.querySelector("button")?.click();
  }, [openAtFirst]);
  const exportWeb = () => {
    const link = document.createElement("a");
    link.href = `/v1/project-export?${new URLSearchParams({ root, web: "1" })}`;
    link.click();
  };
  const communityHint = !user
    ? t("share.signInFirst")
    : healthTone === "danger"
      ? t("share.suspendedHintShort")
      : healthTone === "warning"
        ? t("share.needsUpdateHint")
        : undefined;
  return (
    <span ref={holder} className="share-menu">
      <DropdownMenu
        placement="bottom-end"
        items={[
          { label: t("share.toCommunity"), icon: <UsersGroupRounded size="sm" />, ...(communityHint ? { description: communityHint } : {}), onSelect: () => setOpen(true) },
          "separator",
          { label: t("share.exportWeb"), icon: <Upload size="sm" />, description: t("share.exportWebHint"), onSelect: exportWeb },
        ]}
        trigger={(props) => (
          <Button {...props} variant="primary" size="sm" icon={<Share2 size="sm" />}>
            {t("share.button")}
            {healthTone ? <span className={`share-health-dot is-${healthTone}`} aria-hidden="true" /> : null}
          </Button>
        )}
      />
      {open && <PublishDialog client={client} root={root} onClose={() => setOpen(false)} />}
    </span>
  );
}

export function PublishDialog({
  client,
  root,
  onClose,
  targetGameId,
  initialEditing = false,
  initialTitle,
  initialDescription,
  onPublished,
  onRenamed,
}: {
  client: EngineClient;
  root: string;
  onClose: () => void;
  /** When updating a specific Community game, target that exact game (even if this project isn't linked to it yet). */
  targetGameId?: string;
  initialEditing?: boolean;
  initialTitle?: string;
  initialDescription?: string;
  onPublished?: (update: PublishedGameUpdate) => void;
  onRenamed?: (renamed: { name: string; url: string }) => void;
}) {
  const user = useUser();
  const userId = user?.id;
  const targetSelectId = useId();
  const [preview, setPreview] = useState<Preview>();
  const [existingGames, setExistingGames] = useState<ExistingShare[]>([]);
  const [selectedGameId, setSelectedGameId] = useState("");
  const [switching, setSwitching] = useState(false);
  // Optional draft overrides: untouched fields follow `preview`, while user edits survive background refreshes.
  const [titleDraft, setTitleDraft] = useState<string | undefined>(initialTitle);
  const [descriptionDraft, setDescriptionDraft] = useState<string | undefined>(initialDescription);
  // Changing a published game's details before publishing it again.
  const [editing, setEditing] = useState(initialEditing);
  const [published, setPublished] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const lookSeq = useRef(0);
  const busyRef = useRef(false);
  busyRef.current = Boolean(busy);
  const selectedGameIdRef = useRef(selectedGameId);
  selectedGameIdRef.current = selectedGameId;
  const prevUserId = useRef<string | undefined>(undefined);
  const activeGameId = targetGameId || selectedGameId || undefined;
  const title = titleDraft ?? preview?.title ?? "";
  const description = descriptionDraft ?? preview?.description ?? "";

  // Without yes the engine only says what would go: nothing is built or uploaded.
  const look = useCallback(
    async (gameId?: string) => {
      const seq = ++lookSeq.current;
      try {
        await client.run("share", gameId ? { game: gameId } : {});
        if (seq === lookSeq.current) setFailed("The engine shared without asking.");
      } catch (cause) {
        if (seq !== lookSeq.current) return;
        if (!(cause instanceof ConfirmRequired)) return void setFailed(message(cause));
        const data = cause.confirm.data as Preview;
        setFailed(undefined);
        setPreview(data);
        return data;
      }
    },
    [client],
  );
  useEffect(() => {
    if (!userId || busyRef.current) return;
    const switchedAccount = prevUserId.current !== undefined && prevUserId.current !== userId;
    prevUserId.current = userId;
    if (switchedAccount) {
      selectedGameIdRef.current = "";
      setSelectedGameId("");
      setExistingGames([]);
    }
    const nextTarget = switchedAccount ? targetGameId : (targetGameId || selectedGameIdRef.current || undefined);
    let active = true;
    void look(nextTarget).then((data) => {
      if (!active || !data) return;
      if (!nextTarget && !data.url) {
        // Offer existing cloud games so a re-cloned, exported or rebuilt project can update one instead of duplicating it.
        void fetchAccountShares(userId)
          .then((shares) => {
            if (!active) return;
            setExistingGames(shares);
          })
          .catch(() => {});
      } else if (data.gameId && !data.deploymentStatus) {
        void fetchAccountShares(userId)
          .then((shares) => {
            if (!active) return;
            const matched = shares.find((each) => each.id === data.gameId);
            if (matched?.deploymentStatus) {
              setPreview((current) => (current && current.gameId === data.gameId ? { ...current, deploymentStatus: matched.deploymentStatus } : current));
            }
          })
          .catch(() => {});
      }
    });
    return () => {
      active = false;
    };
  }, [userId, look, targetGameId]);

  const selectTarget = (nextId: string) => {
    selectedGameIdRef.current = nextId;
    setSelectedGameId(nextId);
    setEditing(Boolean(nextId));
    setSwitching(true);
    setFailed(undefined);
    const seq = lookSeq.current + 1;
    void look(nextId || undefined).then((data) => {
      if (lookSeq.current !== seq) return;
      setSwitching(false);
      if (!data) return;
      setTitleDraft(undefined);
      setDescriptionDraft(undefined);
    });
  };

  const publish = async (event: FormEvent) => {
    event.preventDefault();
    const typed = title.trim();
    if (!typed || busy || switching) return;
    setBusy(t("share.sharing"));
    setFailed(undefined);
    try {
      const { data } = await client.run("share", { ...(activeGameId ? { game: activeGameId } : {}), title: typed, description: description.trim() }, { yes: true, wait: 0, onProgress: (job) => setBusy(job.progress?.message ?? t("share.sharing")) });
      const result = data as { gameId?: string; title: string; description: string; name?: string; url: string; playUrl?: string };
      invalidateCommunityCache();
      invalidateSharesHealthCache();
      setPreview((current) => current && { ...current, ...(result.gameId ? { gameId: result.gameId } : {}), title: result.title, description: result.description, ...(result.name ? { name: result.name } : {}), url: result.url, deploymentStatus: "ready", sharedAt: new Date().toISOString() });
      setTitleDraft(undefined);
      setDescriptionDraft(undefined);
      setEditing(false);
      setPublished(true);
      onPublished?.(result);
    } catch (cause) {
      setFailed(message(cause));
    }
    setBusy(undefined);
  };

  const restoreNow = async () => {
    if (busy || !preview?.gameId) return;
    setBusy(t("share.restoring"));
    setFailed(undefined);
    try {
      const response = await engine.run("share_reconcile", { autoOnly: false, gameIds: [preview.gameId] }, { wait: 0, onProgress: (job) => setBusy(job.progress?.message ?? t("share.restoring")) });
      const data = response.data as ShareReconcileResult;
      const hit = data.repaired[0];
      if (!hit) throw new Error(data.failed[0]?.error ?? "Could not restore build.");
      notifySharesRepaired(data.repaired);
      const nowIso = new Date().toISOString();
      setPreview((current) => current && { ...current, url: hit.url, deploymentStatus: "ready", sharedAt: nowIso });
      setPublished(true);
      onPublished?.({ gameId: hit.gameId, title: hit.title, description: preview.description, ...(preview.name ? { name: preview.name } : {}), url: hit.url, playUrl: hit.playUrl });
    } catch (cause) {
      setFailed(message(cause));
    }
    setBusy(undefined);
  };

  const shown = preview?.url && !editing ? { ...preview, url: preview.url } : undefined;
  const heading = shown ? (published ? t("share.gamePublished") : t("share.publishedGame")) : preview?.url ? t("share.again") : t("share.publishGame");
  const selectedExisting = selectedGameId ? existingGames.find((each) => each.id === selectedGameId) : undefined;
  const targetReady = !selectedGameId || preview?.gameId === selectedGameId;
  const close = () => {
    if (!busy) onClose();
  };

  if (user === null)
    return (
      <Dialog open onClose={close} size="sm" className="publish-dialog" title={t("signIn.title")}>
        <SignInForm />
      </Dialog>
    );
  if (!preview || user === undefined)
    return (
      <Dialog open onClose={close} size="md" className="publish-dialog" title={t("share.publishGame")}>
        <p className={failed ? "publish-error" : "publish-cover-status"} role={failed ? "alert" : "status"}>
          {failed ?? t("share.looking")}
        </p>
      </Dialog>
    );
  if (shown)
    return (
      <Dialog open onClose={close} size="md" className="publish-dialog" title={heading}>
        <Publication
          client={client}
          root={root}
          preview={shown}
          published={published}
          restoring={Boolean(busy)}
          restoreError={failed}
          onClose={close}
          onRenamed={(renamed) => {
            setPreview((current) => current && { ...current, ...renamed });
            onRenamed?.(renamed);
          }}
          onRestore={shown.gameId ? () => void restoreNow() : undefined}
          onUpdate={() => setEditing(true)}
        />
      </Dialog>
    );

  return (
    <Dialog
      open
      onClose={close}
      size="md"
      className="publish-dialog"
      title={heading}
      footer={
        <>
          <Button disabled={!!busy} onClick={close}>
            {t("common.close")}
          </Button>
          <Button variant="primary" type="submit" form="publish-form" disabled={!!busy || switching || !targetReady || !title.trim()} aria-busy={busy ? true : undefined} icon={busy ? <Spinner size="sm" aria-hidden="true" /> : <Upload size="sm" />}>
            {busy ? `${busy}…` : preview.url ? t("share.again") : t("share.button")}
          </Button>
        </>
      }
    >
      <form id="publish-form" className="publish-form" onSubmit={(event) => void publish(event)}>
        {!targetGameId && !published && existingGames.length > 0 ? (
          <div className="publish-target-field">
            <div className="publish-target-row">
              <label className="publish-cover-label" htmlFor={targetSelectId}>
                {t("share.target")}
              </label>
              <Select
                id={targetSelectId}
                size="sm"
                label={t("share.target")}
                value={selectedGameId}
                disabled={!!busy || switching}
                onChange={selectTarget}
                options={[
                  { value: "", label: t("share.targetNew") },
                  ...existingGames.map((each) => ({
                    value: each.id,
                    label: each.title,
                    description: each.project ? t("share.targetLinkedProject", { project: pathName(each.project) }) : readable(each.url),
                  })),
                ]}
              />
            </div>
            {preview.url && selectedGameId ? (
              <p className="publish-cover-status">
                {selectedExisting?.project
                  ? t("share.targetReplaceProject", { url: readable(preview.url), project: pathName(selectedExisting.project) })
                  : t("share.targetUpdate", { url: readable(preview.url) })}
              </p>
            ) : null}
          </div>
        ) : null}
        <CoverField client={client} root={root} preview={preview} disabled={!!busy || switching} onChanged={() => void look(activeGameId)} onFailed={(cause) => setFailed(message(cause))} />
        <Field label={t("share.name")}>
          {(props) => (
            <Input
              {...props}
              value={title}
              maxLength={200}
              disabled={!!busy || switching}
              required
              onChange={(event) => setTitleDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && isComposing(event)) event.preventDefault();
              }}
            />
          )}
        </Field>
        <Field label={t("share.description")}>
          {(props) => <Textarea {...props} value={description} maxLength={2000} disabled={!!busy || switching} rows={4} placeholder={t("share.descriptionPlaceholder")} onChange={(event) => setDescriptionDraft(event.target.value)} />}
        </Field>
        <PublishContentsReport preview={preview} />
        {!preview.url ? (
          <p className="publish-cover-status">{t("share.explain")}</p>
        ) : targetGameId ? (
          <p className="publish-cover-status">{t("share.targetUpdate", { url: readable(preview.url) })}</p>
        ) : null}
        {preview.multiplayer && <p className="publish-cover-status">{t("share.rooms", { count: preview.multiplayer.maxClients })}</p>}
        {failed && (
          <p className="publish-error" role="alert">
            {failed}
          </p>
        )}
      </form>
    </Dialog>
  );
}

/** How big the game is as it publishes, with a 100 MB meter and collapsible largest files & folders breakdown. */
function PublishContentsReport({ preview }: { preview: Preview }) {
  const { largest, folders } = useMemo(() => {
    const files = Array.isArray(preview.files) ? preview.files : [];
    const sorted = [...files].sort((a, b) => b.bytes - a.bytes).slice(0, 8);
    const byFolder = new Map<string, number>();
    for (const file of files) {
      const slash = file.path.indexOf("/");
      const folder = slash === -1 ? "./" : `${file.path.slice(0, slash)}/`;
      byFolder.set(folder, (byFolder.get(folder) ?? 0) + file.bytes);
    }
    const topFolders = [...byFolder.entries()]
      .map(([path, bytes]) => ({ path, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 8);
    return { largest: sorted, folders: topFolders };
  }, [preview.files]);

  const heading = <span className="publish-cover-label">{t("share.contents")}</span>;
  if (preview.source === "unbuilt") {
    return (
      <div className="publish-contents">
        {heading}
        <p className="publish-cover-status">{t("share.buildsFirst", { tool: preview.build ?? "" })}</p>
      </div>
    );
  }
  const over = preview.bytes > MAX_SHARE_BYTES;
  const list = (entries: PackFile[]) => (
    <ul>
      {entries.map((entry) => (
        <li key={entry.path}>
          <span title={entry.path}>{entry.path}</span>
          <span>{formatBytes(entry.bytes)}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <div className="publish-contents">
      <div className="publish-contents-heading">
        {heading}
        <span>{t(preview.files.length === 1 ? "share.oneFile" : "share.files", { count: preview.files.length, size: formatBytes(preview.bytes) })}</span>
      </div>
      <div
        className={`publish-contents-meter${over ? " over" : ""}`}
        role="meter"
        aria-label={t("share.contents")}
        aria-valuemin={0}
        aria-valuemax={MAX_SHARE_BYTES}
        aria-valuenow={Math.min(preview.bytes, MAX_SHARE_BYTES)}
        aria-valuetext={formatBytes(preview.bytes)}
      >
        <span style={{ width: `${Math.min(100, (preview.bytes / MAX_SHARE_BYTES) * 100)}%` }} />
      </div>
      {preview.source === "build" ? <p className="publish-cover-status">{t("share.contentsFromBuild", { tool: preview.build ?? "" })}</p> : null}
      {over ? <Alert tone="danger" title={t("share.contentsOverLimit", { limit: formatBytes(MAX_SHARE_BYTES) })} /> : null}
      {largest.length ? (
        <details className="publish-contents-details">
          <summary>
            <ChevronRight size="xs" aria-hidden="true" />
            {t("share.contentsLargest")}
          </summary>
          {list(largest)}
          {folders.length > 1 ? (
            <>
              <span className="publish-contents-subheading">{t("share.contentsFolders")}</span>
              {list(folders)}
            </>
          ) : null}
        </details>
      ) : null}
    </div>
  );
}

/** The pictures a cover can be. */
const COVER_FILE = /\.(png|jpe?g|webp)$/i;

/** As OhMyGame's: the cover with Replace, and Automatic for the latest playtest's last screenshot. */
function CoverField({ client, root, preview, disabled, onChanged, onFailed }: { client: EngineClient; root: string; preview: Preview; disabled: boolean; onChanged: () => void; onFailed: (cause: unknown) => void }) {
  const [choosing, setChoosing] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const automatic = preview.coverFrom !== "chosen";
  const choose = async (input: { image: string } | { auto: true }) => {
    try {
      await client.run("project_cover", input);
      onChanged();
    } catch (cause) {
      onFailed(cause);
    }
  };
  return (
    <div className="publish-cover-field">
      <div className="publish-cover-heading">
        <span className="publish-cover-label">{t("share.cover")}</span>
        <span className="publish-cover-automatic" title={t("share.automaticTitle")}>
          {t("share.automatic")}
          <Switch size="sm" label={t("share.automaticLabel")} checked={automatic} disabled={disabled} onChange={(on) => (on ? void choose({ auto: true }) : setChoosing(true))} />
        </span>
      </div>
      <button ref={button} type="button" className="publish-cover-preview" disabled={disabled} onClick={() => setChoosing(true)}>
        {preview.cover ? (
          <img src={fileUrl(root, preview.cover)} alt={t("share.coverPreview")} />
        ) : (
          <span className="publish-cover-empty">
            <Image size="lg" />
            {t("share.autoCaptured")}
          </span>
        )}
        <span className="publish-cover-action">
          <Image size="sm" />
          {t("share.replaceCover")}
        </span>
      </button>
      {preview.url ? <p className="publish-cover-status">{t("share.localCover")}</p> : null}
      {choosing && (
        <MediaPicker
          title={t("share.chooseCover")}
          root={root}
          kinds={["image"]}
          accept={(file) => COVER_FILE.test(file)}
          upload="image/png,image/jpeg,image/webp"
          onClose={() => {
            setChoosing(false);
            button.current?.focus();
          }}
          onPick={([item]) => {
            setChoosing(false);
            // One from another project or this computer is copied in first.
            void intoProject(root, item!).then((image) => choose({ image }), onFailed);
          }}
        />
      )}
    </div>
  );
}

/** A published game, as OhMyGame's: its cover and when, its link (whose page name can change), View in Community, and Publish update. */
function Publication({
  client,
  root,
  preview,
  published,
  restoring = false,
  restoreError,
  onClose,
  onRenamed,
  onRestore,
  onUpdate,
}: {
  client: EngineClient;
  root: string;
  preview: Preview & { url: string };
  published: boolean;
  restoring?: boolean;
  restoreError?: string;
  onClose: () => void;
  onRenamed: (renamed: { name: string; url: string }) => void;
  onRestore?: () => void;
  onUpdate: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const when = preview.sharedAt ? new Date(preview.sharedAt) : undefined;
  return (
    <div className="publication-details">
      {!published && preview.deploymentStatus === "degraded" ? (
        <Alert
          tone="warning"
          title={t("share.degradedTitle")}
          action={
            onRestore ? (
              <Button size="sm" variant="primary" disabled={restoring} icon={restoring ? <Spinner size="sm" /> : <Upload size="sm" />} onClick={onRestore}>
                {restoring ? `${t("share.restoring")}…` : t("share.restoreNow")}
              </Button>
            ) : undefined
          }
        >
          {t("share.degradedHint")}
        </Alert>
      ) : preview.deploymentStatus === "suspended" ? (
        <Alert tone="danger" title={t("share.suspendedTitle")}>
          {t("share.suspendedHint")}
        </Alert>
      ) : null}
      {restoreError ? (
        <p className="publish-error" role="alert">
          {restoreError}
        </p>
      ) : null}
      <div className="publication-summary">
        {preview.cover ? <img src={fileUrl(root, preview.cover)} alt={t("share.gameCover")} /> : <Check className="publication-check" size="lg" />}
        <div>
          <h3>{preview.title}</h3>
          {published ? <p role="status">{t("share.success")}</p> : null}
          {when && Number.isFinite(when.getTime()) ? (
            <time dateTime={preview.sharedAt}>
              {t("share.lastPublished")} · {new Intl.DateTimeFormat(language(), { dateStyle: "medium", timeStyle: "short" }).format(when)}
            </time>
          ) : null}
        </div>
      </div>
      {renaming && preview.name ? (
        <PageName
          client={client}
          url={preview.url}
          name={preview.name}
          onCancel={() => setRenaming(false)}
          onRenamed={(renamed) => {
            setRenaming(false);
            onRenamed(renamed);
          }}
        />
      ) : (
        <LinkField url={preview.url} onRename={preview.name ? () => setRenaming(true) : undefined} />
      )}
      <div className="share-qr">
        <Qr text={preview.url} />
      </div>
      <div className="publication-secondary-actions">
        {preview.gameId ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onClose();
              navigate(`/community/${encodeURIComponent(preview.gameId!)}`);
            }}
          >
            {t("share.viewInCommunity")}
          </Button>
        ) : (
          <span />
        )}
        <Button size="sm" icon={<Upload size="sm" />} onClick={onUpdate}>
          {t("share.again")}
        </Button>
      </div>
    </div>
  );
}

function LinkField({ url, onRename }: { url: string; onRename?: () => void }) {
  const id = useId();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copy = async () => {
    const done = await copyText(url);
    setCopied(done);
    setCopyFailed(!done);
  };
  return (
    <div className="publication-link-field">
      <label htmlFor={id}>{t("share.link")}</label>
      <div>
        <Input id={id} readOnly value={readable(url)} onFocus={(event) => event.currentTarget.select()} />
        {onRename ? (
          <IconButton label={t("share.changeName")} onClick={onRename}>
            <Pencil size="md" />
          </IconButton>
        ) : null}
        <IconButton label={copied ? t("share.linkCopied") : t("share.copyLink")} onClick={() => void copy()}>
          {copied ? <Check size="md" /> : <Copy size="md" />}
        </IconButton>
        <a className="ui-icon-button ui-icon-button-md" href={url} target="_blank" rel="noopener noreferrer" title={t("share.openGame")} aria-label={t("share.openGame")}>
          <ExternalLink size="md" />
        </a>
      </div>
      <p className={`publication-copy-status${copyFailed ? " is-error" : ""}`} role={copyFailed ? "alert" : "status"}>
        {copyFailed ? t("share.copyFailed") : copied ? t("share.linkCopied") : ""}
      </p>
    </div>
  );
}

type NameCheck = { name: string; status: "checking" | "available" | "taken" | "reserved" | "invalid" | "error" };

/** The end of the page's address, as OhMyGame's: checked as typing pauses (`omg share rename` without yes), saved on ✓. */
function PageName({ client, url, name: current, onCancel, onRenamed }: { client: EngineClient; url: string; name: string; onCancel: () => void; onRenamed: (renamed: { name: string; url: string }) => void }) {
  const id = useId();
  const statusId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(current);
  const [check, setCheck] = useState<NameCheck>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string>();
  const name = draft.trim().toLowerCase();
  const unchanged = name === current;
  const valid = PAGE_NAME.test(name);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  useEffect(() => {
    if (unchanged || !valid) return setCheck(undefined);
    let active = true;
    setCheck({ name, status: "checking" });
    const timer = setTimeout(() => {
      client.run("share_name", { name }).then(
        () => active && setCheck({ name, status: "error" }),
        (cause: unknown) => {
          if (!active) return;
          if (cause instanceof ConfirmRequired) setCheck({ name, status: "available" });
          else if (code(cause) === "conflict") setCheck({ name, status: "taken" });
          else if (isReservedError(cause)) setCheck({ name, status: "reserved" });
          else if (code(cause) === "invalid_input") setCheck({ name, status: "invalid" });
          else setCheck({ name, status: "error" });
        },
      );
    }, 400);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, name, unchanged, valid]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (unchanged) return onCancel();
    setSaving(true);
    setFailed(undefined);
    try {
      const { data } = await client.run("share_name", { name }, { yes: true });
      invalidateCommunityCache();
      onRenamed(data as { name: string; url: string });
    } catch (cause) {
      if (code(cause) === "conflict") setFailed(t("share.nameTaken"));
      else if (isReservedError(cause)) setFailed(t("share.nameReserved"));
      else if (code(cause) === "invalid_input") setFailed(t("share.nameRules"));
      else setFailed(message(cause));
      setSaving(false);
    }
  };

  const status = failed
    ? { text: failed, error: true }
    : draft && !valid
      ? { text: t("share.nameRules"), error: true }
      : check?.name !== name
        ? { text: t("share.nameHint"), error: false }
        : check.status === "checking"
          ? { text: t("share.nameChecking"), error: false }
          : check.status === "available"
            ? { text: t("share.nameAvailable"), error: false }
            : check.status === "taken"
              ? { text: t("share.nameTaken"), error: true }
              : check.status === "reserved"
                ? { text: t("share.nameReserved"), error: true }
                : check.status === "invalid"
                  ? { text: t("share.nameRules"), error: true }
                  : { text: t("share.nameCheckFailed"), error: true };
  const blocked = !valid || (check?.name === name && (check.status === "taken" || check.status === "reserved" || check.status === "invalid"));
  const prefix = url.endsWith(`/${current}`) ? readable(url).slice(0, -current.length) : undefined;

  return (
    <form className="publication-link-field" onSubmit={(event) => void save(event)}>
      <label htmlFor={id}>{t("share.pageName")}</label>
      <div>
        <Input
          id={id}
          ref={input}
          {...(prefix ? { prefix } : {})}
          value={draft}
          maxLength={32}
          autoComplete="off"
          spellCheck={false}
          disabled={saving}
          aria-describedby={statusId}
          aria-invalid={status.error || undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            setFailed(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && isComposing(event)) {
              event.preventDefault();
              return;
            }
            if (event.key !== "Escape" || isComposing(event)) return;
            event.preventDefault();
            event.stopPropagation();
            onCancel();
          }}
        />
        <IconButton label={t("common.cancel")} disabled={saving} onClick={onCancel}>
          <X size="md" />
        </IconButton>
        <IconButton type="submit" label={t("share.saveName")} disabled={saving || blocked}>
          {saving ? <Spinner size="md" /> : <Check size="md" />}
        </IconButton>
      </div>
      <p id={statusId} className={`publication-copy-status${status.error ? " is-error" : ""}`} role={status.error ? "alert" : "status"}>
        {status.text}
      </p>
    </form>
  );
}

/** Dark modules on white, whatever the theme: phone cameras read that best. */
export function Qr({ text, size: px = 148 }: { text: string; size?: number }) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let d = "";
  for (let row = 0; row < count; row++) for (let column = 0; column < count; column++) if (qr.isDark(row, column)) d += `M${column} ${row}h1v1h-1z`;
  return (
    <svg viewBox={`0 0 ${count} ${count}`} width={px} height={px} role="img" aria-label={t("share.qr")} shapeRendering="crispEdges">
      <path d={d} fill="#000" />
    </svg>
  );
}
