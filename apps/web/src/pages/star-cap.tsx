// Quiet 34px top cap tucked above the chat composer after 3 clean turns: native Tooltip `?` open-source note,
// module-owned `github_star` action (OAuth -> local gh CLI -> explicit browser link), and flicker-free inline pup.
import { useEffect, useRef, useState } from "react";
import { useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Check, CircleHelp, ExternalLink, Spinner, StarBold, X } from "../icons.ts";
import { Tooltip, useToast } from "../ui/index.ts";
import { dismissStarPrompt, requestGitHubStar, STAR_REPO_URL, useStarActionState, useStarPromptEligible } from "../star-prompt.ts";
import { InlinePup } from "./onboarding-pup.tsx";

const QUIET_DELAY_MS = 1_200;

export function StarCap({ canShow, occupied, onRestoreFocus }: { canShow: boolean; occupied: boolean; onRestoreFocus?: () => void }) {
  const toast = useToast();
  const canManageHost = useCanManageHost();
  const eligible = useStarPromptEligible();
  const action = useStarActionState();
  const [shown, setShown] = useState(false);
  const [modalOpen, setModalOpen] = useState(() => Boolean(document.querySelector('[aria-modal="true"]')));
  const [starHover, setStarHover] = useState(false);
  const capRef = useRef<HTMLDivElement>(null);
  const focusOwnedRef = useRef(false);
  const prevPhase = useRef(action.phase);

  // Observe modal presence reactively only while eligible and waiting to appear.
  useEffect(() => {
    if (!eligible || shown) return;
    const sync = () => setModalOpen(Boolean(document.querySelector('[aria-modal="true"]')));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-modal"] });
    return () => observer.disconnect();
  }, [eligible, shown]);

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

  const keepVisible = action.phase === "busy" || action.phase === "done";
  const visible = keepVisible || (eligible && shown && !occupied);

  useEffect(() => {
    if (!visible) {
      setStarHover(false);
      focusOwnedRef.current = false;
    }
  }, [visible]);

  useEffect(() => {
    const stillOwned = focusOwnedRef.current && (!document.activeElement || document.activeElement === document.body || capRef.current?.contains(document.activeElement));
    if (prevPhase.current !== "done" && action.phase === "done" && stillOwned) {
      focusOwnedRef.current = false;
      onRestoreFocus?.();
    }
    prevPhase.current = action.phase;
  }, [action.phase, onRestoreFocus]);

  if (!visible) return null;

  const dismiss = (notify = false) => {
    const hadFocus = focusOwnedRef.current || Boolean(capRef.current?.contains(document.activeElement));
    focusOwnedRef.current = false;
    dismissStarPrompt();
    setShown(false);
    if (hadFocus) onRestoreFocus?.();
    if (notify) toast({ title: t("starPrompt.dismissed") });
  };

  if (action.phase === "done") {
    return (
      <div ref={capRef} className="star-cap is-done" role="status">
        <Check className="star-cap-done-icon" size="xs" aria-hidden="true" />
        <span className="star-cap-text">{t("starPrompt.starred")}</span>
      </div>
    );
  }

  const busy = action.phase === "busy";
  const directLink = !canManageHost || action.phase === "fallback";
  const href = action.phase === "fallback" ? action.url : STAR_REPO_URL;

  return (
    <div
      ref={capRef}
      className="star-cap"
      role="complementary"
      aria-label={t("starPrompt.title")}
      onFocusCapture={() => {
        focusOwnedRef.current = true;
      }}
      onBlurCapture={(event) => {
        if (event.relatedTarget instanceof Node && !capRef.current?.contains(event.relatedTarget)) {
          focusOwnedRef.current = false;
        }
      }}
    >
      <InlinePup excited={starHover} />
      <span className="star-cap-lead">
        <strong className="star-cap-title">{t("starPrompt.title")}</strong>
        <Tooltip content={t("starPrompt.body")} placement="top">
          <button type="button" className="star-cap-help-btn" aria-label={t("starPrompt.whyLabel")}>
            <CircleHelp size="xs" aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
      <span className="star-cap-actions">
        {directLink ? (
          <a
            className="star-cap-action"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            onMouseEnter={() => setStarHover(true)}
            onMouseLeave={() => setStarHover(false)}
            onFocus={() => setStarHover(true)}
            onBlur={() => setStarHover(false)}
            onClick={() => dismiss(false)}
          >
            {action.phase === "fallback" ? <ExternalLink size="xs" aria-hidden="true" /> : <StarBold size="xs" aria-hidden="true" />}
            <span>{action.phase === "fallback" ? t("starPrompt.openGitHub") : t("starPrompt.star")}</span>
          </a>
        ) : (
          <button
            type="button"
            className="star-cap-action"
            disabled={busy}
            onMouseEnter={() => setStarHover(true)}
            onMouseLeave={() => setStarHover(false)}
            onFocus={() => setStarHover(true)}
            onBlur={() => setStarHover(false)}
            onClick={() => {
              focusOwnedRef.current = true;
              void requestGitHubStar();
            }}
          >
            {busy ? <Spinner size="xs" aria-hidden="true" /> : <StarBold size="xs" aria-hidden="true" />}
            <span>{busy ? t("starPrompt.starring") : t("starPrompt.star")}</span>
          </button>
        )}
        <button
          type="button"
          className="star-cap-dismiss"
          disabled={busy}
          aria-label={t("starPrompt.dismiss")}
          title={t("starPrompt.dismiss")}
          onClick={() => dismiss(true)}
        >
          <X size="xs" aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
