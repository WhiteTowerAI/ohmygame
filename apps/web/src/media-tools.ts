// Tools for a file on the canvas (a picture, a video, a sound): the entries that say so with `tool`, the engine's own
// (Remove background) and plugins'. Each takes the file and answers what it made, which goes beside it.
import type { Tool } from "@omg/protocol";
import { useEffect, useState } from "react";
import { onNewEvents, projectClient } from "./engine.ts";
import { wordsIn } from "./i18n.ts";

export interface MediaTool {
  name: string;
  media: Tool["media"];
  title: string;
}

/** The tools there are, listed anew when a plugin comes or goes. */
export function useMediaTools(root: string): MediaTool[] {
  const [tools, setTools] = useState<MediaTool[]>([]);
  useEffect(() => {
    let current = true;
    const load = () =>
      void projectClient(root)
        .catalog()
        .then((catalog) => current && setTools(catalog.entries.flatMap((entry) => (entry.tool ? [{ name: entry.name, media: entry.tool.media, title: wordsIn(entry.tool.title) }] : []))), () => {});
    load();
    const stop = onNewEvents((event) => (event.type === "catalog.changed" || event.type === "plugin.changed") && load());
    return () => {
      current = false;
      stop();
    };
  }, [root]);
  return tools;
}

/** Runs `tool` on `path` (in the project) and answers the files it made. A person's click is their yes. */
export async function runTool(root: string, tool: string, path: string): Promise<string[]> {
  return (await projectClient(root).run(tool, { file: path }, { yes: true })).files ?? [];
}
