// Project Skills dialog: view which Skills are active in a project and toggle shared Skills (global, plugin, built-in)
// on or off in ohmygame.json (`omg skill enable <name> --enabled/--no-enabled`).
import { useCallback, useEffect, useMemo, useState } from "react";
import { navigate } from "../app.tsx";
import { openInNewWindow } from "../appearance.ts";
import { engine, onNewEvents, type Project, projectClient, projectKind, skillCoverUrl, useCanManageHost } from "../engine.ts";
import { t, type Words, wordsIn } from "../i18n.ts";
import { Sparkles, Spinner } from "../icons.ts";
import { within } from "../paths.ts";
import { projectPath, refreshProjects, useProjects } from "../shell.tsx";
import { SkillTile } from "../skill-tile.tsx";
import { Alert, Button, Empty, Loading, Switch } from "../ui/index.ts";

interface ProjectSkill {
  name: string;
  description: string;
  displayName?: Record<string, string>;
  summary?: Record<string, string>;
  cover?: string;
  coverVersion?: string;
  scope: "builtin" | "plugin" | "global" | "project";
  plugin?: string;
  dev?: boolean;
  source?: string;
  on: boolean;
  off?: "disabled" | "turned-off" | "shadowed" | "unstarred" | "on-demand";
  mode?: "always" | "on-demand";
  agents?: string[];
}

/** Words a Skill's slug cannot spell with normal title casing. */
const SKILL_DISPLAY_TERMS: Record<string, string> = {
  "2d": "2D",
  "3d": "3D",
  ai: "AI",
  api: "API",
  cli: "CLI",
  css: "CSS",
  fps: "FPS",
  gdscript: "GDScript",
  glb: "GLB",
  gltf: "glTF",
  godot: "Godot",
  gpu: "GPU",
  html: "HTML",
  hud: "HUD",
  ios: "iOS",
  json: "JSON",
  mcp: "MCP",
  npc: "NPC",
  ohmygame: "OhMyGame",
  pdf: "PDF",
  phaser: "Phaser",
  qa: "QA",
  rpg: "RPG",
  sdk: "SDK",
  sfx: "SFX",
  svg: "SVG",
  threejs: "Three.js",
  typescript: "TypeScript",
  ui: "UI",
  unity: "Unity",
  url: "URL",
  ux: "UX",
  vfx: "VFX",
  webgl: "WebGL",
  webgpu: "WebGPU",
};

/** Picks localized Skill title metadata when present, otherwise title-cases the slug using `SKILL_DISPLAY_TERMS`. */
export function skillDisplayName(slug: string, displayName?: Record<string, string>): string {
  const localized = displayName ? wordsIn(displayName) : "";
  if (localized) return localized;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const key = part.toLowerCase();
      return SKILL_DISPLAY_TERMS[key] ?? `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`;
    })
    .join(" ");
}

const skillSummary = (skill: Pick<ProjectSkill, "description" | "summary">) => (skill.summary ? wordsIn(skill.summary) : "") || skill.description;

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

export function useProjectSkillsPanel(project: Project, onClose: () => void, active = true) {
  const local = useCanManageHost();
  const allProjects = useProjects();
  const skillStudios = useMemo(
    () => (allProjects ?? []).filter((each) => !each.missing && projectKind(each) === "skill"),
    [allProjects],
  );
  const [skills, setSkills] = useState<ProjectSkill[]>();
  const [plugins, setPlugins] = useState(() => new Map<string, { name: Words; icon?: string }>());
  const [pending, setPending] = useState<string>();
  const [failed, setFailed] = useState<string>();

  const load = useCallback(async () => {
    if (!active) return;
    try {
      const [result, installed] = await Promise.all([
        projectClient(project.root).run("skill_list", {}),
        engine.run("plugin_list", {}).catch(() => undefined),
      ]);
      setSkills((result.data as { skills: ProjectSkill[] }).skills);
      const named = ((installed?.data as { plugins?: { name: string; displayName?: Words; icon?: string }[] } | undefined)?.plugins ?? []).map(
        (plugin) => [plugin.name, { name: plugin.displayName ?? plugin.name, ...(plugin.icon ? { icon: plugin.icon } : {}) }] as const,
      );
      setPlugins(new Map(named));
      setFailed(undefined);
    } catch (cause) {
      setFailed(failure(cause));
    }
  }, [project.root, active]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!active) return;
    return onNewEvents((event) => {
      if (event.type === "plugin.changed") void load();
      if (event.type === "project.plugins" && (event.data as { project?: string }).project === project.root) void load();
      if (event.type === "skills.changed") {
        const target = (event.data as { project?: string }).project;
        if (!target || target === project.root) void load();
      }
    });
  }, [project.root, active, load]);

  const toggle = async (name: string, enabled: boolean) => {
    setPending(name);
    setFailed(undefined);
    try {
      await projectClient(project.root).run("skill_enable", { name, enabled }, { yes: true });
      await load();
    } catch (cause) {
      setFailed(failure(cause));
    }
    setPending(undefined);
  };

  const openSkill = (skill: ProjectSkill) => {
    const params = new URLSearchParams({
      name: skill.name,
      scope: skill.scope,
      ...(skill.scope === "project" ? { root: project.root } : {}),
      ...(skill.plugin ? { plugin: skill.plugin } : {}),
    });
    onClose();
    navigate(`/skills?${params}`);
  };
  const openInStudio = async (skill: ProjectSkill) => {
    setPending(`studio:${skill.name}`);
    setFailed(undefined);
    try {
      const claudeOnly = skill.agents?.length === 1 && skill.agents[0] === "claude";
      const result = await projectClient(project.root).run("skill_studio", {
        name: skill.name,
        scope: "project",
        action: claudeOnly ? "copy" : "copy",
      });
      const data = result.data as { projectName: string };
      await refreshProjects();
      onClose();
      navigate(projectPath({ name: data.projectName }));
    } catch (cause) {
      setFailed(failure(cause));
      setPending(undefined);
    }
  };

  const own = (skills ?? []).filter((skill) => skill.scope === "project");
  const shared = (skills ?? []).filter((skill) => skill.scope === "global");
  const bundled = (skills ?? []).filter((skill) => skill.scope === "plugin" || skill.scope === "builtin");
  const activeCount = skills ? new Set(skills.filter((skill) => skill.on).map((skill) => skill.name)).size : undefined;

  const sharedRow = (skill: ProjectSkill) => {
    const shadowed = skill.off === "shadowed";
    const disabledGlobally = skill.off === "disabled";
    const locked = shadowed || disabledGlobally;
    const title = skillDisplayName(skill.name, skill.displayName);
    const summary = skillSummary(skill);
    const onDemandTag = skill.scope === "global" && skill.mode === "on-demand" ? t("projectSkills.onDemand") : undefined;
    const devStudio =
      local && skill.scope === "global" && skill.dev && skill.source
        ? skillStudios.find((studio) => within(studio.root, skill.source!) !== undefined)
        : undefined;
    const pluginMeta = skill.scope === "plugin" && skill.plugin ? plugins.get(skill.plugin) : undefined;
    const pluginLabel = skill.plugin ? wordsIn(pluginMeta?.name ?? skill.plugin) : "";
    const meta = disabledGlobally
      ? t("projectSkills.disabled")
      : shadowed
        ? t("projectSkills.shadowed")
        : skill.scope === "plugin"
          ? `${pluginLabel}${skill.off === "unstarred" ? ` · ${t("projectSkills.unstarredPlugin")}` : ""}${summary ? ` · ${summary}` : ""}`
          : skill.scope === "builtin"
            ? `OhMyGame${summary ? ` · ${summary}` : ""}`
            : [onDemandTag, summary || t("skills.noDescription")].filter(Boolean).join(" · ");
    return (
      <div key={`${skill.scope}:${skill.plugin ?? ""}:${skill.name}`} className="project-skill-row">
        <button type="button" className="project-skill-open" onClick={() => openSkill(skill)}>
          <SkillTile
            size="sm"
            slug={skill.name}
            name={title}
            cover={skillCoverUrl(skill)}
            plugin={
              skill.scope === "plugin" && skill.plugin
                ? { slug: skill.plugin, name: pluginLabel, ...(pluginMeta?.icon ? { icon: pluginMeta.icon } : {}) }
                : undefined
            }
          />
          <span className="project-skill-text">
            <strong>{title}</strong>
            <small>{meta}</small>
          </span>
        </button>
        <div className="project-skill-row-controls">
          {devStudio ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<Sparkles size="xs" />}
              onClick={(event) => {
                onClose();
                if (event.metaKey || event.ctrlKey) void openInNewWindow(projectPath(devStudio));
                else navigate(projectPath(devStudio));
              }}
            >
              {t("skills.editInStudio")}
            </Button>
          ) : null}
          <Switch
            size="sm"
            checked={!locked && skill.on}
            disabled={locked || pending !== undefined}
            label={title}
            onChange={(on) => void toggle(skill.name, on)}
          />
        </div>
      </div>
    );
  };

  const footer = (
    <div className="project-skills-footer">
      <span className="project-skills-count">{activeCount !== undefined ? t("projectSkills.count", { count: activeCount }) : ""}</span>
      <div className="project-skills-actions">
        <Button
          variant="ghost"
          onClick={() => {
            onClose();
            navigate("/skills");
          }}
        >
          {t("projectSkills.manage")}
        </Button>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
    </div>
  );

  const body = (
    <div className="project-skills-body">
      {failed ? <Alert tone="danger" title={failed} /> : null}
      {!skills && !failed ? <Loading /> : null}
      {skills && !own.length && !shared.length && !bundled.length ? <Empty title={t("skills.none")} /> : null}
      {own.length ? (
        <section className="project-skills-section" aria-label={t("projectSkills.here")}>
          <h3>{t("projectSkills.here")}</h3>
          <div className="project-skills-list">
            {own.map((skill) => (
              <div key={skill.name} className="project-skill-row">
                <button type="button" className="project-skill-open" onClick={() => openSkill(skill)}>
                  <SkillTile
                    size="sm"
                    slug={skill.name}
                    name={skillDisplayName(skill.name, skill.displayName)}
                    cover={skillCoverUrl(skill, project.root)}
                  />
                  <span className="project-skill-text">
                    <strong>{skillDisplayName(skill.name, skill.displayName)}</strong>
                    <small>{skillSummary(skill) || t("skills.noDescription")}</small>
                  </span>
                </button>
                {local ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending !== undefined}
                    icon={pending === `studio:${skill.name}` ? <Spinner size="xs" /> : <Sparkles size="xs" />}
                    onClick={() => void openInStudio(skill)}
                  >
                    {t("skills.polishInStudio")}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}
      {shared.length ? (
        <section className="project-skills-section" aria-label={t("skills.everyProject")}>
          <h3>{t("skills.everyProject")}</h3>
          <div className="project-skills-list">{shared.map(sharedRow)}</div>
        </section>
      ) : null}
      {bundled.length ? (
        <section className="project-skills-section" aria-label={t("skills.bundled")}>
          <h3>{t("skills.bundled")}</h3>
          <div className="project-skills-list">{bundled.map(sharedRow)}</div>
        </section>
      ) : null}
    </div>
  );

  return { body, footer, count: activeCount, description: t("projectSkills.hint") };
}
