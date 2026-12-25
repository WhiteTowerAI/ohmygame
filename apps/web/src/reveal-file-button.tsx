// Opens a project file in Finder or File Explorer on this computer; omitted on remote clients.
import { isLocal, projectClient } from "./engine.ts";
import { t } from "./i18n.ts";
import { FolderOpen } from "./icons.ts";
import { within } from "./paths.ts";
import { IS_MAC } from "./preferences.ts";
import { IconButton, useToast } from "./ui/index.ts";

/** Shows a project file in Finder or File Explorer on this computer; omitted on remote clients. */
export function RevealFileButton({ root, path }: { root: string; path: string }) {
  const toast = useToast();
  if (!isLocal()) return null;
  const label = IS_MAC ? t("assets.revealFinder") : t("assets.revealFolder");
  const reveal = async () => {
    try {
      await projectClient(root).run("project_reveal", { file: within(root, path) ?? path });
    } catch (cause) {
      toast({
        title: t("assets.revealFailed"),
        description: (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause)),
        tone: "danger",
      });
    }
  };
  return (
    <IconButton label={label} onClick={() => void reveal()}>
      <FolderOpen size="md" />
    </IconButton>
  );
}
