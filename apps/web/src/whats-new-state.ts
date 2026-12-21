import { compareVersion, isReleaseVersion, type ReleaseNoteEntry } from "@omg/protocol";

export const WHATS_NEW_KEY = "omg.whatsNew.lastSeenVersion";
export const MODAL_RELEASES = 3;

export type WhatsNewPlan =
  | { kind: "none" }
  | { kind: "toast"; version: string }
  | { kind: "modal"; version: string; releases: ReleaseNoteEntry[]; hasMore: boolean };

export function resolveWhatsNewPlan(input: {
  currentVersion: string;
  installed: boolean;
  lastSeenVersion: string | null;
  letterSeen: string | null;
  letterVersion: string;
  releases: ReleaseNoteEntry[];
  truncated: boolean;
  forceShow?: boolean;
}): WhatsNewPlan {
  const { currentVersion, installed, lastSeenVersion, letterSeen, letterVersion, releases, truncated, forceShow } = input;
  if (!isReleaseVersion(currentVersion)) return { kind: "none" };

  if (forceShow) {
    const filtered = releases.filter((release) => compareVersion(release.version, currentVersion) <= 0);
    const shown = filtered.slice(0, MODAL_RELEASES);
    if (!shown.length) return { kind: "none" };
    return {
      kind: "modal",
      version: currentVersion,
      releases: shown,
      hasMore: truncated || filtered.length > MODAL_RELEASES,
    };
  }

  if (!installed) return { kind: "none" };
  // Never stack two release dialogs on the same launch while the one-time beta.6 letter is still pending.
  if (!lastSeenVersion && letterSeen !== letterVersion) return { kind: "none" };

  let unread: ReleaseNoteEntry[];
  if (lastSeenVersion !== null) {
    if (!isReleaseVersion(lastSeenVersion)) return { kind: "none" };
    if (compareVersion(currentVersion, lastSeenVersion) <= 0) return { kind: "none" };
    unread = releases.filter(
      (release) => compareVersion(release.version, lastSeenVersion) > 0 && compareVersion(release.version, currentVersion) <= 0,
    );
  } else {
    // Existing user who finished onboarding and saw the beta.6 letter: show only the current release on first rollout.
    unread = releases.filter((release) => release.version === currentVersion);
    if (!unread.length) return { kind: "none" };
  }

  const shown = unread.slice(0, MODAL_RELEASES);
  const hasMore = truncated || unread.length > MODAL_RELEASES;
  if (shown.some((release) => release.highlights.length > 0)) {
    return {
      kind: "modal",
      version: currentVersion,
      releases: shown,
      hasMore,
    };
  }

  if (lastSeenVersion !== null) {
    return { kind: "toast", version: currentVersion };
  }
  return { kind: "none" };
}
