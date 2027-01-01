// The files of a game folder dropped or picked in the page, for zip.ts to pack.
import { isSkippedName, MAX_FILES, type PickedFile } from "./zip.ts";

/** The files under a dropped folder, without its own name in their paths. */
export async function filesInEntry(folder: FileSystemDirectoryEntry): Promise<PickedFile[]> {
  const found: PickedFile[] = [];
  const walk = async (directory: FileSystemDirectoryEntry, prefix: string) => {
    const reader = directory.createReader();
    // readEntries gives a batch at a time, until an empty one.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const entry of batch) {
        if (isSkippedName(entry.name)) continue;
        if (entry.isDirectory) await walk(entry as FileSystemDirectoryEntry, `${prefix}${entry.name}/`);
        else found.push({ path: `${prefix}${entry.name}`, file: await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) });
        if (found.length > MAX_FILES) throw new Error("tooMany");
      }
    }
  };
  await walk(folder, "");
  return found;
}

/** The files an <input webkitdirectory> gave, without the folder's own name, skipping what never travels. */
export function filesInPicked(files: FileList): PickedFile[] {
  return [...files]
    .map((file) => ({ path: file.webkitRelativePath.split("/").slice(1).join("/"), file }))
    .filter((picked) => picked.path && !picked.path.split("/").some((part) => isSkippedName(part)));
}
