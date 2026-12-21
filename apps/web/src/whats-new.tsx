// Per-version "What's New" dialog and micro-hotfix toast backed by `omg release notes` and `omg.whatsNew.lastSeenVersion`.
import { compareVersion, isReleaseVersion, type ReleaseNotesResult } from "@omg/protocol";
import { useEffect, useRef, useState } from "react";
import { navigate } from "./app.tsx";
import { advanceVersionChoice, useChoice } from "./choices.ts";
import { engine } from "./engine.ts";
import { language, t, wordsIn } from "./i18n.ts";
import { Button, Dialog, useToast } from "./ui/index.ts";
import { LETTER, LETTER_KEY } from "./update-letter.tsx";
import { MODAL_RELEASES, resolveWhatsNewPlan, WHATS_NEW_KEY, type WhatsNewPlan } from "./whats-new-state.ts";

/** Renders inline `code` segments wrapped in backticks. */
const withCode = (text: string) =>
  text.split("`").map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part));

function formatReleaseDate(date: string): string {
  const parsed = Date.parse(date);
  if (Number.isNaN(parsed)) return date;
  return new Intl.DateTimeFormat(language(), { dateStyle: "long", timeZone: "UTC" }).format(parsed);
}

function readForcePreview(): boolean {
  if (typeof location === "undefined") return false;
  return new URLSearchParams(location.search).get("whatsNew") === "1";
}

export function WhatsNew({ ready }: { ready: boolean }) {
  const lastSeen = useChoice(WHATS_NEW_KEY);
  const letterSeen = useChoice(LETTER_KEY);
  const toast = useToast();
  const [visible, setVisible] = useState(() => (typeof document === "undefined" ? true : document.visibilityState === "visible"));
  const [previewOpen, setPreviewOpen] = useState(readForcePreview);
  const [data, setData] = useState<ReleaseNotesResult | undefined>(undefined);
  const toastedVersion = useRef<string | undefined>(undefined);

  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    const onPopState = () => setPreviewOpen(readForcePreview());
    document.addEventListener("visibilitychange", onVisibility);
    addEventListener("popstate", onPopState);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("popstate", onPopState);
    };
  }, []);

  const validLastSeen = isReleaseVersion(lastSeen) ? lastSeen : undefined;

  useEffect(() => {
    if (!ready && !previewOpen) return;
    if (!visible) return;
    let live = true;
    void engine
      .run("release_notes", {
        ...(!previewOpen && validLastSeen ? { since: validLastSeen } : {}),
        limit: MODAL_RELEASES,
        details: false,
      })
      .then((result) => {
        if (!live) return;
        const payload = result.data as ReleaseNotesResult | undefined;
        if (payload && Array.isArray(payload.releases)) setData(payload);
      })
      .catch(() => {
        // Non-fatal: never show an empty dialog or advance read state on fetch failure.
      });
    return () => {
      live = false;
    };
  }, [ready, visible, previewOpen, validLastSeen]);

  const plan: WhatsNewPlan = data
    ? resolveWhatsNewPlan({
        currentVersion: data.currentVersion,
        installed: data.installed,
        lastSeenVersion: lastSeen,
        letterSeen,
        letterVersion: LETTER,
        releases: data.releases,
        truncated: data.truncated,
        forceShow: previewOpen,
      })
    : { kind: "none" };

  // Silent micro-hotfix (no curated highlights): surface a subtle non-blocking toast instead of a modal.
  useEffect(() => {
    if (!ready || !visible || plan.kind !== "toast") return;
    if (toastedVersion.current === plan.version) return;
    toastedVersion.current = plan.version;
    toast({
      tone: "info",
      title: t("whatsNew.updatedToast", { version: plan.version }),
      action: {
        label: t("whatsNew.viewChanges"),
        onClick: () => navigate("/settings/about?notes=1"),
      },
    });
    void advanceVersionChoice(WHATS_NEW_KEY, plan.version);
  }, [ready, visible, plan, toast]);

  if (plan.kind !== "modal") return null;

  // Automatically close if another window already acknowledged this version via `/v1/ui`.
  const alreadySeen = !previewOpen && isReleaseVersion(lastSeen) && compareVersion(plan.version, lastSeen) <= 0;
  const open = visible && !alreadySeen && (previewOpen || ready);

  const dismiss = () => {
    if (previewOpen) {
      setPreviewOpen(false);
      const url = new URL(location.href);
      if (url.searchParams.has("whatsNew")) {
        url.searchParams.delete("whatsNew");
        history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      }
      return;
    }
    void advanceVersionChoice(WHATS_NEW_KEY, plan.version);
  };

  const openFullChangelog = () => {
    dismiss();
    navigate("/settings/about?notes=1");
  };

  const newest = plan.releases[0];
  const single = plan.releases.length === 1;

  return (
    <Dialog
      open={open}
      onClose={dismiss}
      title={single && newest ? t("whatsNew.titleVersion", { version: newest.version }) : t("whatsNew.title")}
      className="whats-new"
      footer={
        <>
          {newest?.date ? (
            <time className="whats-new-date" dateTime={newest.date}>
              {formatReleaseDate(newest.date)}
            </time>
          ) : null}
          <Button variant="ghost" onClick={openFullChangelog}>
            {t("whatsNew.fullChangelog")}
          </Button>
          <Button variant="primary" autoFocus onClick={dismiss}>
            {t("whatsNew.dismiss")}
          </Button>
        </>
      }
    >
      {plan.releases.map((release) => (
        <section key={release.version} className="whats-new-release">
          {!single ? (
            <div className="whats-new-release-head">
              <h3>v{release.version}</h3>
              {release.date ? (
                <time className="whats-new-release-date" dateTime={release.date}>
                  {formatReleaseDate(release.date)}
                </time>
              ) : null}
            </div>
          ) : null}
          {release.highlights.length ? (
            <ul>
              {release.highlights.map((item, index) => (
                <li key={index}>{withCode(wordsIn(item))}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ))}
      {plan.hasMore ? <p className="whats-new-more">{t("whatsNew.moreVersions")}</p> : null}
    </Dialog>
  );
}
