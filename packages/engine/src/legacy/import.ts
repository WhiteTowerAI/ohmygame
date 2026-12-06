// `omg import`: the OhMyGame app's projects and chats, brought over (import-app.ts, import-chats.ts). The app's
// folder is only read.
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { Config } from "../config.ts";
import { defineEntry } from "../entry.ts";
import { EngineError } from "../errors.ts";
import type { EngineModule } from "../module.ts";
import { ProjectRegistry } from "../project/registry.ts";
import { describePlan, planImport, runImport } from "./import-app.ts";

/** Where the desktop app keeps its user data on this system. */
export function defaultAppFolder(): string {
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "ohmygame");
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "ohmygame");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "ohmygame");
}

/** The app's folder and where copies go, from the input or the defaults. */
function appFolders(input: { from?: string; into?: string }, cwd: string | undefined, config: Config): [string, string] {
  const resolve = (value: string) => path.resolve(cwd ?? process.cwd(), value.replace(/^~(?=$|\/)/, os.homedir()));
  return [input.from ? resolve(input.from) : defaultAppFolder(), resolve(input.into ?? config.get("projects.folder").value ?? "~/Games")];
}

export function importModule(): EngineModule {
  return ({ home, catalog, config }) => {
    catalog.register(
      defineEntry({
        name: "app_import",
        command: ["import"],
        summary: "Bring the OhMyGame app's projects over",
        description:
          "Copies the projects the app kept in its own folder into ordinary folders and lists the ones in your own folders where they are. Shows what it would do without --yes. Each project's chats in the app come as chats (what was said, steps and pictures; not the file history), and the agent gets a chat's conversation with the next message. The app's folder is only read; importing again only brings what is new. The sign-in stays behind.",
        risk: "write",
        scope: "global",
        input: Type.Object({
          from: Type.Optional(Type.String({ minLength: 1, description: "The app's user data folder; found automatically when left out" })),
          into: Type.Optional(Type.String({ minLength: 1, description: "Where copied projects go; the projects.folder setting, else ~/Games, when left out" })),
        }),
        preview: async (input, context) => {
          const plan = await planImport(...appFolders(input, context.cwd, config), home);
          return { text: describePlan(plan), data: plan };
        },
        async run(input, context) {
          const [from, into] = appFolders(input, context.cwd, config);
          if (!existsSync(path.join(from, "data"))) throw new EngineError("not_found", `No OhMyGame data at ${from}.`, { next: "omg import --from <the app's user data folder>" });
          const plan = await planImport(from, into, home);
          const registry = ProjectRegistry.for(home);
          const { roots, chats, failed } = await runImport(plan, home, (root) => registry.record(root, { force: true }));
          const lines = [
            `Brought over ${roots.length} project${roots.length === 1 ? "" : "s"}${roots.length ? `: ${roots.map((root) => path.basename(root)).join(", ")}` : ""}${chats ? `, and ${chats} chat${chats === 1 ? "" : "s"}` : ""}.`,
            ...(failed.length ? [`Couldn't read ${failed.length} chat${failed.length === 1 ? "" : "s"}: ${failed.join("; ")}.`] : []),
            ...(plan.skipped.length ? [`Left out ${plan.skipped.length}: ${plan.skipped.map((skipped) => `${skipped.name} (${skipped.why})`).join("; ")}.`] : []),
            "Sign in again with omg login.",
          ];
          return { text: lines.join("\n"), data: { projects: roots, chats, failed, skipped: plan.skipped } };
        },
      }),
    );
    return { stop: async () => {} };
  };
}
