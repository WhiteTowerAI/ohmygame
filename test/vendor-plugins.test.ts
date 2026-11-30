import { expect, it } from "vitest";
import { VENDOR_PLUGINS } from "../src/renderer/vendor-plugins.js";
import { DOUBAO_MIGRATION_PACKAGES } from "../src/daemon/doubao-migration-package.js";
import { ELEVENLABS_MIGRATION_PACKAGES } from "../src/daemon/elevenlabs-migration-package.js";
import { MINIMAX_MIGRATION_PACKAGES } from "../src/daemon/minimax-migration-package.js";
import { MODEL3D_MIGRATION_PACKAGES } from "../src/daemon/model3d-migration-package.js";
import { SEEDANCE_MIGRATION_PACKAGES } from "../src/daemon/seedance-migration-package.js";

it("offers exactly the plugins the reviewed vendor migrations move to, Hyper3D aside", () => {
  const migrated = new Set([...DOUBAO_MIGRATION_PACKAGES, ...ELEVENLABS_MIGRATION_PACKAGES, ...MINIMAX_MIGRATION_PACKAGES, ...MODEL3D_MIGRATION_PACKAGES, ...SEEDANCE_MIGRATION_PACKAGES]
    .map((item) => item.id));
  migrated.delete("ohmygame/hyper3d");
  expect(new Set(Object.values(VENDOR_PLUGINS))).toEqual(migrated);
  for (const item of MODEL3D_MIGRATION_PACKAGES) if (item.provider !== "hyper3d") expect(VENDOR_PLUGINS[item.provider]).toBe(item.id);
});
