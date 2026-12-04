// "Share" on the project page: the link anyone can play, with a QR code for phones. Sharing reaches other
// people, so the engine previews it first (a public entry); the button here is the confirmation.
import { ConfirmRequired, type EngineClient } from "@omg/client";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@pawkit/ui";
import qrcode from "qrcode-generator";
import { useEffect, useState } from "react";
import { SignInForm, useUser } from "./account.tsx";

// PawKit's popover without its shadow and motion, until Share takes OhMyGame's (M7 task 3f).
const flat = "w-72 border border-hairline shadow-none data-[state=open]:animate-none data-[state=closed]:animate-none";

interface Preview {
  title: string;
  url?: string;
  listed?: boolean;
  source: "files" | "build" | "unbuilt";
  files: unknown[];
  bytes: number;
  build?: string;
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

/** `openAtFirst`: clicked before this had loaded. */
export function Share({ client, openAtFirst = false }: { client: EngineClient; openAtFirst?: boolean }) {
  const [open, setOpen] = useState(openAtFirst);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="secondary">Share</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className={`${flat} w-80`}>
        {open && <SharePanel client={client} />}
      </PopoverContent>
    </Popover>
  );
}

function SharePanel({ client }: { client: EngineClient }) {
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
  if (user === null)
    return (
      <>
        <p className="mb-3 text-[13px] text-fg-2">Sign in to share your game.</p>
        <SignInForm />
      </>
    );

  const share = async () => {
    setBusy("Sharing");
    setFailed(undefined);
    try {
      const { data } = await client.run("share", {}, { yes: true, wait: 0, onProgress: (job) => setBusy(job.progress?.message ?? "Sharing") });
      const result = data as Shared;
      setShared({ title: result.title, url: result.url, listed: result.listed });
      setPreview((current) => current && { ...current, url: result.url });
    } catch (cause) {
      setFailed(message(cause));
    }
    setBusy(undefined);
  };

  if (!preview) return failed ? <p className="text-[13px] text-danger">{failed}</p> : <p className="text-[13px] text-fg-2">Looking at the game…</p>;
  const contents = preview.source === "unbuilt" ? `Builds with ${preview.build} first.` : `${preview.files.length} file${preview.files.length === 1 ? "" : "s"}, ${size(preview.bytes)}${preview.source === "build" ? `, built with ${preview.build}` : ""}.`;

  return (
    <div>
      <div className="truncate font-medium">{shared?.title ?? preview.title}</div>
      {shared ? (
        <>
          <Link url={shared.url} />
          <p className="mt-2 text-[13px] text-fg-2">{shared.listed ? "Listed in the community." : "Only people with the link can play it."}</p>
          <Button variant="secondary" className="mt-3 w-full" loading={!!busy} onClick={share}>
            Share this version
          </Button>
        </>
      ) : (
        <>
          <p className="mt-1 text-[13px] text-fg-2">Anyone with the link can play it. It won't be listed in the community.</p>
          <p className="mt-1 text-[13px] text-fg-2">{contents}</p>
          <Button variant="primary" className="mt-3 w-full" loading={!!busy} onClick={share}>
            Share
          </Button>
        </>
      )}
      {busy && <p className="mt-2 text-[13px] text-fg-2">{busy}…</p>}
      {failed && <p className="mt-2 text-[13px] text-danger">{failed}</p>}
    </div>
  );
}

function Link({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <>
      <div className="mt-3 grid place-items-center rounded-[10px] bg-white p-3">
        <Qr text={url} />
      </div>
      <div className="mt-3 flex items-center gap-2">
        <a href={url} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-fg-2 hover:text-fg">
          {url.replace(/^https?:\/\//, "")}
        </a>
        <Button variant="ghost" size="sm" onClick={copy}>
          {copied ? "Copied" : "Copy"}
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
    <svg viewBox={`0 0 ${count} ${count}`} className="size-[148px]" role="img" aria-label="QR code of the link" shapeRendering="crispEdges">
      <path d={d} fill="#000" />
    </svg>
  );
}
