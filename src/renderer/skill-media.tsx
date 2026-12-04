import { useEffect, useState, type ReactNode } from "react";
import { mediaFileInfo } from "../shared/media-files.js";
import type { InstalledSkill, SkillSource } from "../shared/skills.js";
import { readSkillFile } from "./api.js";
import { t } from "./i18n.js";
import { Skill } from "./icons.js";
import { ModelPreview } from "./model-preview.js";
import { useReadyRuntimeGeneration } from "./runtime-connection.js";
import "./plugins.css";

/** An installed Skill, with the project it is in for one of a project's own. */
export interface SkillRef {
  skill: Pick<InstalledSkill, "scope" | "name">;
  project?: string;
}

/**
 * A file in a Skill's folder, by a path relative to `base` (a folder in it, or
 * "" for its top). A link out of the folder, to the web or to another place on
 * disk, has none: the page shows only what the Skill brings.
 */
export function resolveSkillPath(base: string, link: string | undefined): string | undefined {
  if (!link) return undefined;
  const bare = link.split(/[?#]/)[0]!;
  if (!bare || /^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith("/") || bare.startsWith("\\")) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    return undefined;
  }
  const parts: string[] = base ? base.split("/") : [];
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length && !parts.some((part) => part.startsWith(".")) ? parts.join("/") : undefined;
}

/** A file of the Skill as a URL the page can show, while it is on screen. */
export function useSkillFileUrl({ skill, project }: SkillRef, path: string | undefined): { url?: string; error?: string } {
  const runtime = useReadyRuntimeGeneration();
  const [state, setState] = useState<{ key?: string; url?: string; error?: string }>({});
  const key = path ? JSON.stringify([skill.scope, skill.name, project, path, runtime]) : undefined;
  useEffect(() => {
    if (!path || !key) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    readSkillFile(skill, project, path, controller.signal).then((blob) => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setState({ key, url: objectUrl });
    }, (cause: unknown) => {
      if (!controller.signal.aborted) setState({ key, error: cause instanceof Error ? cause.message : String(cause) });
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [key]);
  return state.key === key ? { url: state.url, error: state.error } : {};
}

/** A Skill's image, video, sound or 3D model, at a path in its folder. */
export function SkillMedia({ refTo, path, alt, compact = false }: { refTo: SkillRef; path: string; alt?: string; compact?: boolean }): ReactNode {
  const kind = mediaFileInfo(path)?.mediaType;
  const { url, error } = useSkillFileUrl(refTo, kind ? path : undefined);
  if (!kind) return <span className="skill-media-missing">{alt || path}</span>;
  if (error) return <span className="skill-media-missing" title={error}>{alt || path}</span>;
  if (!url) return <span className={`skill-media-loading skill-media-${kind}`} aria-busy="true" />;
  if (kind === "image") return <img className="skill-media skill-media-image" src={url} alt={alt ?? ""} />;
  if (kind === "video") return compact
    ? <video className="skill-media skill-media-video" src={url} muted loop autoPlay playsInline aria-label={alt || path} />
    : <video className="skill-media skill-media-video" src={url} controls playsInline aria-label={alt || path} />;
  if (kind === "audio") return <audio className="skill-media skill-media-audio" src={url} controls aria-label={alt || path} />;
  return <div className="skill-media skill-media-model"><ModelPreview source={url} label={alt || path} minHeight={compact ? 120 : 320} interactive={!compact} controls={!compact} /></div>;
}

/**
 * A Skill's or collection's mark: the tile a plugin's icon sits in, with the
 * Skill mark or `icon` in it; its pictures stay on its page.
 */
export function SkillIcon({ large = false, icon }: { large?: boolean; icon?: ReactNode }): ReactNode {
  return <span className={`plugin-tile skill-icon${large ? " plugin-tile-large" : ""}`} aria-hidden="true">{icon ?? <Skill size={large ? "lg" : "md"} />}</span>;
}

/** Where an installed Skill came from, in a few words. */
export function skillSourceLabel(source: SkillSource | undefined): string | undefined {
  if (!source) return undefined;
  if (source.type === "github") return `GitHub · ${source.repository}`;
  if (source.type === "directory") return t("skills.sourceFolder", { name: source.path.split(/[\\/]/).filter(Boolean).pop() ?? source.path });
  if (source.type === "market") return `${t("skills.sourceMarket")} · ${source.id}`;
  return source.name ? t("skills.sourceZipNamed", { name: source.name }) : t("skills.sourceZip");
}
