// Per-version "What's New" dialog and micro-hotfix toast backed by `omg release notes` and `omg.whatsNew.lastSeenVersion`.
import { compareVersion, isReleaseVersion, type ReleaseNoteEntry, type ReleaseNotesResult } from "@omg/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { navigate } from "./app.tsx";
import { advanceVersionChoice, useChoice } from "./choices.ts";
import { engine } from "./engine.ts";
import { language, t, wordsIn } from "./i18n.ts";
import { ChevronRight } from "./icons.ts";
import { type InlineNode, parseInline } from "./markdown-inline.ts";
import { OnboardingPup } from "./pages/onboarding-pup.tsx";
import { Button, Dialog, Tabs, useToast } from "./ui/index.ts";
import { LETTER, LETTER_KEY } from "./update-letter.tsx";
import { resolveWhatsNewPlan, WHATS_NEW_KEY, type WhatsNewPlan } from "./whats-new-state.ts";

const FETCH_RELEASES = 6;

function renderInlineNodes(nodes: InlineNode[]): ReactNode {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "code":
        return <code key={index}>{node.text}</code>;
      case "strong":
        return <strong key={index}>{renderInlineNodes(node.children)}</strong>;
      case "em":
        return <em key={index}>{renderInlineNodes(node.children)}</em>;
      case "del":
        return <del key={index}>{renderInlineNodes(node.children)}</del>;
      case "text":
        return node.text;
      case "image":
        return node.raw;
      default:
        return renderInlineNodes(node.children);
    }
  });
}

/** Renders inline Markdown (`code`, **strong**, etc.) in release highlights without turning text into links. */
const renderInline = (text: string): ReactNode => renderInlineNodes(parseInline(text, { suppressLinks: true }));

function compactVersionLabel(version: string): string {
  return version.startsWith("0.0.0-") ? version.slice("0.0.0-".length) : `v${version}`;
}

export function HighlightList({
  entry,
  className = "whats-new-items",
}: {
  entry: Pick<ReleaseNoteEntry, "highlights" | "highlightItems">;
  className?: string;
}) {
  if (entry.highlightItems?.length) {
    return (
      <ul className={className}>
        {entry.highlightItems.map((item, index) => (
          <li key={index} className="whats-new-item">
            <strong className="whats-new-item-title">{renderInline(wordsIn(item.title))}</strong>
            <p className="whats-new-item-body">{renderInline(wordsIn(item.body))}</p>
          </li>
        ))}
      </ul>
    );
  }
  if (!entry.highlights.length) return null;
  return (
    <ul className={`${className} is-plain`}>
      {entry.highlights.map((item, index) => (
        <li key={index}>{renderInline(wordsIn(item))}</li>
      ))}
    </ul>
  );
}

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
  const [selectedVersion, setSelectedVersion] = useState<string | undefined>(undefined);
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
        limit: FETCH_RELEASES,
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

  const active = plan.releases.find((release) => release.version === selectedVersion) ?? plan.releases[0]!;
  const multi = plan.releases.length > 1;

  return (
    <Dialog
      open={open}
      onClose={dismiss}
      size="sm"
      title={t("whatsNew.title")}
      description={
        <span className="whats-new-meta">
          <span className="whats-new-version-pill">v{active.version}</span>
          {active.date ? <time dateTime={active.date}>{formatReleaseDate(active.date)}</time> : null}
        </span>
      }
      className="whats-new"
      backdropClassName="whats-new-backdrop"
      footer={
        <>
          <button type="button" className="whats-new-changelog" onClick={openFullChangelog}>
            <span>{t("whatsNew.fullChangelog")}</span>
            <ChevronRight size="xs" aria-hidden="true" />
          </button>
          <Button size="sm" variant="primary" autoFocus onClick={dismiss}>
            {t("whatsNew.dismiss")}
          </Button>
          <OnboardingPup className="whats-new-pup" />
        </>
      }
    >
      {multi ? (
        <Tabs
          variant="pills"
          label={t("settings.about.changelog")}
          value={active.version}
          onChange={setSelectedVersion}
          tabs={plan.releases.map((release) => ({
            value: release.version,
            label: compactVersionLabel(release.version),
          }))}
        />
      ) : null}
      {multi ? (
        <div role="tabpanel" aria-label={`v${active.version}`}>
          <HighlightList entry={active} />
        </div>
      ) : (
        <HighlightList entry={active} />
      )}
    </Dialog>
  );
}
