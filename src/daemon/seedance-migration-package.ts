import { mediaMigrationPackageIssue } from "./media-migration-package.js";

/** Reviewed package bytes, not a preinstallation, permission grant or cutover. */
export const SEEDANCE_MIGRATION_PACKAGES = [
  {
    type: "npm",
    pluginId: "seedance-migration",
    releaseId: "seedance-0.1.0",
    id: "ohmygame/seedance",
    package: "@ohmygame/seedance",
    version: "0.1.0",
    integrity:
      "sha512-1n1nhcSTIle6B6eh4WGR5w3bPDl32Q7bMWzXsnlds/WISn3vIBdnMtojwAScyqvaJAg3zxnQjImYvl3byzC7ng==",
    digest: "b1c67aa0043348ae7b353ac252859ffd5cdd76676a1b0c7dccd20cf80cb12552",
  },
  {
    type: "release",
    pluginId: "seedance-migration",
    releaseId: "seedance-0.2.0",
    id: "ohmygame/seedance",
    package: "@ohmygame/seedance",
    version: "0.2.0",
    url: "https://github.com/WhiteTowerAI/ohmygame-plugins/releases/download/seedance-v0.2.0/seedance-0.2.0.zip",
    size: 15863,
    sha256: "c4c4a7efb530eb546c216567e785f97fe1bcfbdd9e1ce3123274583a616d36d8",
    digest: "0ad04dbc8fed44b1a813c2d7892cd68cf04b5fbf6b73b56ab31aaa3d59ef78a8",
  },
] as const;

export function seedanceMigrationPackageIssue(
  directory: string,
): Promise<string | undefined> {
  return mediaMigrationPackageIssue(
    directory,
    "ohmygame/seedance",
    SEEDANCE_MIGRATION_PACKAGES,
  );
}
