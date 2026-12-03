import { useEffect, useState } from "react";
import { MODELS_CHANGED_EVENT, readPluginAgentIcon, readPluginProviderIcon } from "./api.js";

interface IconEntry {
  read: Promise<string | null>;
  url?: string | null;
  /** Marks currently mounted against this entry, including while its read is in flight. */
  holders: number;
  /** True once a models change replaced this entry in `icons`. */
  evicted: boolean;
}

// A plugin's model provider or agent can bring its own icon. Each is read once
// and kept as an object URL, as the model menu shows the same marks many
// times; a change to the models or agents reads them again.
const icons = new Map<string, IconEntry>();
let listening = false;

function revokeIfUnused(entry: IconEntry): void {
  if (!entry.evicted || entry.holders > 0 || !entry.url) return;
  URL.revokeObjectURL(entry.url);
  entry.url = null;
}

/** Whether an id is a plugin's provider (`plugin.<publisher>.<name>.<id>`) or agent (`agent.<publisher>.<name>.<id>`). */
export function isPluginMarkId(id: string | undefined): id is string {
  return Boolean(id?.startsWith("plugin.") || id?.startsWith("agent."));
}

/** A plugin provider's or agent's icon as an object URL: undefined while it loads, null without one. */
export function usePluginIcon(id: string | undefined, revision = ""): string | null | undefined {
  const key = id ? `${id}\n${revision}` : undefined;
  const [url, setUrl] = useState<{ key: string; url: string | null }>();
  useEffect(() => {
    if (!key || !id) return;
    if (!listening) {
      listening = true;
      // Marks still on screen keep their URL until they unmount; unmounted entries are freed now.
      window.addEventListener(MODELS_CHANGED_EVENT, () => {
        for (const entry of icons.values()) {
          entry.evicted = true;
          revokeIfUnused(entry);
        }
        icons.clear();
      });
    }
    let entry = icons.get(key);
    if (!entry) {
      const created: IconEntry = {
        read: (id.startsWith("agent.") ? readPluginAgentIcon(id) : readPluginProviderIcon(id))
          .then((blob) => URL.createObjectURL(blob), () => null)
          .then((next) => {
            created.url = next;
            revokeIfUnused(created);
            return next;
          }),
        holders: 0,
        evicted: false,
      };
      entry = created;
      icons.set(key, entry);
    }
    entry.holders += 1;
    let live = true;
    void entry.read.then((next) => { if (live) setUrl({ key, url: next }); });
    return () => {
      live = false;
      entry.holders -= 1;
      revokeIfUnused(entry);
    };
  }, [key]);
  return !key ? null : url?.key === key ? url.url : undefined;
}
