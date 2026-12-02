import type { LibraryUploadMediaType } from "../shared/contracts.js";
import { t } from "./i18n.js";

export interface PreparedVideoReferenceFile {
  file: File;
  type: "image";
  mediaType: LibraryUploadMediaType;
}

export function prepareVideoReferenceFile(file: File): PreparedVideoReferenceFile {
  const extension = file.name.split(".").pop()?.toLowerCase();
  const selected = extension === "png" ? { type: "image", mediaType: "image/png" }
    : extension === "jpg" || extension === "jpeg" ? { type: "image", mediaType: "image/jpeg" }
      : extension === "webp" ? { type: "image", mediaType: "image/webp" }
        : undefined;
  if (!selected) throw new Error(t("videoPrompt.imageTypes"));
  const maximum = 30 * 1024 * 1024;
  if (file.size > maximum) throw new Error(t("videoPrompt.imageSize"));
  return {
    file,
    type: "image",
    mediaType: selected.mediaType as LibraryUploadMediaType,
  };
}
