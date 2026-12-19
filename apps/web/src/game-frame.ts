// Shared iframe permission and sandbox policies for every embedded game surface.
// Hardware- and privacy-sensitive features (camera, microphone, geolocation, display-capture,
// clipboard-read, usb, hid, bluetooth, midi, xr-spatial-tracking) are never delegated globally
// to embedded untrusted games: browsers attribute delegated grants to the top-level host origin,
// which would let another game reuse a previously granted permission silently.

const PLAY_MODE_PARAM = "__omg_mode";
const PLAY_STANDALONE_MODE = "standalone";

export const COMMUNITY_IFRAME_ALLOW = "autoplay; fullscreen; gamepad; clipboard-write; web-share";
export const GAME_IFRAME_SANDBOX =
  "allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts";

export const EXAMPLE_IFRAME_ALLOW = "autoplay; fullscreen; gamepad";
export const EXAMPLE_IFRAME_SANDBOX =
  "allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-same-origin allow-scripts";

/** Permissions Policy `allow` string for a local project preview iframe; camera/mic require explicit opt-in. */
export function previewIframeAllow(allowMedia: boolean): string {
  return allowMedia ? `${COMMUNITY_IFRAME_ALLOW}; camera; microphone` : COMMUNITY_IFRAME_ALLOW;
}

/**
 * Marks a published community play URL for standalone top-level execution so the Cloud play host
 * stays on the game's isolated origin instead of redirecting back to the embedding site.
 */
export function standalonePlayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" && parsed.hostname.toLowerCase().endsWith(".ohmygame.zone")) {
      parsed.searchParams.set(PLAY_MODE_PARAM, PLAY_STANDALONE_MODE);
      return parsed.href;
    }
  } catch {
    // Non-URL test strings fall through unchanged.
  }
  return url;
}
