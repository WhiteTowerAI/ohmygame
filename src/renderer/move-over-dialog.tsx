import { useEffect, useState } from "react";
import type { MoveOverState } from "../shared/move-over.js";
import { moveOverData } from "./api.js";
import { t } from "./i18n.js";
import { Spinner } from "./icons.js";
import { Alert, Button, Dialog } from "./ui/index.js";

/** Where the new OhMyGame is offered when this app can't install it (Linux, or the installer failed). */
const WEBSITE = "https://ohmygame.ai";

/**
 * beta.5.15: each time this app opens, it says OhMyGame is a new program now, and with one button installs it,
 * brings the projects and settings over (move-over.ts in the daemon) and opens it. Chats stay here; each can be
 * copied as text. "Later" closes it until the next launch; this app keeps working as it did.
 */
export function MoveOverDialog() {
  const moveOver = window.ohMyGameDesktop?.moveOver;
  const [state, setState] = useState<MoveOverState>();
  const [open, setOpen] = useState(true);
  // Bringing the data over, then what didn't come; opening waits until it has been read.
  const [moving, setMoving] = useState<"moving" | { failed: string[] }>();
  useEffect(() => {
    if (!moveOver) return;
    void moveOver.state().then(setState, () => {});
    return moveOver.onState(setState);
  }, [moveOver]);
  if (!moveOver || !state) return null;

  const website = () => void window.ohMyGameDesktop?.openExternal(WEBSITE).catch(() => {});
  const bringAndOpen = async () => {
    setMoving("moving");
    const failed = await moveOverData().then(
      (report) => report.failed,
      (cause: Error) => [cause.message],
    );
    if (failed.length) setMoving({ failed });
    else await moveOver.open();
  };
  const primary =
    moving === "moving" || state.status === "installing" ? (
      <Button variant="primary" disabled icon={<Spinner size="sm" />}>
        {t(moving === "moving" ? "moveOver.moving" : "moveOver.installing")}
      </Button>
    ) : moving ? (
      <Button variant="primary" onClick={() => void moveOver.open()}>
        {t("moveOver.open")}
      </Button>
    ) : state.status === "installed" ? (
      <Button variant="primary" onClick={() => void bringAndOpen()}>
        {t("moveOver.open")}
      </Button>
    ) : state.status === "ready" || state.status === "failed" ? (
      <Button
        variant="primary"
        onClick={() =>
          void moveOver.install().then(async () => {
            if ((await moveOver.state()).status === "installed") await bringAndOpen();
          })
        }
      >
        {t("moveOver.install")}
      </Button>
    ) : (
      <Button variant="primary" onClick={website}>
        {t("moveOver.website")}
      </Button>
    );
  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      size="sm"
      title={t("moveOver.title")}
      description={state.status === "unsupported" ? t("moveOver.linux") : t("moveOver.description")}
      footer={
        <>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            {t("moveOver.later")}
          </Button>
          {state.status === "failed" ? (
            <Button variant="secondary" onClick={website}>
              {t("moveOver.website")}
            </Button>
          ) : null}
          {primary}
        </>
      }
    >
      {state.status === "failed" ? <Alert tone="danger" title={t("moveOver.failed", { message: state.message })} /> : null}
      {moving && moving !== "moving" ? (
        <Alert tone="danger" title={t("moveOver.leftBehind")}>
          <ul className="move-over-left">
            {moving.failed.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
    </Dialog>
  );
}
