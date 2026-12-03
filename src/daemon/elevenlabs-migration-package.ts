import { mediaMigrationPackageIssue } from "./media-migration-package.js";

/** Reviewed package bytes, not a preinstallation, permission grant or cutover. */
export const ELEVENLABS_MIGRATION_PACKAGES = [
  {
    type: "npm",
    pluginId: "elevenlabs-migration",
    releaseId: "elevenlabs-0.1.0",
    id: "ohmygame/elevenlabs",
    package: "@ohmygame/elevenlabs",
    version: "0.1.0",
    integrity:
      "sha512-cqILNLsdoL+tWxxgjhLPuqVusbkik/jZPkvqD1AzKCTgEdyRVRgmycH/9i5mcSbNwG6URa1PiN8aotlAVxsc3A==",
    digest: "9d88442d31429a4f8e05b86d1cd85b3c60de578a5e050361fbe30a092b4fa7b0",
  },
  {
    type: "release",
    pluginId: "elevenlabs-migration",
    releaseId: "elevenlabs-0.2.0",
    id: "ohmygame/elevenlabs",
    package: "@ohmygame/elevenlabs",
    version: "0.2.0",
    url: "https://github.com/WhiteTowerAI/ohmygame-plugins/releases/download/elevenlabs-v0.2.0/elevenlabs-0.2.0.zip",
    size: 13027,
    sha256: "54c42a21100262649682a19af7711d9c215091e101bf9856f812698ae0883535",
    digest: "24155d665a64d5d239a8c6480c45c0ae615f0d0083dd70a8b0b39c05c38886b5",
  },
] as const;

export function elevenlabsMigrationPackageIssue(
  directory: string,
): Promise<string | undefined> {
  return mediaMigrationPackageIssue(
    directory,
    "ohmygame/elevenlabs",
    ELEVENLABS_MIGRATION_PACKAGES,
  );
}
