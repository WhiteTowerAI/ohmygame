// The project list. Task 7 fills in covers, empty state and the project page.
import { useEffect, useState } from "react";
import { engine } from "../engine.ts";

interface Project {
  name: string;
  root: string;
  missing: boolean;
  lastUsedAt: string;
}

export function Projects() {
  const [projects, setProjects] = useState<Project[]>();

  useEffect(() => {
    engine.run("project_list", {}).then((result) => setProjects((result.data as { projects: Project[] }).projects));
  }, []);

  return (
    <div className="mx-auto max-w-[1400px] px-8 pb-12">
      <header className="flex h-[60px] items-center gap-3">
        <div className="flex items-center gap-2 text-[15px] font-semibold">
          <i className="inline-block size-[18px] rounded-[5px] bg-accent" />
          OhMyGame
        </div>
      </header>
      <ul className="grid grid-cols-5 gap-x-4 gap-y-5">
        {projects?.map((project) => (
          <li key={project.root}>
            <div className="aspect-[16/10] rounded-lg bg-fill" />
            <div className="mt-2 text-[15px] font-medium">{project.name}</div>
            <div className="truncate text-[13px] text-fg-2">{project.missing ? "Folder missing" : ago(project.lastUsedAt)}</div>
          </li>
        ))}
      </ul>
    </div>
  );
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "5 minutes ago", "yesterday", or "just now". */
function ago(iso: string): string {
  const elapsed = Date.now() - Date.parse(iso);
  const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  for (const [unit, size] of UNITS) if (elapsed >= size) return format.format(-Math.floor(elapsed / size), unit);
  return "just now";
}
