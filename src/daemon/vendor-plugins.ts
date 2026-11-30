import { DOUBAO_MIGRATION_PACKAGES } from "./doubao-migration-package.js";
import { ELEVENLABS_MIGRATION_PACKAGES } from "./elevenlabs-migration-package.js";
import { MINIMAX_MIGRATION_PACKAGES } from "./minimax-migration-package.js";
import { MODEL3D_MIGRATION_PACKAGES } from "./model3d-migration-package.js";
import { SEEDANCE_MIGRATION_PACKAGES } from "./seedance-migration-package.js";

const REVIEWED: ReadonlyArray<{ id: string; version: string }> = [
  ...DOUBAO_MIGRATION_PACKAGES, ...ELEVENLABS_MIGRATION_PACKAGES, ...MINIMAX_MIGRATION_PACKAGES, ...MODEL3D_MIGRATION_PACKAGES, ...SEEDANCE_MIGRATION_PACKAGES,
];

/** A version of a vendor's plugin that its startup settings migration accepts. */
export function reviewedVendorPlugin(id: string, version: string): boolean {
  return REVIEWED.some((item) => item.id === id && item.version === version);
}

/** The plugin a plugin provider's id (`plugin.<publisher>.<name>.<provider>`) belongs to. */
export function providerPlugin(id: string): string | undefined {
  const match = /^plugin\.([^.]+)\.([^.]+)\./.exec(id);
  return match ? `${match[1]}/${match[2]}` : undefined;
}
