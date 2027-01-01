// Unified Skill mark across Skill Studios (rail, Mine, SkillBuilder), Installed, Project Skills, ⌘K, and `@` mentions:
// renders a plugin's icon for plugin-bundled Skills, a cover image when available, or a deterministic slug-hashed
// colored monogram so every surface shares one recognizable visual identity without a proprietary Skill icon schema.
// Semantic category icons (`SkillCategoryIcon`) remain for Discover store thumbnails, category pills, and Home previews.
import { useEffect, useState } from "react";
import {
  Bolt,
  Book,
  Box,
  Compass,
  Gamepad2,
  type IconComponent,
  Image as ImageIcon,
  Music2,
  Pencil,
  Rocket,
  ShieldCheck,
  Skill as SkillMark,
} from "./icons.ts";
import { MonogramFace, PluginTile, type PluginTileSize, tileSizeClass } from "./plugin-tile.tsx";

/** Returns the specific discipline icon for a Skill's primary category, or undefined when uncategorized. */
function matchSkillCategoryIcon(categories?: readonly string[]): IconComponent | undefined {
  const first = categories?.[0]?.toLowerCase() ?? "";
  if (!first) return undefined;
  if (first.includes("art") || first.includes("style") || first.includes("visual")) return Pencil;
  if (first.includes("asset") || first.includes("ui") || first.includes("sprite")) return ImageIcon;
  if (first.includes("engine") || first.includes("3d")) return Box;
  if (first.includes("feel") || first.includes("juice") || first.includes("polish")) return Bolt;
  if (first.includes("genre") || first.includes("gameplay") || first.includes("combat")) return Gamepad2;
  if (first.includes("level") || first.includes("world") || first.includes("map")) return Compass;
  if (first.includes("story") || first.includes("narrative") || first.includes("dialog")) return Book;
  if (first.includes("audio") || first.includes("music") || first.includes("sound")) return Music2;
  if (first.includes("test") || first.includes("qa") || first.includes("debug")) return ShieldCheck;
  if (first.includes("publish") || first.includes("release") || first.includes("store")) return Rocket;
  return undefined;
}

/** Semantic linear icon for a Skill category id (used for Discover store thumbnails, category pills, and Home previews). */
export function SkillCategoryIcon({ categories, size = "md" }: { categories?: readonly string[]; size?: "xs" | "sm" | "md" | "lg" }) {
  const Icon = matchSkillCategoryIcon(categories) ?? SkillMark;
  return <Icon size={size} />;
}

/** Square Skill tile: plugin icon (for plugin-bundled Skills) → cover picture → deterministic slug-hashed colored monogram. */
export function SkillTile({
  name,
  slug,
  cover,
  plugin,
  size = "md",
}: {
  name: string;
  /** Canonical slug used to keep monogram hues identical across localized titles and duplicate starter drafts. */
  slug?: string;
  cover?: string;
  plugin?: { slug: string; name: string; icon?: string };
  size?: PluginTileSize;
}) {
  const [broken, setBroken] = useState<string>();
  useEffect(() => {
    setBroken(undefined);
  }, [cover]);

  if (plugin) return <PluginTile slug={plugin.slug} name={plugin.name} icon={plugin.icon} size={size} />;

  const showCover = Boolean(cover && broken !== cover);

  return (
    <span className={`plugin-tile${tileSizeClass(size)} skill-icon`} aria-hidden="true">
      {showCover ? (
        <img src={cover} alt="" draggable={false} onError={() => setBroken(cover)} />
      ) : (
        <MonogramFace slug={slug} name={name} size={size} fallback="S" />
      )}
    </span>
  );
}
