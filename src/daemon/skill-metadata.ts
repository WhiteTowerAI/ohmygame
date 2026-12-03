import { parse as parseYaml } from "yaml";

export interface SkillMetadata {
  name?: string;
  description?: string;
  /** `metadata.ohmygame-project-types`: the only kinds of project it loads in, as `appliesTo` names them. */
  projectTypes?: string[];
}

export function parseSkillMetadata(content: string): SkillMetadata {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?:[ \t]*\r?\n|$)/.exec(content)?.[1];
  if (!frontmatter) return {};
  const value = parseYaml(frontmatter, { maxAliasCount: 0 });
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const metadata = value as Record<string, unknown>;
  return {
    ...(nonemptyString(metadata.name) ? { name: nonemptyString(metadata.name) } : {}),
    ...(nonemptyString(metadata.description) ? { description: nonemptyString(metadata.description) } : {}),
    ...projectTypes(metadata.metadata),
  };
}

/** Space-separated names, as the Agent Skills spec keeps `metadata` values strings. */
function projectTypes(metadata: unknown): Pick<SkillMetadata, "projectTypes"> {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const value = (metadata as Record<string, unknown>)["ohmygame-project-types"];
  const types = typeof value === "string" ? value.split(/\s+/).filter((type) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(type)) : [];
  return types.length ? { projectTypes: [...new Set(types)] } : {};
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
