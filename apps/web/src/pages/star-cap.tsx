// Quiet GitHub Star prompt rendered either as a 34px attached top cap above the main chat composer (`StarCap`) or as
// a matching inline bar on publish success screens (`StarPromptInline`). Both share one synced eligibility/snooze/
// dismissal lifecycle, module-owned `github_star` action, keyboard focus handling, and anonymous funnel telemetry.
import { useEffect, useRef, useState } from "react";
import { useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, CircleHelp, ExternalLink, Spinner, StarBold, X } from "../icons.ts";
import { captureEvent } from "../telemetry.ts";
import { Tooltip, useToast } from "../ui/index.ts";
import {
  dismissStarPrompt,
  markStarPromptEligible,
  noteExternalStarVisit,
  requestGitHubStar,
  STAR_REPO_URL,
  type StarActionState,
  type StarPromptSurface,
  useStarActionState,
  useStarPromptCanOffer,
  useStarPromptEligible,
} from "../star-prompt.ts";
import { InlinePup } from "./onboarding-pup.tsx";

const QUIET_DELAY_MS = 1_200;

function restoreBarFocus(bar: HTMLElement | null, onRestoreFocus?: () => void): void {
  if (onRestoreFocus) {
    onRestoreFocus();
    return;
  }
  const dialog = bar?.closest('[role="dialog"], [aria-modal="true"]');
  if (dialog instanceof HTMLElement) dialog.focus();
}

function StarPromptBar({
  surface,
  variant,
  action,
  onDismissed,
  onRestoreFocus,
}: {
  surface: StarPromptSurface;
  variant: "cap" | "inline";
  action: StarActionState;
  onDismissed?: () => void;
  onRestoreFocus?: () => void;
}) {
  const toast = useToast();
  const canManageHost = useCanManageHost();
  const ownAction = action.surface === surface ? action : undefined;
  const phase = ownAction?.phase ?? "idle";
  const [starHover, setStarHover] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const fallbackLinkRef = useRef<HTMLAnchorElement>(null);
  const focusOwnedRef = useRef(false);
  const prevPhase = useRef(phase);
  const reportedRef = useRef(false);

  useEffect(() => {
    if (!reportedRef.current && phase !== "done") {
      reportedRef.current = true;
      captureEvent("star_prompt_shown", { surface });
    }
  }, [phase, surface]);

  useEffect(() => {
    const stillOwned =
      focusOwnedRef.current && (!document.activeElement || document.activeElement === document.body || barRef.current?.contains(document.activeElement));
    if (prevPhase.current !== "done" && phase === "done" && stillOwned) {
      focusOwnedRef.current = false;
      restoreBarFocus(barRef.current, onRestoreFocus);
    } else if (prevPhase.current !== "fallback" && phase === "fallback" && stillOwned) {
      fallbackLinkRef.current?.focus();
    }
    prevPhase.current = phase;
  }, [phase, onRestoreFocus]);

  const className = variant === "inline" ? "star-cap is-inline" : "star-cap";

  const finish = (run: () => void) => {
    const hadFocus = focusOwnedRef.current || Boolean(barRef.current?.contains(document.activeElement));
    focusOwnedRef.current = false;
    run();
    onDismissed?.();
    if (hadFocus) restoreBarFocus(barRef.current, onRestoreFocus);
  };

  if (phase === "done") {
    return (
      <div ref={barRef} className={`${className} is-done`} role="status">
        <Check className="star-cap-done-icon" size="xs" aria-hidden="true" />
        <span className="star-cap-text">{t("starPrompt.starred")}</span>
      </div>
    );
  }

  const busy = phase === "busy";
  const isFallback = phase === "fallback";
  const directLink = !canManageHost || isFallback;
  const href = ownAction?.url ?? STAR_REPO_URL;

  return (
    <div
      ref={barRef}
      className={className}
      role="complementary"
      aria-label={t("starPrompt.title")}
      onFocusCapture={() => {
        focusOwnedRef.current = true;
      }}
      onBlurCapture={(event) => {
        if (event.relatedTarget instanceof Node && !barRef.current?.contains(event.relatedTarget)) {
          focusOwnedRef.current = false;
        }
      }}
    >
      <InlinePup excited={starHover} />
      <span className="star-cap-lead">
        <strong className="star-cap-title" role={isFallback ? "status" : undefined}>
          {isFallback ? t("starPrompt.fallbackHint") : t("starPrompt.title")}
        </strong>
        <Tooltip content={t("starPrompt.body")} placement="top">
          <button type="button" className="star-cap-help-btn" aria-label={t("starPrompt.whyLabel")}>
            <CircleHelp size="xs" aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
      <span className="star-cap-actions">
        {directLink ? (
          <a
            ref={fallbackLinkRef}
            className="star-cap-action"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onMouseEnter={() => setStarHover(true)}
            onMouseLeave={() => setStarHover(false)}
            onFocus={() => setStarHover(true)}
            onBlur={() => setStarHover(false)}
            onClick={() => finish(() => noteExternalStarVisit(surface, isFallback ? "fallback_link" : "link"))}
          >
            {isFallback ? <ExternalLink size="xs" aria-hidden="true" /> : <StarBold className="star-cap-star-icon" size="xs" aria-hidden="true" />}
            <span>{isFallback ? t("starPrompt.openGitHub") : t("starPrompt.star")}</span>
          </a>
        ) : (
          <button
            type="button"
            className="star-cap-action"
            disabled={action.phase === "busy"}
            onMouseEnter={() => setStarHover(true)}
            onMouseLeave={() => setStarHover(false)}
            onFocus={() => setStarHover(true)}
            onBlur={() => setStarHover(false)}
            onClick={() => {
              focusOwnedRef.current = true;
              void requestGitHubStar(surface);
            }}
          >
            {busy ? <Spinner size="xs" aria-hidden="true" /> : <StarBold className="star-cap-star-icon" size="xs" aria-hidden="true" />}
            <span>{busy ? t("starPrompt.starring") : t("starPrompt.star")}</span>
          </button>
        )}
        <button
          type="button"
          className="star-cap-dismiss"
          aria-label={t("starPrompt.dismiss")}
          title={t("starPrompt.dismiss")}
          onClick={() =>
            finish(() => {
              dismissStarPrompt(surface);
              toast({ title: t("starPrompt.dismissed") });
            })
          }
        >
          <X size="xs" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}

export function StarCap({ canShow, occupied, onRestoreFocus }: { canShow: boolean; occupied: boolean; onRestoreFocus?: () => void }) {
  const eligible = useStarPromptEligible();
  const action = useStarActionState();
  const [shown, setShown] = useState(false);
  const [modalOpen, setModalOpen] = useState(() => Boolean(document.querySelector('[aria-modal="true"]')));

  // Observe modal presence only when eligible, unshown, and all other composer quiet checks already pass.
  useEffect(() => {
    if (!eligible || shown || !canShow) return;
    const sync = () => setModalOpen(Boolean(document.querySelector('[aria-modal="true"]')));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal"] });
    return () => observer.disconnect();
  }, [eligible, shown, canShow]);

  // Gate only initial appearance on an uninterrupted quiet window so typing never causes repeated thread jumps.
  useEffect(() => {
    if (!eligible) {
      setShown(false);
      return;
    }
    if (shown || !canShow || modalOpen) return;
    const timer = setTimeout(() => {
      if (!document.querySelector('[aria-modal="true"]')) setShown(true);
    }, QUIET_DELAY_MS);
    return () => clearTimeout(timer);
  }, [eligible, shown, canShow, modalOpen]);

  const ownAction = action.surface === "chat" ? action : undefined;
  const visible = ownAction?.phase === "busy" || ownAction?.phase === "done" || (eligible && shown && !occupied);
  if (!visible) return null;

  return <StarPromptBar surface="chat" variant="cap" action={action} onDismissed={() => setShown(false)} onRestoreFocus={onRestoreFocus} />;
}

/** Compact inline GitHub Star prompt for high-intent publish success screens (games, Skills, and plugins). */
export function StarPromptInline({ surface }: { surface: Exclude<StarPromptSurface, "chat"> }) {
  const canOffer = useStarPromptCanOffer();
  const action = useStarActionState();

  useEffect(() => {
    if (canOffer) markStarPromptEligible();
  }, [canOffer]);

  const ownAction = action.surface === surface ? action : undefined;
  const visible = ownAction?.phase === "busy" || ownAction?.phase === "done" || canOffer;
  if (!visible) return null;

  return <StarPromptBar surface={surface} variant="inline" action={action} />;
}
