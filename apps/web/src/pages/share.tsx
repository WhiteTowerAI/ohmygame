// "Share" in the project's title bar, where OhMyGame has Publish: the link anyone can play, with a QR code for
// phones. Sharing reaches other people, so the engine previews it first (a public entry); the button here is the
// confirmation. Loaded after the first screen (H3), with the QR code.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import qrcode from "qrcode-generator";
import { useEffect, useRef, useState } from "react";
import { fileUrl } from "../engine.ts";
import { copyText } from "../clipboard.ts";
import { t } from "../i18n.ts";
import { Share2, Spinner } from "../icons.ts";
import { Button, Popover } from "../ui/index.ts";
import { SignInForm, useUser } from "./account.tsx";

interface Preview {
  title: string;
  url?: string;
  listed?: boolean;
  source: "files" | "build" | "unbuilt";
  files: unknown[];
  bytes: number;
  build?: string;
  /** The picture the community shows for it, inside the project. */
  cover?: string;
  /** Rooms set up on this computer, which go online with it. */
  multiplayer?: { mode: string; maxClients: number };
}

interface Shared {
  title: string;
  url: string;
  listed: boolean;
}

const message = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The title bar's button, before share.tsx has loaded: the same look, and a click opens it once it has. */
export function ShareButton({ onClick }: { onClick?: () => void }) {
  return (
    <Button variant="primary" size="sm" icon={<Share2 size="sm" />} onClick={onClick}>
      {t("share.button")}
    </Button>
  );
}

/** `openAtFirst`: clicked before this had loaded. */
export function Share({ client, root, openAtFirst = false }: { client: EngineClient; root: string; openAtFirst?: boolean }) {
  const [open, setOpen] = useState(openAtFirst);
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <>
      <span ref={anchor} className="share-anchor">
        <ShareButton onClick={() => setOpen((value) => !value)} />
      </span>
      <Popover open={open} onClose={() => setOpen(false)} anchor={anchor} placement="bottom-end" className="share-popover" label={t("share.button")}>
        <SharePanel client={client} root={root} />
      </Popover>
    </>
  );
}

function SharePanel({ client, root }: { client: EngineClient; root: string }) {
  const user = useUser();
  const [preview, setPreview] = useState<Preview>();
  const [shared, setShared] = useState<Shared>();
  const [busy, setBusy] = useState<string>();
  const [failed, setFailed] = useState<string>();

  useEffect(() => {
    if (!user) return;
    // Without yes the engine only says what would go: nothing is built or uploaded.
    client.run("share", {}).then(
      () => setFailed("The engine shared without asking."),
      (cause: unknown) => {
        if (cause instanceof ConfirmRequired) {
          const data = cause.confirm.data as Preview;
          setPreview(data);
          if (data.url) setShared({ title: data.title, url: data.url, listed: !!data.listed });
        } else setFailed(message(cause));
      },
    );
  }, [client, user]);

  if (user === undefined) return null;
  // Signing in happens right here: a dialog would close this.
  if (user === null)
    return (
      <div className="share-sign-in">
        <strong className="share-title">{t("share.signInTitle")}</strong>
        <SignInForm />
      </div>
    );

  const share = async () => {
    setBusy(t("share.sharing"));
    setFailed(undefined);
    try {
      const { data } = await client.run("share", {}, { yes: true, wait: 0, onProgress: (job) => setBusy(job.progress?.message ?? t("share.sharing")) });
      const result = data as Shared;
      setShared({ title: result.title, url: result.url, listed: result.listed });
      setPreview((current) => current && { ...current, url: result.url });
    } catch (cause) {
      setFailed(message(cause));
    }
    setBusy(undefined);
  };

  if (!preview) return <p className={failed ? "share-error" : "share-note"}>{failed ?? t("share.looking")}</p>;
  const contents =
    preview.source === "unbuilt"
      ? t("share.buildsFirst", { tool: preview.build ?? "" })
      : `${t(preview.files.length === 1 ? "share.oneFile" : "share.files", { count: preview.files.length, size: size(preview.bytes) })}${preview.source === "build" ? ` ${t("share.builtWith", { tool: preview.build ?? "" })}` : ""}`;
  const spinner = busy ? <Spinner size="sm" aria-hidden="true" /> : undefined;

  return (
    <div className="share-panel">
      <strong className="share-title">{shared?.title ?? preview.title}</strong>
      {shared ? (
        <>
          <Link url={shared.url} />
          <p className="share-note">{shared.listed ? t("share.listed") : t("share.unlisted")}</p>
          <Button variant="secondary" disabled={!!busy} aria-busy={busy ? true : undefined} icon={spinner} onClick={share}>
            {t("share.again")}
          </Button>
        </>
      ) : (
        <>
          {preview.cover ? <img className="share-cover" src={fileUrl(root, preview.cover)} alt={t("share.cover")} /> : <p className="share-note">{t("share.noCover")}</p>}
          <p className="share-note">{t("share.explain")}</p>
          {preview.multiplayer && <p className="share-note">{t("share.rooms", { count: preview.multiplayer.maxClients })}</p>}
          <p className="share-note">{contents}</p>
          <Button variant="primary" disabled={!!busy} aria-busy={busy ? true : undefined} icon={spinner} onClick={share}>
            {t("share.button")}
          </Button>
        </>
      )}
      {busy && <p className="share-note">{busy}…</p>}
      {failed && <p className="share-error">{failed}</p>}
    </div>
  );
}

function Link({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!(await copyText(url))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <>
      <div className="share-qr">
        <Qr text={url} />
      </div>
      <div className="share-link">
        <a href={url} target="_blank" rel="noreferrer">
          {url.replace(/^https?:\/\//, "")}
        </a>
        <Button variant="ghost" size="sm" onClick={copy}>
          {copied ? t("common.copied") : t("common.copy")}
        </Button>
      </div>
    </>
  );
}

/** Dark modules on white, whatever the theme: phone cameras read that best. */
function Qr({ text }: { text: string }) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  let d = "";
  for (let row = 0; row < count; row++) for (let column = 0; column < count; column++) if (qr.isDark(row, column)) d += `M${column} ${row}h1v1h-1z`;
  return (
    <svg viewBox={`0 0 ${count} ${count}`} width={148} height={148} role="img" aria-label={t("share.qr")} shapeRendering="crispEdges">
      <path d={d} fill="#000" />
    </svg>
  );
}
