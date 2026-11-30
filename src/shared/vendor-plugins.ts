/**
 * Built-in vendor connections whose vendor now comes as an official plugin,
 * by the built-in provider's id. Hyper3D stays built in: its entry also holds
 * OhMyGame's free daily allowance. `test/vendor-plugins.test.ts` checks these
 * against the reviewed migration packages.
 */
export const VENDOR_PLUGINS: Readonly<Record<string, string>> = {
  meshy: "ohmygame/meshy",
  tripo: "ohmygame/tripo",
  "minimax-video-cn": "ohmygame/minimax",
  "minimax-video-global": "ohmygame/minimax",
  "volcengine-ark": "ohmygame/seedance",
  "byteplus-modelark": "ohmygame/seedance",
  "volcengine-tts": "ohmygame/doubao-voice",
  elevenlabs: "ohmygame/elevenlabs",
};
