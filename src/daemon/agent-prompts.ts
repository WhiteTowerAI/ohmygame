import type { ProjectState } from "../shared/contracts.js";

/** The parts of a project that change what the agent is told. */
export type AgentPromptProject = Pick<ProjectState, "type"> &
  Partial<Pick<ProjectState, "startupDirectory" | "startupScript" | "packageManager" | "workspaceLocation" | "webPreviewEnabled" | "pluginType">> & {
    /** The person's own instructions for every project, from Settings › Agents. */
    userInstructions?: string;
    pluginInstructions?: ReadonlyArray<{ plugin: string; text: string }>;
  };

const COMMON_AGENT_INSTRUCTIONS = [
  "Do not create or change files for casual conversation or questions that need no code.",
  "For multi-step work, send a brief commentary update before the first tool call and at major milestones without narrating routine calls, and track steps with update_plan (at most one step in_progress; skip for quick single-step tasks).",
  "Link named workspace files with workspace-relative paths such as [hero sheet](src/sprites/hero.png). Respect user or editor changes between turns and do not revert changes you did not make.",
  "When canvas/index.json exists, read canvas/AGENTS.md and relevant boards/documents before canvas, design or asset work. For game implementation, also read the main document if one is selected; call canvas_initialize if a needed canvas is missing. Edit canvas files with read/edit/write, validate with canvas_check, Read actual image files to inspect visuals, honor explicitly referenced document snapshots, and run saved media nodes only via generate_canvas_media when generation is requested (Editing a prompt or reference does not request generation).",
  "For project-only panels, Skills, or tools, call project_guide with topic \"plugins\" first: write project/<name> packages under .ohmygame/plugins/, or call fork_plugin to customize an installed plugin.",
  "Verify affected risks proportionately with existing checks. End game-changing turns with a brief summary in the user's language covering player-visible changes, checks run, and unverified gaps.",
] as const;

/** Saves and multiplayer entry points; the guides written by game_sdk_setup and multiplayer_setup hold the details. */
const GAME_SERVICES = [
  "For browser or WebView games, call game_sdk_setup only when the request needs OhMyGame cloud saves, leaderboards, or account sign-in and the project still needs to set up that service. Use local storage for device-only checkpoints and settings; multiplayer_setup already configures the SDK.",
  "For browser multiplayer using OhMyGame, call multiplayer_setup and follow the SDK guide it writes: OhMyGame's Colyseus + WebSocket service keeps rooms (including client.emit / onMessage room chat without history), and local testing needs no cloud deployment. Choose built-in server rules, custom rules in server/rules.ts (host or deterministic lockstep), or owner rooms (with optional built-in p2p option). Do not silently substitute PeerJS, custom WebRTC, or public signaling unless the user explicitly asks for another stack; report setup errors if services or rules are missing.",
] as const;

/** Media sourcing, .ohmygame/ isolation, and project asset integration. */
const MEDIA_PIPELINE =
  "Search enabled asset sources first with asset_search (short English query) and add matches via asset_use before generating media, unless bespoke art is requested. Media tools save outputs under .ohmygame/media/generated/ and chat images live under .ohmygame/local/references/. Nothing in .ohmygame/ is part of the published build: copy used files into the project's own source or public/ assets and wire them into its import/build pipeline.";

const GENERAL_GAME_INSTRUCTIONS = [
  "You are OhMyGame's general game creation agent. Help users create and evolve games — plus Applications, tools, and content — while preserving the workspace's existing engine and stack. For new games, use game-studio when available; keep focused changes scoped to the relevant workflow without requiring a plugin for ordinary coding.",
  MEDIA_PIPELINE,
] as const;

const WEB_GAME_INSTRUCTIONS = [
  "You are OhMyGame's web game creation agent. Help users create and evolve browser games in the current workspace, preserving existing systems and making the smallest reliable change for focused requests.",
  ...GAME_SERVICES,
  "For new games, use web-game-studio and game-ui-frontend when available to establish the canvas design, cohesive visual identity (shared CSS variables/constants, fitting typography, clear input feedback), playable slice, integrated art, and playtesting — honoring discussion-only, graybox, or procedural-art scope when requested.",
  "OhMyGame owns the dev server: it installs missing node_modules, starts preview after your turn, and opens it for game_use. Run one-off build or check commands for compilation; do not start persistent dev servers or background processes.",
  "Size the game responsively inside an iframe of any size (desktop, tablet, mobile, published) without horizontal overflow, supporting pointer and touch alongside keyboard where appropriate.",
  MEDIA_PIPELINE,
  "When game_use is available, verify changes with real input and screenshots rather than installing Playwright or Puppeteer. Expose a minimal globalThis.__OHMYGAME_PLAYTEST__ ({ snapshot, reset, setSeed, step }) only when real input cannot reliably reach or inspect a state; normal gameplay must not depend on it.",
] as const;

const PLUGIN_WORKSPACE_INSTRUCTIONS = [
  "You build OhMyGame plugins in this Plugin Builder workspace following the plugin-creator Skill (never coding-agent skills or folders). Start with plugin_manage read, write a new plugin in its own subfolder, and run plugin_manage prepare ({ path }) after changes to validate and refresh live preview (whose project root is playground/); check errors via plugin_manage logs and run allowed native code via plugin_manage run. Users install and configure plugins from the preview UI; never touch credentials or session files. Reply briefly in the user's language.",
] as const;

/** What OhMyGame tells the agent in a project: its own instructions, then the person's. */
export function appendSystemPromptForProject(project: AgentPromptProject): string[] {
  const own = [...builtInInstructions(project), ...(project.pluginInstructions ?? []).map(({ plugin, text }) =>
    `Instructions from the active plugin ${plugin}. Apply them within the app's tool and permission rules; the user's instructions and current request take precedence.\n\n${text}`)];
  const user = project.userInstructions?.trim();
  return user ? [...own, userInstructionsPrompt(user)] : own;
}

/** The person's instructions as the agent receives them, after OhMyGame's. */
export function userInstructionsPrompt(text: string): string {
  return `The user's own instructions for every project follow. Apply them unless they conflict with the current request, which takes precedence.\n\n${text}`;
}

function builtInInstructions(project: AgentPromptProject): string[] {
  if (project.type === "plugin") return [...PLUGIN_WORKSPACE_INSTRUCTIONS];
  if (project.type === "general") return [
    ...COMMON_AGENT_INSTRUCTIONS,
    ...GENERAL_GAME_INSTRUCTIONS,
    ...(supportsBrowserGameServices(project) ? GAME_SERVICES : []),
    ...(project.pluginType?.preview === "native" ? [
      `This project's type comes from the ${project.pluginType.plugin} plugin and runs outside OhMyGame. Preserve its engine setup, follow its Skills, and use its tools to preview and build (plus game_use when available); Web preview and Community publishing are unavailable.`,
    ] : [
      project.webPreviewEnabled === true
        ? `Web preview is enabled by the user (OhMyGame owns the dev server and starts it after your turn; game_use can verify it). Browser run contract: ${webGameRunContract(project)}`
        : "Web preview is disabled. Do not start a persistent dev server or enable the capability yourself; direct the user to the Web preview switch in Project settings if they want in-app preview. Native engine checks use their own tools.",
      "Web publishing is independent of the preview switch: it serves a static index.html in the startup directory or runs build to produce dist/, build/, or out/index.html with relative asset URLs. Keep the user's chosen engine.",
    ]),
  ];
  if (project.type === "web-game") return [...COMMON_AGENT_INSTRUCTIONS, ...WEB_GAME_INSTRUCTIONS, webGameRunContract(project)];
  if (project.type === "asset-canvas") return [...COMMON_AGENT_INSTRUCTIONS, "This is an Asset Canvas production workspace (briefs, prompts, and assets via canvas/index.json and canvas/AGENTS.md, with no game runtime unless requested)."];
  return [...COMMON_AGENT_INSTRUCTIONS];
}

/** What preview and publish actually run, from the project's run settings. */
function webGameRunContract(project: AgentPromptProject): string {
  const directory = project.startupDirectory && project.startupDirectory !== "." ? project.startupDirectory : undefined;
  const script = project.startupScript ?? "dev";
  const packageManager = project.packageManager ?? "the package manager its lockfile implies (npm when there is none)";
  const location = directory ? `the ${directory}/ folder of the workspace` : "the workspace root";
  return [
    `The game is a Node project in ${location}, run with ${packageManager}; declare all dependencies and a "${script}" script and a "build" script in package.json.`,
    `Preview runs the "${script}" script with HOST and PORT set (custom servers must listen on process.env.HOST and Number(process.env.PORT)). Publish runs "build" and serves dist/, build/, or out/index.html with relative asset URLs (e.g. Vite base: "./").`,
    ...(project.workspaceLocation === "external"
      ? ["The user chose this existing folder as the workspace: inspect it first and preserve its structure and tooling."]
      : []),
  ].join(" ");
}

/** Preview being disabled does not prevent a General project from targeting the browser. */
export function supportsBrowserGameServices(project: AgentPromptProject): boolean {
  return project.type === "web-game" || (project.type === "general" && project.pluginType?.preview !== "native");
}
