import { useEffect, useState } from "react";
import type { MoveOverState } from "../shared/move-over.js";
import { t } from "./i18n.js";
import { Spinner } from "./icons.js";
import { Alert, Button, Dialog } from "./ui/index.js";

/** Where the new OhMyGame is offered when this app can't install it (Linux, or the installer failed). */
const WEBSITE = "https://ohmygame.ai";

/**
 * beta.5.15: each time this app opens, it says OhMyGame is a new program now, and installs and opens it with one
 * button. "Later" closes it until the next launch; this app keeps working as it did.
 */
export function MoveOverDialog() {
  const moveOver = window.ohMyGameDesktop?.moveOver;
  const [state, setState] = useState<MoveOverState>();
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (!moveOver) return;
    void moveOver.state().then(setState, () => {});
    return moveOver.onState(setState);
  }, [moveOver]);
  if (!moveOver || !state) return null;

  const website = () => void window.ohMyGameDesktop?.openExternal(WEBSITE).catch(() => {});
  const primary =
    state.status === "installed" ? (
      <Button variant="primary" onClick={() => void moveOver.open()}>
        {t("moveOver.open")}
      </Button>
    ) : state.status === "installing" ? (
      <Button variant="primary" disabled icon={<Spinner size="sm" />}>
        {t("moveOver.installing")}
      </Button>
    ) : state.status === "ready" || state.status === "failed" ? (
      <Button variant="primary" onClick={() => void moveOver.install().then(() => moveOver.open())}>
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
    </Dialog>
  );
}
